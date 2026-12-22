// swap.preview — what a swap on Base would give, as an estimate, for someone with no wallet.
//
// One GET to Sato Hub (/api/swap/preview, its swap-preview/v1 answer). It is NOT the swap path:
//   - it is handed a fetch, a clock and a user agent, and nothing else: no policy, signer, wallet, RPC or store;
//   - it sends the chain, the two tokens and the amount: no taker, no referral, no note about an earlier swap;
//   - the result is built field by field, so a transaction in the answer would not reach the caller.
//
// The answer's signature is checked (src/hub/signature.ts), and the answer must be about the chain, tokens, amount and
// decimals that were asked. Until both hold, none of its content is shown. Every ending after that is a result with a
// `reason`; only a wrong input throws, as in the other actions. It asks once and never retries.
//
// `null` is unknown, never zero.
import { getAddress, isAddress } from "viem";
import { CLOCK_SKEW_MS, HubSignatureError, verifyHubSignature } from "../hub/signature.js";
import type { HubSignatureProblem } from "../hub/signature.js";
import { TimedOutError, clean, getBounded } from "../hub/bounded.js";
import { ACTION_SCHEMA_ID, odaIdToToolName } from "../spec/index.js";
import type { ActionDescriptor } from "../spec/index.js";
import type { Clock, KitFetch, ReadAction } from "../types.js";
import { chainLabel } from "../policy/chain-network.js";
import { KIT_USER_AGENT } from "../version.js";
import { ADDRESS_PATTERN, ActionInputError, baseUnitsSchema, chainSchema, errorMessage, obj } from "./_util.js";
import { STABLECOINS } from "./swap_prepare.js";

const ID = "swap.preview";
const CHAIN = "base";
const CHAIN_NAME = "Base";

export const SWAP_PREVIEW_URL = "https://satohub.ai/api/swap/preview";
/** The whole exchange, body included. */
export const SWAP_PREVIEW_TIMEOUT_MS = 30_000;
/** A real answer is a few KB. Counted as the bytes arrive, after decompression. */
export const SWAP_PREVIEW_MAX_BYTES = 512 * 1024;
/** A signed answer older than this is not shown. */
export const SWAP_PREVIEW_MAX_AGE_MS = 120_000;
const MAX_DECIMALS = 36;
const MAX_VENUES = 40;

export const SWAP_PREVIEW_FIXTURES = ["test/fixtures/sato-swap-preview.base.json"];

const NOTHING = "No transaction was built, signed or sent.";

type Known = { symbol: string; address: string; decimals: number };
/** The Base tokens this kit knows by name. Anything else is asked for by contract address. */
const KNOWN: readonly Known[] = [
  ...Object.entries(STABLECOINS[CHAIN] ?? {}).map(([address, t]) => ({ address: getAddress(address), ...t })),
  { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18 },
  // The placeholder that stands for the chain's own coin. It is not a contract.
  { symbol: "ETH", address: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", decimals: 18 },
];
const KNOWN_NAMES = KNOWN.map((t) => t.symbol).join(", ");

export type SwapPreviewInput = {
  chain: "base";
  /** A 0x contract address on Base, or one of the names the kit knows (USDC, USDT, DAI, WETH, ETH). */
  sell_token: string;
  buy_token: string;
  /** Base units of sell_token, a decimal string. */
  sell_amount: string;
  /** Optional. Checked against what the kit and Sato Hub hold; a different figure there means no price. */
  sell_decimals?: number;
  buy_decimals?: number;
};

export type SwapPreviewDeps = {
  fetch?: KitFetch;
  clock?: Clock;
  userAgent?: string;
};
/** For tests only: a shorter time limit, and other signing keys than the pinned ones. */
export type SwapPreviewTestSeams = { timeoutMs?: number; pinned?: Readonly<Record<string, string>> };

export type SwapPreviewReason =
  /** Sato Hub answered that no venue gave a price it could use. */
  | "no_quote"
  /** Something about the request has to change. */
  | "input_needed"
  | "chain_not_supported"
  /** HTTP 404: the endpoint is not there. */
  | "not_offered"
  | "rate_limited"
  | "timeout"
  | "unreachable"
  | "http_error"
  | "hub_unavailable"
  | "unreadable_answer"
  /** A verified answer about something else. */
  | "response_mismatch"
  | "signature_unverified"
  | "answer_too_old"
  | "answer_dated_ahead";

export type SwapPreviewToken = {
  address: string;
  symbol: string | null;
  decimals: number | null;
  /** Who stated the decimals: this kit's own list, you, or Sato Hub. */
  decimals_from: "kit" | "you" | "sato_hub" | null;
};

export type SwapPreviewFee = {
  state: "stated" | "none_on_this_quote" | "unknown" | "not_stated";
  bps: number | null;
  /** The leg it would be taken in. */
  taken_from: "sell_token" | "buy_token" | null;
  included_in_estimate: boolean | null;
  scheduled_bps: number | null;
  explanation: string;
};

export type SwapPreviewQuoteAge = {
  quoted_at: string | null;
  age_seconds: number | null;
  age_by: "this_computers_clock" | "sato_hub_times" | null;
  stale_after_seconds: number | null;
  stale: boolean | null;
  explanation: string;
};

export type SwapPreviewVenueGap = { venue: string; reason: string };

type Common = {
  message: string;
  /** Always false: nothing here is a transaction, and nothing was signed, sent or stored. */
  can_be_signed: false;
  signed: false;
  sent: false;
  chain: "base";
  endpoint: string;
};

export type SwapPreviewPrice = Common & {
  status: "preview";
  reason: null;
  sell: SwapPreviewToken;
  buy: SwapPreviewToken;
  sell_amount: string;
  sell_amount_decimal: string | null;
  estimated_buy_amount: string;
  estimated_buy_amount_decimal: string | null;
  venue: string | null;
  sato_fee: SwapPreviewFee;
  quote: SwapPreviewQuoteAge;
  unavailable_venues: SwapPreviewVenueGap[] | null;
  venue_outages: string[] | null;
  outage_note: string;
  not_checked: string;
  hub_signature: { kid: string; signed_at: string };
};

export type SwapPreviewNoPrice = Common & {
  status: "no_price";
  reason: SwapPreviewReason;
  estimated_buy_amount: null;
  /** Which input fields to change, when that is the reason. */
  needed?: string[];
  /** Seconds, or null when Sato Hub did not say. Absent when it does not apply. */
  retry_after_seconds?: number | null;
  /** Why the signature check turned the answer down. */
  signature_problem?: HubSignatureProblem;
  hub_code?: string | null;
  unavailable_venues?: SwapPreviewVenueGap[] | null;
  venue_outages?: string[] | null;
  /** Present when the answer was shown to come from Sato Hub. */
  hub_signature?: { kid: string; signed_at: string };
};

export type SwapPreviewResult = SwapPreviewPrice | SwapPreviewNoPrice;

const common = (message: string): Common => ({ message, can_be_signed: false, signed: false, sent: false, chain: CHAIN, endpoint: SWAP_PREVIEW_URL });

function noPrice(reason: SwapPreviewReason, why: string, extra: Partial<SwapPreviewNoPrice> = {}): SwapPreviewNoPrice {
  const wait = extra.retry_after_seconds === undefined ? "" : extra.retry_after_seconds === null ? " When to ask again is not stated." : ` Ask again in ${extra.retry_after_seconds} s.`;
  return { status: "no_price", reason, ...common(`No price: ${why}${wait} ${NOTHING}`), estimated_buy_amount: null, ...extra };
}

// ── the request ─────────────────────────────────────────────────────────────

type AskToken = { field: "sell_token" | "buy_token"; address: string; symbol: string | null; decimals: number | null; decimals_from: "kit" | "you" | null };
type Ask = { sell: AskToken; buy: AskToken; units: string };

const same = (a: unknown, b: string): boolean => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const INPUTS = ["chain", "sell_token", "buy_token", "sell_amount", "sell_decimals", "buy_decimals"];

function readToken(i: Record<string, unknown>, leg: "sell" | "buy"): AskToken {
  const field = `${leg}_token` as const;
  const raw = i[field];
  const bad = (why: string) => new ActionInputError(`${ID}: ${field} ${why}`);
  const hex = typeof raw === "string" && new RegExp(ADDRESS_PATTERN).test(raw);
  const known = KNOWN.find((t) => (hex ? same(raw, t.address) : typeof raw === "string" && raw.toUpperCase() === t.symbol));
  if (!known && !hex) throw bad(`must be a 0x contract address on ${CHAIN_NAME}, or one of ${KNOWN_NAMES}. Many tokens can share a name, so another name is not guessed`);
  if (hex && !isAddress(raw)) throw bad("must be a valid address: its capital letters do not match the checksum (a typo?). In lower case it is taken as it is");
  if (hex && /^0x0{40}$/i.test(raw)) throw bad("must be a token; the zero address is not one");

  const given = i[`${leg}_decimals`];
  if (given !== undefined && given !== null && (typeof given !== "number" || !Number.isInteger(given) || given < 0 || given > MAX_DECIMALS)) {
    throw new ActionInputError(`${ID}: ${leg}_decimals must be a whole number from 0 to ${MAX_DECIMALS}`);
  }
  if (known) {
    if (typeof given === "number" && given !== known.decimals) throw new ActionInputError(`${ID}: ${leg}_decimals must be ${known.decimals} for ${known.symbol} on ${CHAIN_NAME}, or left out`);
    return { field, address: known.address, symbol: known.symbol, decimals: known.decimals, decimals_from: "kit" };
  }
  const own = typeof given === "number";
  return { field, address: getAddress(raw as string), symbol: null, decimals: own ? given : null, decimals_from: own ? "you" : null };
}

function readAsk(input: unknown): Ask {
  const i = obj(input, ID);
  const extra = Object.keys(i).filter((k) => !INPUTS.includes(k));
  if (extra.length) throw new ActionInputError(`${ID}: takes only ${INPUTS.join(", ")}, not "${clean(extra[0], 40)}". A preview uses no wallet, referral or earlier swap`);
  if (i.chain !== CHAIN) {
    const not = i.chain === "bnb" ? `, not ${chainLabel("bnb")}` : "";
    throw new ActionInputError(`${ID}: chain must be ${CHAIN}. A price preview covers ${CHAIN_NAME} only${not}, so Sato Hub was not asked`);
  }
  const sell = readToken(i, "sell");
  const buy = readToken(i, "buy");
  if (same(sell.address, buy.address)) throw new ActionInputError(`${ID}: buy_token must be another token than sell_token`);
  const amount = i.sell_amount;
  if (typeof amount !== "string" || !/^[0-9]{1,78}$/.test(amount) || BigInt(amount) === 0n) {
    throw new ActionInputError(`${ID}: sell_amount must be base units of sell_token as a decimal string: digits only, above zero, no decimal point`);
  }
  return { sell, buy, units: BigInt(amount).toString() };
}

// ── reading the answer ──────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
/** Outside text as one line that ends like a sentence; "" when there is none. */
const sentence = (v: unknown, max = 500): string => {
  const s = typeof v === "string" ? clean(v, max) : "";
  return s && !/[.!?…]$/.test(s) ? `${s}.` : s;
};
const words = (v: unknown, max = 80): string => (typeof v === "string" && clean(v, max) ? clean(v, max) : "not stated");

/** Seconds from a Retry-After header (a number or a date), or null. */
function retryAfter(headers: Headers, now: number): number | null {
  const raw = (headers.get("retry-after") ?? "").trim();
  if (/^\d{1,9}$/.test(raw)) return Number(raw);
  const at = /[a-z]/i.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}

function tooOld(signedAt: number, now: number): SwapPreviewNoPrice {
  return noPrice(
    "answer_too_old",
    `Sato Hub signed this answer ${Math.ceil((now - signedAt) / 1000)} s ago by this computer's clock, and one older than ${SWAP_PREVIEW_MAX_AGE_MS / 1000} s is not shown. Ask again. If it happens again, check this computer's clock.`,
    { signature_problem: "stale" },
  );
}

/** `stale` and `future` are only said once the signature held, so those two are Sato Hub's own answers with the wrong date. */
function signatureRefusal(err: HubSignatureError, body: Obj, now: number): SwapPreviewNoPrice {
  const signed = asObj(asObj(body.meta).signature).signed_at;
  const at = typeof signed === "string" ? Date.parse(signed) : NaN; // always a readable string for the two codes that use it
  if (err.code === "stale") return tooOld(at, now);
  if (err.code === "future") {
    return noPrice(
      "answer_dated_ahead",
      `Sato Hub signed this answer, but its date is ${Math.ceil((at - now) / 1000)} s ahead of this computer's clock, so its age cannot be told and it is not shown. Check this computer's clock.`,
      { signature_problem: err.code },
    );
  }
  const why =
    err.code === "missing_signature"
      ? "it carries no signature"
      : err.code === "unknown_kid"
        ? "the key it names is not one this version of the kit holds, or the key list Sato Hub publishes does not match it. If Sato Hub has changed its key, a newer version of the kit will hold the new one"
        : "its signature or its date cannot be read, or the signature does not match the answer";
  return noPrice("signature_unverified", `the answer could not be shown to come from Sato Hub, so it is not shown: ${why}.`, { signature_problem: err.code });
}

/** Every way a priced answer, or a "no quote", is not about what was asked. Empty when it is. */
function mismatches(body: Obj, ask: Ask): string[] {
  const out: string[] = [];
  if (!same(body.chain, CHAIN_NAME)) out.push(`chain ${words(body.chain)}, not ${CHAIN_NAME}`);
  if (body.amount_in !== ask.units) out.push(`amount ${words(body.amount_in)}, not ${ask.units} base units`);
  for (const [asset, token] of [[asObj(body.asset_in), ask.sell], [asObj(body.asset_out), ask.buy]] as const) {
    if (!same(asset.address, token.address)) out.push(`${token.field} ${words(asset.address)}, not ${token.address}`);
    const d = asset.decimals;
    if (d === null || d === undefined) continue;
    if (!Number.isInteger(d) || (d as number) < 0 || (d as number) > MAX_DECIMALS) out.push(`decimals for ${token.field} that cannot be read`);
    else if (token.decimals_from === "kit" && d !== token.decimals) out.push(`${d} decimals for ${token.symbol}, not ${token.decimals}`);
  }
  return out;
}

/** Decimals the caller gave that Sato Hub states differently: a mistake in the request, not in the answer. */
function wrongDecimals(body: Obj, ask: Ask): SwapPreviewNoPrice | null {
  for (const [asset, token] of [[asObj(body.asset_in), ask.sell], [asObj(body.asset_out), ask.buy]] as const) {
    const d = asset.decimals;
    if (token.decimals_from !== "you" || d === null || d === undefined || d === token.decimals) continue;
    const field = token.field.replace("token", "decimals");
    return noPrice("input_needed", `Sato Hub says the token at ${token.address} has ${d} decimals, not the ${token.decimals} given. Check it and correct ${field}, or leave ${field} out.`, { needed: [field] });
  }
  return null;
}

const FIELD_NAMES = "In Sato Hub's words, token_in is sell_token, token_out is buy_token and amount is sell_amount.";
/** Adds what the caller needs to read Sato Hub's sentence, when it uses a name this result does not have. */
const withNames = (said: string): string => (/\b(token_in|token_out|amount_in)\b/.test(said) ? `${said} ${FIELD_NAMES}` : said);

function venueGaps(v: unknown): SwapPreviewVenueGap[] | null {
  if (!Array.isArray(v)) return null;
  return v.slice(0, MAX_VENUES).map((g) => ({ venue: words(asObj(g).venue, 60), reason: words(asObj(g).reason, 300) }));
}
const outages = (v: unknown): string[] | null => (Array.isArray(v) ? v.slice(0, MAX_VENUES).map((x) => words(x, 60)) : null);

const isBps = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) <= 10_000;
const rate = (bps: number): string => `${units(String(bps), 2)}% (${bps} basis points)`;

/** Base units as a decimal, exactly. */
function units(value: string, decimals: number): string {
  const s = value.padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const part = s.slice(s.length - decimals).replace(/0+$/, "");
  return part ? `${whole}.${part}` : whole;
}

function readFee(raw: unknown, ask: Ask, named: (t: AskToken) => string): SwapPreviewFee {
  const fee = asObj(raw);
  const planned = asObj(fee.scheduled).bps;
  const none = { bps: null, taken_from: null, included_in_estimate: null, scheduled_bps: isBps(planned) ? planned : null };
  if (fee.state === "sent" && isBps(fee.bps)) {
    const at = asObj(fee.token).address;
    const leg = [ask.sell, ask.buy].find((t) => same(at, t.address)) ?? null;
    const included = typeof fee.included_in_expected_out === "boolean" ? fee.included_in_expected_out : null;
    return {
      ...none,
      state: "stated",
      bps: fee.bps,
      taken_from: leg ? leg.field : null,
      included_in_estimate: included,
      explanation: [
        `A swap built from a quote like this one would carry a Sato Hub fee of ${rate(fee.bps)}.`,
        leg ? `It would be taken in ${named(leg)}.` : typeof at === "string" ? "The token Sato Hub names for it is neither of these two." : "Sato Hub does not say which token it would be taken in.",
        included === null ? "Sato Hub does not say whether the estimate already has it taken out." : included ? "The estimate already has it taken out." : "The estimate does not have it taken out yet.",
      ].join(" "),
    };
  }
  if (fee.state === "none_sent") {
    return { ...none, state: "none_on_this_quote", explanation: `Sato Hub says this quote carried no Sato Hub fee, so there is no rate to show. A later quote for the same pair can carry ${none.scheduled_bps ? `the scheduled ${rate(none.scheduled_bps)}` : "one"}.` };
  }
  if (fee.state === "unknown") return { ...none, state: "unknown", explanation: "Sato Hub says it could not read the fee on this quote, so the fee is unknown. Unknown does not mean zero." };
  return { ...none, state: "not_stated", explanation: "The answer does not state the Sato Hub fee in a form this kit can read. That does not mean zero." };
}

/**
 * How old the quote is. By this computer's clock, but never less than the time Sato Hub itself took from asking the venues to
 * signing: a clock that runs behind must not make an old quote look new. An answer that says it was already old is old.
 */
function readAge(raw: unknown, signedAt: number, now: number): SwapPreviewQuoteAge {
  const f = asObj(raw);
  const at = typeof f.quoted_at === "string" ? Date.parse(f.quoted_at) : NaN;
  const after = typeof f.stale_after_seconds === "number" && Number.isFinite(f.stale_after_seconds) && f.stale_after_seconds > 0 ? f.stale_after_seconds : null;
  const known = Number.isFinite(at) && at - now <= CLOCK_SKEW_MS;
  const here = Math.max(0, now - at);
  const ms = known ? Math.max(here, signedAt - at) : 0;
  const age = known ? Math.floor(ms / 1000) : null;
  const byHub = known && (at > now || Math.floor(ms / 1000) > Math.floor(here / 1000));
  const past = known && after !== null && ms >= after * 1000;
  const saidOld = f.stale_when_answered === true;
  const ageText = !known
    ? f.quoted_at === undefined || f.quoted_at === null
      ? "Sato Hub does not say when it asked the venues."
      : "The time Sato Hub asked the venues cannot be read, or is ahead of this computer's clock, so the quote's age is not known."
    : byHub
      ? `Sato Hub started asking the venues at least ${age} s ago by its own times; this computer's clock is behind them.`
      : `Sato Hub started asking the venues ${age} s ago by this computer's clock.`;
  const limit = past
    ? `This quote is old: it is past the ${after} s Sato Hub gives it. Ask again for a current one.`
    : saidOld
      ? "This quote is old: Sato Hub says it was already old when it answered. Ask again for a current one."
      : after === null
        ? "When it goes stale is not stated."
        : `Treat it as old after ${after} s.`;
  return {
    quoted_at: known ? new Date(at).toISOString() : null,
    age_seconds: age,
    age_by: known ? (byHub ? "sato_hub_times" : "this_computers_clock") : null,
    stale_after_seconds: after,
    stale: past || saidOld ? true : known && after !== null ? false : null,
    explanation: `${ageText} ${limit}`,
  };
}

function priced(body: Obj, ask: Ask, signature: { kid: string; signed_at: string }, now: number): SwapPreviewPrice | null {
  const out = body.expected_out;
  if (typeof out !== "string" || !/^[0-9]{1,78}$/.test(out) || BigInt(out) === 0n) return null;
  const estimate = BigInt(out).toString();
  const token = (t: AskToken, raw: unknown): SwapPreviewToken => {
    const a = asObj(raw);
    const symbol = t.symbol ?? (typeof a.symbol === "string" && clean(a.symbol, 40) ? clean(a.symbol, 40) : null);
    if (t.decimals !== null) return { address: t.address, symbol, decimals: t.decimals, decimals_from: t.decimals_from };
    const d = Number.isInteger(a.decimals) ? (a.decimals as number) : null; // its range was checked in mismatches()
    return { address: t.address, symbol, decimals: d, decimals_from: d === null ? null : "sato_hub" };
  };
  const sell = token(ask.sell, body.asset_in);
  const buy = token(ask.buy, body.asset_out);
  const decimal = (v: string, t: SwapPreviewToken) => (t.decimals === null ? null : units(v, t.decimals));
  const text = (v: string, t: SwapPreviewToken) => `${decimal(v, t) ?? `${v} base units of`} ${t.symbol ?? t.address}`;
  const venue = typeof body.venue === "string" && clean(body.venue, 60) ? clean(body.venue, 60) : null;
  const quote = readAge(body.freshness, Date.parse(signature.signed_at), now);
  const down = outages(body.venue_outages);
  const fee = readFee(body.sato_fee, ask, (t) => (t === ask.sell ? sell : buy).symbol ?? t.address);
  const outage_note =
    down === null
      ? "Whether any venue was out is not stated."
      : down.length
        ? `These venues timed out, failed or answered with an error, so this estimate was made without them: ${down.join(", ")}.`
        : "Sato Hub lists no venue that timed out, failed or answered with an error.";
  const yours = ([["sell_decimals", ask.sell, body.asset_in], ["buy_decimals", ask.buy, body.asset_out]] as const)
    .filter(([, t, a]) => t.decimals_from === "you" && asObj(a).decimals !== t.decimals)
    .map(([field]) => field);
  const bare = [sell, buy].filter((t) => t.decimals === null).map((t) => t.symbol ?? t.address);
  return {
    status: "preview",
    reason: null,
    ...common(
      [
        `Estimate only: on ${CHAIN_NAME}, selling ${text(ask.units, sell)} would give about ${text(estimate, buy)}, from a quote Sato Hub got from ${venue ?? "a venue it does not name"}.`,
        bare.length ? `Nobody stated the decimals of ${bare.join(" or ")}, so that amount is in base units.` : "",
        quote.stale === true ? "That quote is old, so ask again for a current one." : quote.stale === null ? "Whether that quote is still current is not known." : "",
        fee.explanation,
        down?.length ? outage_note : "",
        yours.length ? `Nobody checked the decimals you gave (${yours.join(", ")}): a wrong number there makes the decimal amount wrong, but not the amount in base units.` : "",
        NOTHING,
        "A real swap gets a new quote, and its amount can differ.",
      ].filter(Boolean).join(" "),
    ),
    sell,
    buy,
    sell_amount: ask.units,
    sell_amount_decimal: decimal(ask.units, sell),
    estimated_buy_amount: estimate,
    estimated_buy_amount_decimal: decimal(estimate, buy),
    venue,
    sato_fee: fee,
    quote,
    unavailable_venues: venueGaps(body.unavailable_venues),
    venue_outages: down,
    outage_note,
    not_checked: "No balance, token approval or simulation was checked. To act on a price, prepare a swap (in trade mode, swap.prepare): that asks for its own new quote, and nothing here is carried over.",
    hub_signature: signature,
  };
}

// ── the exchange ────────────────────────────────────────────────────────────

/**
 * Asks Sato Hub once what a swap on Base would give. Needs no wallet, policy, signer or key; signs, sends and stores nothing.
 * Throws ActionInputError for a wrong input (nothing is requested then); every other ending is a result.
 */
export async function swapPreview(input: unknown, deps: SwapPreviewDeps & SwapPreviewTestSeams = {}): Promise<SwapPreviewResult> {
  const ask = readAsk(input);
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const clock = deps.clock ?? Date.now;
  const userAgent = deps.userAgent ?? KIT_USER_AGENT;
  const timeoutMs = deps.timeoutMs ?? SWAP_PREVIEW_TIMEOUT_MS;

  const query = new URLSearchParams({ chain: CHAIN, token_in: ask.sell.address, token_out: ask.buy.address, amount: ask.units });
  let res;
  try {
    // Only these two statuses can carry an answer worth reading; the rest are told by the status alone.
    res = await getBounded(fetchImpl, `${SWAP_PREVIEW_URL}?${query}`, { timeoutMs, maxBytes: SWAP_PREVIEW_MAX_BYTES, userAgent, read: [200, 503] });
  } catch (err) {
    if (err instanceof TimedOutError) return noPrice("timeout", `Sato Hub did not finish answering within ${timeoutMs / 1000} s. It was asked once.`);
    const cause = (err as { cause?: { message?: unknown } } | null)?.cause?.message;
    const detail = clean([errorMessage(err), cause].filter(Boolean).join(": "), 200);
    return noPrice("unreachable", `Sato Hub could not be reached, answered with a redirect, or its answer broke off (${detail}). It was asked once.`);
  }

  if (res.status === 404) {
    return noPrice("not_offered", "Sato Hub has no price preview at this address right now (HTTP 404). The endpoint was not live yet when this version of the kit was written.");
  }
  if (res.status === 429) return noPrice("rate_limited", "Sato Hub is limiting how often it can be asked from here (HTTP 429).", { retry_after_seconds: retryAfter(res.headers, clock()) });
  if (res.status !== 200 && res.status !== 503) return noPrice("http_error", `Sato Hub answered HTTP ${res.status}.`);

  const down = (why: string, extra: Partial<SwapPreviewNoPrice> = {}) => {
    const wait = retryAfter(res.headers, clock());
    return noPrice("hub_unavailable", why, { ...extra, ...(wait === null ? {} : { retry_after_seconds: wait }) });
  };
  const HTTP_503 = "Sato Hub cannot price this right now (HTTP 503).";
  if (res.text === null) {
    return res.status === 503 ? down(HTTP_503) : noPrice("unreadable_answer", `Sato Hub's answer is larger than ${SWAP_PREVIEW_MAX_BYTES / 1024} KB, far more than a price needs, so it was not used.`);
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    /* handled below, by status */
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return res.status === 503 ? down(HTTP_503) : noPrice("unreadable_answer", "Sato Hub's answer could not be read.");
  }
  const body = parsed as Obj;

  const now = clock();
  let hub_signature: { kid: string; signed_at: string };
  try {
    hub_signature = await verifyHubSignature(body, { fetch: fetchImpl, now, maxAgeMs: SWAP_PREVIEW_MAX_AGE_MS, userAgent, ...(deps.pinned ? { pinned: deps.pinned } : {}) });
  } catch (err) {
    if (!(err instanceof HubSignatureError)) throw err;
    // A 503 has no price in it either way; what an unverified one says is not repeated.
    return res.status === 503 ? down(HTTP_503) : signatureRefusal(err, body, now);
  }
  // The check can spend seconds fetching the key list, and the answer ages meanwhile.
  const later = Math.max(now, clock());
  const signedAt = Date.parse(hub_signature.signed_at);
  if (later - signedAt > SWAP_PREVIEW_MAX_AGE_MS) return res.status === 503 ? down(HTTP_503) : tooOld(signedAt, later);

  const mismatch = (wrong: string[]) => noPrice("response_mismatch", `Sato Hub's answer does not match what was asked, so it is not shown: ${wrong.join("; ")}.`, { hub_signature });
  if (body.kind !== "research_preview" || body.signable !== false || body.recorded !== false) {
    return mismatch(["it is not marked as a price preview that cannot be signed and was not recorded"]);
  }

  // The two answers that ask no venue. Neither repeats the tokens or the amount, so each is held to what it does say.
  if (res.status === 200 && body.status === "needs_input") {
    const { missing, unreadable } = body;
    // The chain, both tokens and the amount are always sent, so an answer that misses one is about another request.
    if (!Array.isArray(missing) || !Array.isArray(unreadable)) return mismatch(["it does not say which inputs it needs"]);
    if (missing.length) return mismatch([`it says ${words(missing.filter((f) => typeof f === "string").join(", "))} was missing, and this kit sent the chain, both tokens and the amount`]);
    const other = unreadable.filter((f) => !["token_in", "token_out", "amount"].includes(f as string));
    if (other.length) return mismatch([`it could not read ${words(other[0])}, which this request sent as one plain value or not at all`]);
    const said = sentence(body.message);
    const names: Record<string, string> = { token_in: "sell_token", token_out: "buy_token", amount: "sell_amount" };
    return noPrice(
      "input_needed",
      `Sato Hub could not price this as asked. ${said ? `Sato Hub says: ${said} ${FIELD_NAMES}` : "It gave no reason."} This kind of answer does not repeat the tokens or the amount, so the kit cannot confirm that it is about this request.`,
      { needed: unreadable.map((f) => names[f as string]!), hub_signature },
    );
  }
  if (res.status === 200 && body.status === "unsupported_chain") {
    const wrong: string[] = [];
    if (!same(body.requested_chain, CHAIN_NAME)) wrong.push(`it is about chain ${words(body.requested_chain, 40)}, not ${CHAIN_NAME}`);
    if (!Array.isArray(body.supported_chains)) wrong.push("it does not say which chains it covers");
    else if (body.supported_chains.some((c) => same(c, CHAIN_NAME))) wrong.push(`it says ${CHAIN_NAME} is covered`);
    if (wrong.length) return mismatch(wrong);
    const said = sentence(body.message);
    return noPrice("chain_not_supported", `Sato Hub does not preview prices on ${CHAIN_NAME}.${said ? ` Sato Hub says: ${said}` : ""}`, { hub_signature });
  }
  if (body.status !== "preview" && body.status !== "no_quote") {
    return res.status === 503 ? down(HTTP_503) : noPrice("unreadable_answer", "Sato Hub's answer is of a kind this version of the kit does not know.", { hub_signature });
  }

  const wrong = mismatches(body, ask);
  if (wrong.length) return mismatch(wrong);
  const typed = wrongDecimals(body, ask);
  if (typed) return { ...typed, hub_signature };

  if (body.status === "no_quote") {
    const said = [sentence(body.reason), sentence(body.next_step)].filter(Boolean).join(" ");
    const gaps = venueGaps(body.unavailable_venues);
    const list = !said.includes("unavailable_venues") || gaps?.length ? "" : gaps ? " unavailable_venues is empty." : " unavailable_venues is not in the answer.";
    const extra = { hub_code: typeof body.code === "string" ? clean(body.code, 60) : null, unavailable_venues: gaps, venue_outages: outages(body.venue_outages), hub_signature };
    const why = said ? `Sato Hub says: ${withNames(said)}${list}` : "Sato Hub gave no reason.";
    return res.status === 503 ? down(why, extra) : noPrice("no_quote", why, extra);
  }
  if (res.status !== 200) return down(HTTP_503);
  return priced(body, ask, hub_signature, later) ?? noPrice("unreadable_answer", "Sato Hub's answer has no amount this kit can read.", { hub_signature });
}

// ── the action ──────────────────────────────────────────────────────────────

const tokenInput = (what: string) => ({
  type: "string",
  pattern: "^(0x[0-9a-fA-F]{40}|[A-Za-z]{1,20})$",
  description: `${what}: its 0x contract address on ${CHAIN_NAME}, or one of ${KNOWN_NAMES}.`,
});
const decimalsInput = (token: string) => ({
  type: "integer",
  minimum: 0,
  maximum: MAX_DECIMALS,
  description: `Optional: how many decimals ${token} has. When the kit or Sato Hub holds another figure, no price is given.`,
});
const tokenOutput = {
  type: "object",
  properties: {
    address: { type: "string", pattern: ADDRESS_PATTERN },
    symbol: { description: "The kit's name for it, else the one Sato Hub gives, else null." },
    decimals: { description: "A whole number, or null when nobody stated it." },
    decimals_from: { description: "kit, you or sato_hub; null when nobody stated it." },
  },
  required: ["address", "symbol", "decimals", "decimals_from"],
};

export function swapPreviewDescriptor(): ActionDescriptor {
  return {
    schema: ACTION_SCHEMA_ID,
    id: ID,
    name: odaIdToToolName(ID),
    version: "0.1.0",
    title: "Preview a swap price without a wallet",
    description:
      `Asks Sato Hub what a swap on ${CHAIN_NAME} would give, with no wallet, taker, policy or key. The result is an estimate, not an offer: it carries no transaction, cannot be signed, and is no part of a swap. The kit checks Sato Hub's signature and that the answer is about the same tokens and amount. The result states the source venue, the Sato Hub fee, how old the quote is and which venues were out; null means unknown, not zero. When there is no price, status is no_price and reason says why. The Sato Hub endpoint was not live when this version was written; until it is, the reason is not_offered. Sato Hub writes no quote receipt or referral for a preview, but keeps its ordinary access log.`,
    effects: ["quote"],
    custody: { reads_key: false, sends_key: false, moves_funds: "never" },
    chains: [CHAIN],
    input_schema: {
      type: "object",
      properties: {
        chain: chainSchema([CHAIN], "The one chain a preview covers."),
        sell_token: tokenInput("The token sold"),
        buy_token: tokenInput("The token bought"),
        sell_amount: baseUnitsSchema("How much of sell_token, in its base units: digits only, above zero."),
        sell_decimals: decimalsInput("sell_token"),
        buy_decimals: decimalsInput("buy_token"),
      },
      required: ["chain", "sell_token", "buy_token", "sell_amount"],
      additionalProperties: false,
    },
    output_schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["preview", "no_price"] },
        reason: { description: "Why there is no price; null when there is one." },
        message: { type: "string", description: "What came back, in plain words. Show this to the person." },
        can_be_signed: { type: "boolean", enum: [false] },
        signed: { type: "boolean", enum: [false], description: "No transaction was signed." },
        sent: { type: "boolean", enum: [false], description: "No transaction was sent." },
        chain: { type: "string", enum: [CHAIN] },
        endpoint: { type: "string", description: "The Sato Hub address that was asked." },
        sell: tokenOutput,
        buy: tokenOutput,
        sell_amount: { type: "string", pattern: "^[0-9]{1,78}$" },
        sell_amount_decimal: { description: "The same amount with its decimals applied, or null when they are not known." },
        estimated_buy_amount: { description: "Base units of buy_token, an estimate from one quote; null when there is no price, never zero." },
        estimated_buy_amount_decimal: { description: "The same estimate with its decimals applied, or null when they are not known." },
        venue: { description: "The venue the quote came from, through Sato Hub; null when not stated." },
        sato_fee: {
          type: "object",
          description: "The Sato Hub fee a swap built from such a quote would carry. Null fields are unknown, not zero.",
          properties: {
            state: { type: "string", enum: ["stated", "none_on_this_quote", "unknown", "not_stated"] },
            bps: { description: "In basis points, or null." },
            taken_from: { description: "sell_token, buy_token or null." },
            included_in_estimate: { description: "Whether the estimate already has it taken out; null when not stated." },
            scheduled_bps: { description: "What Sato Hub's schedule sets for this pair, or null." },
            explanation: { type: "string" },
          },
          required: ["state", "bps", "taken_from", "included_in_estimate", "scheduled_bps", "explanation"],
        },
        quote: {
          type: "object",
          description: "How old the quote is.",
          properties: {
            quoted_at: { description: "When Sato Hub started asking the venues, or null." },
            age_seconds: { description: "Null when it cannot be told." },
            age_by: { description: "this_computers_clock, sato_hub_times or null." },
            stale_after_seconds: { description: "Sato Hub's own cut-off, or null." },
            stale: { description: "true: ask again. null: not known." },
            explanation: { type: "string" },
          },
          required: ["quoted_at", "age_seconds", "age_by", "stale_after_seconds", "stale", "explanation"],
        },
        unavailable_venues: { description: "Venues that gave no price Sato Hub used, each with Sato Hub's reason; null when not stated." },
        venue_outages: { description: "Venues that timed out, failed or answered with an error; null when not stated." },
        outage_note: { type: "string" },
        not_checked: { type: "string" },
        needed: { type: "array", items: { type: "string" }, description: "The input fields to change." },
        retry_after_seconds: { description: "When to ask again; null when Sato Hub does not say." },
        signature_problem: { type: "string", description: "Why the signature check turned the answer down." },
        hub_code: { description: "Sato Hub's own code for a missing quote, or null." },
        hub_signature: { type: "object", description: "The key id and time of the Sato Hub signature that was checked.", properties: { kid: { type: "string" }, signed_at: { type: "string" } }, required: ["kid", "signed_at"] },
      },
      required: ["status", "reason", "message", "can_be_signed", "signed", "sent", "chain", "endpoint", "estimated_buy_amount"],
    },
    policy: { rules: [] },
    receipt: false,
    fixtures: [...SWAP_PREVIEW_FIXTURES],
    upstream: {},
    sponsored: null,
  };
}

/** Hands the preview its fetch, clock and user agent, and nothing else from the context. */
export function swapPreviewAction(seams: SwapPreviewTestSeams = {}): ReadAction<unknown, SwapPreviewResult> {
  return {
    descriptor: swapPreviewDescriptor(),
    run: (input, ctx) => swapPreview(input, { fetch: ctx.fetch, clock: ctx.clock, userAgent: ctx.userAgent, ...seams }),
  };
}
