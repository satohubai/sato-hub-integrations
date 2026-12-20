/**
 * `buildVerifiedSwap` — ask Sato Hub to build a swap, then refuse to hand the
 * transaction back unless three things hold:
 *
 *   1. THE SIGNATURE VERIFIES against a key PINNED IN THIS PACKAGE (or a key
 *      list you pass in yourself). A key id we do not already hold is refused.
 *      Nothing here fetches a JWKS: a verifier that downloads the key it is
 *      about to trust from the party it is checking has checked nothing.
 *   2. THE SIGNED FEE fits YOUR ceiling: the basis points AND the leg the fee
 *      is taken on (`in` = the input token, `out` = the output token). A side
 *      you did not give a ceiling for is refused. A missing fee field is
 *      refused, never read as zero.
 *   3. THE ANSWER IS THE ONE YOU ASKED FOR: build-tx mode, a route id, a
 *      transaction, signed recently, and bound to your request: the amount,
 *      the input and output chains, each token you named by address, the
 *      recipient, and the EVM chain id of the transaction.
 *
 * THE TAKER IS NOT BOUND. Sato Hub does not yet sign the taker into the
 * answer, so a genuine build for another wallet would pass this check on the
 * taker alone. Until the hub signs it, check the transaction's sender
 * (`tx.from`, where your signer exposes it) and target (`tx.to`) yourself
 * before you sign.
 *
 * Then it returns the UNSIGNED transaction. It never holds a key, never signs
 * and never broadcasts. You read the transaction, you sign it or you throw it
 * away. A verified signature proves these bytes left Sato Hub unaltered at the
 * stamped time; it is not a claim that the trade is wise or that the quote
 * will fill.
 *
 * The wire: `POST /api/swap/quote` with `mode: "build-tx"`. The current fee
 * schedule is published at https://satohub.ai/pricing; this module never
 * types a rate, you choose your own ceiling.
 */

import type { FetchLike } from "./client.js";
import { DEFAULT_BASE_URL, DEFAULT_USER_AGENT } from "./client.js";
import { parseSignatureHeader } from "./signing.js";
import { verifyBodySignature, verifyResponseSignature, type Jwk, type VerifyResult } from "./verify.js";

// ── pinned keys ─────────────────────────────────────────────────────────────

/**
 * The Sato Hub response-signing public keys this release trusts.
 *
 * A key reaches this list only in a published release of this package, never
 * at run time. When Sato Hub rotates its key, a new release ships the new
 * public key here and keeps the retired one for the 90 days the hub promises
 * to keep publishing it.
 *
 * Pinned: kid `b04bd38b`, an Ed25519 (OKP) key, checked 2026-12-20 against
 * https://satohub.ai/.well-known/jwks.json and against the key the Sato Agent
 * kit pins. The kid is the first 8 hex characters of sha256 over the raw
 * 32-byte public key (`x`); the test suite re-derives it.
 */
export const PINNED_SATO_KEYS: readonly Jwk[] = Object.freeze([
  Object.freeze({
    kty: "OKP",
    crv: "Ed25519",
    x: "O6p4TLC9-KCD0JOA8Uga4cpX5G56DhgOEE884qIk7Zg",
    kid: "b04bd38b",
    use: "sig",
    alg: "EdDSA",
  }),
]);

// ── types ───────────────────────────────────────────────────────────────────

export type FeeSide = "in" | "out";

/**
 * The most you accept, in basis points, per fee leg. A leg left out is not
 * accepted at all. `{ in: 30 }` accepts a fee of up to 30 bps on the input
 * token and refuses any fee taken on the output token.
 */
export type FeeCeiling = Partial<Record<FeeSide, number>>;

export type SwapBuildInput = {
  /** The input token's chain, e.g. "base", "solana". */
  chain_in: string;
  /** The output token's chain, for a cross-chain order. Absent = same chain. */
  chain_out?: string;
  token_in: string;
  token_out: string;
  /** Integer amount of token_in in its smallest unit, as a string. */
  amount_in: string;
  /** The address that will sign. Sato Hub gates and simulates against it. */
  taker: string;
  recipient?: string;
  slippage_bps?: number;
  /** Unix seconds the quote should stay good until. */
  deadline?: number;
  /** Pin one venue by its id. */
  venue?: string;
  referrer?: string;
};

export type BuildVerifiedSwapOptions = {
  /** Your fee ceiling. Required: there is no default rate. */
  feeCeiling: FeeCeiling;
  /** Keys to trust instead of PINNED_SATO_KEYS. Still never fetched. */
  pinnedKeys?: readonly Jwk[];
  baseUrl?: string;
  fetch?: FetchLike;
  /** Request deadline in ms. Default 45000 (a build runs live venue reads and a simulation). */
  timeoutMs?: number;
  /** Defaults to this package's own user agent. */
  userAgent?: string;
  /** Refuse an answer signed longer ago than this, in ms. Default 120000. */
  maxAgeMs?: number;
  /** Clock, for tests. */
  now?: () => number;
};

/** The unsigned transaction exactly as Sato Hub built it. */
export type UnsignedSwapTx = {
  to: string | null;
  approval_target: string | null;
  data: string | null;
  value: string | null;
  gas: string | null;
  chain_id: number | null;
  /** Solana: the unsigned transaction, base64. */
  transaction_base64: string | null;
};

export type VerifiedSwapFee = {
  bps: number;
  /** Null only when `bps` is 0: no fee, so no leg. */
  side: FeeSide | null;
  token: string | null;
  tier: string | null;
  recipient: string | null;
};

export type VerifiedSwapQuote = {
  venue: string | null;
  chain: string | null;
  chain_out: string | null;
  token_in: string | null;
  token_out: string | null;
  amount_in: string;
  amount_out: string | null;
  price_impact: unknown;
  disclosure: string | null;
  checked_at: string | null;
  /** Steps YOU must take before the transaction can succeed (an approval, a balance). */
  preconditions: unknown[];
};

export type VerifiedSwapReceipt = {
  url: string | null;
  written: boolean | null;
  degraded: unknown;
  reason: string | null;
};

export type VerifiedSwap = {
  ok: true;
  unsignedTx: UnsignedSwapTx;
  quote: VerifiedSwapQuote;
  fee: VerifiedSwapFee;
  routeId: string;
  receipt: VerifiedSwapReceipt | null;
  signature: { kid: string; signed_at: string; via: "header" | "body" };
  /** The parsed body, untouched, for anyone who wants the rest of it. */
  body: Record<string, unknown>;
};

export type SwapRefusalCode =
  | "network_error"
  | "http_error"
  | "bad_response"
  | "unsigned"
  | "unknown_kid"
  | "bad_signature"
  | "stale"
  | "no_route"
  | "wrong_answer"
  | "withheld"
  | "fee_missing"
  | "fee_side_not_allowed"
  | "fee_above_ceiling";

export type SwapRefusal = {
  ok: false;
  code: SwapRefusalCode;
  /** A plain sentence saying why nothing was handed back. */
  reason: string;
  status?: number;
  /** The parsed body when one arrived and parsed. Never a transaction to sign. */
  body?: unknown;
};

export type VerifiedSwapResult = VerifiedSwap | SwapRefusal;

// ── the call ────────────────────────────────────────────────────────────────

const SWAP_BUILD_PATH = "/api/swap/quote";
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_AGE_MS = 120_000;
/** A signature stamped slightly in the future is clock skew; much more is refused. */
const FUTURE_SKEW_MS = 60_000;

function refuse(code: SwapRefusalCode, reason: string, extra: { status?: number; body?: unknown } = {}): SwapRefusal {
  return { ok: false, code, reason, ...extra };
}

function assertCeiling(c: FeeCeiling | undefined): void {
  if (!c || typeof c !== "object") throw new TypeError("feeCeiling is required, e.g. { in: 30 }. See https://satohub.ai/pricing for the current schedule.");
  const sides = Object.keys(c);
  if (!sides.length) throw new TypeError("feeCeiling names no fee leg; give at least one of `in` or `out`.");
  for (const k of sides) {
    if (k !== "in" && k !== "out") throw new TypeError(`feeCeiling has an unknown leg "${k}"; only "in" and "out" exist.`);
    const v = c[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new TypeError(`feeCeiling.${k} must be a non-negative number of basis points.`);
  }
}

function buildBody(input: SwapBuildInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    chain_in: input.chain_in,
    token_in: input.token_in,
    token_out: input.token_out,
    amount_in: input.amount_in,
    taker: input.taker,
    mode: "build-tx",
  };
  for (const k of ["chain_out", "recipient", "slippage_bps", "deadline", "venue", "referrer"] as const) {
    const v = input[k];
    if (v !== undefined && v !== null && v !== "") body[k] = v;
  }
  return body;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * Which key signed this, before any cryptography: the header's kid, else the
 * embedded block's. Used to tell "a key we do not hold" from "a bad signature".
 */
function claimedKid(headers: Headers, parsed: Record<string, unknown>): { kid: string; via: "header" | "body" } | null {
  const h = parseSignatureHeader(headers.get("Sato-Signature"));
  if (h) return { kid: h.kid, via: "header" };
  const sig = (parsed.meta as { signature?: { kid?: unknown } } | undefined)?.signature;
  return sig && typeof sig.kid === "string" ? { kid: sig.kid, via: "body" } : null;
}

/**
 * Verify against the pinned keys only. The header signature covers the exact
 * bytes received and is preferred; the embedded `meta.signature` is the
 * fallback for a proxy that dropped the headers.
 */
export function verifyPinned(
  text: string,
  headers: Headers,
  parsed: Record<string, unknown>,
  keys: readonly Jwk[],
): { ok: true; kid: string; signed_at: string; via: "header" | "body" } | SwapRefusal {
  const claimed = claimedKid(headers, parsed);
  if (!claimed) return refuse("unsigned", "Sato Hub sent this build without a signature, so it cannot be checked. Nothing was handed back.");
  if (!keys.some((k) => k.kid === claimed.kid)) {
    return refuse(
      "unknown_kid",
      `Signed under key ${claimed.kid}, which this package does not pin. A new key is trusted only through a new package release, never fetched at run time.`,
    );
  }
  const jwks = { keys: keys.slice() };
  const result: VerifyResult =
    claimed.via === "header" ? verifyResponseSignature(text, headers, jwks) : verifyBodySignature(parsed, jwks);
  if (!result.ok) return refuse("bad_signature", `The signature does not match the answer: ${result.reason}`);
  return { ok: true, kid: result.kid, signed_at: result.signed_at, via: claimed.via };
}

/**
 * Check the signed fee against the caller's ceiling. Pure, exported so a
 * plugin can show the same refusal before it ever calls out.
 */
export function checkFeeCeiling(body: Record<string, unknown>, ceiling: FeeCeiling): { ok: true; fee: VerifiedSwapFee } | SwapRefusal {
  for (const k of ["sato_fee_bps", "sato_fee_side"]) {
    if (!(k in body)) return refuse("fee_missing", `The answer carries no ${k}. A fee that is not stated is not accepted.`);
  }
  const bps = body.sato_fee_bps;
  const side = body.sato_fee_side;
  if (typeof bps !== "number" || !Number.isFinite(bps) || bps < 0) {
    return refuse("fee_missing", "The answer does not state the fee in basis points (sato_fee_bps is null or not a number). Unknown is not zero.");
  }
  const fee: VerifiedSwapFee = {
    bps,
    side: side === "in" || side === "out" ? side : null,
    token: str(body.sato_fee_token),
    tier: str(body.sato_fee_tier),
    recipient: str(body.sato_fee_recipient),
  };
  // No fee at all: nothing is taken, so there is no leg to check.
  if (bps === 0) return { ok: true, fee };
  if (fee.side === null) {
    return refuse("fee_missing", "The answer charges a fee but does not say which leg it is taken on (sato_fee_side). Unknown is refused.");
  }
  const max = ceiling[fee.side];
  if (max === undefined) {
    return refuse("fee_side_not_allowed", `The fee is taken on the ${fee.side === "in" ? "input" : "output"} token, and your ceiling accepts no fee on that leg.`);
  }
  if (bps > max) {
    return refuse("fee_above_ceiling", `The signed fee is ${bps} bps on the ${fee.side === "in" ? "input" : "output"} token, above your ceiling of ${max} bps.`);
  }
  return { ok: true, fee };
}

// ── request binding ─────────────────────────────────────────────────────────

/**
 * The swap chains and the spellings that name each, mirrored from the Sato Hub
 * app's chain table (only what a swap request may say). The hub echoes either
 * the caller's spelling or the display name, so both sides are read through
 * this table before they are compared. A spelling not in it is compared as
 * written, case-insensitively: a chain is never guessed. Ethereum, Avalanche
 * and Optimism are chains the hub's EVM swap venue quotes; their spellings
 * are the hub's own aliases for them.
 */
const SWAP_CHAIN_TABLE: ReadonlyArray<{ key: string; chainId: number | null; spellings: readonly string[] }> = [
  { key: "base", chainId: 8453, spellings: ["base", "base-mainnet", "8453", "eip155:8453"] },
  {
    key: "bnb",
    chainId: 56,
    spellings: ["bnb chain", "bnb-chain", "bsc", "bnb", "bnbchain", "binance", "bnb-smart-chain", "bnb smart chain", "binance-smart-chain", "binance smart chain", "bsc-mainnet", "56", "eip155:56"],
  },
  { key: "arbitrum", chainId: 42161, spellings: ["arbitrum", "arb", "arbitrum-one", "arbitrum one", "arbitrum-mainnet", "42161", "eip155:42161"] },
  { key: "polygon", chainId: 137, spellings: ["polygon", "matic", "pol", "polygon-pos", "polygon pos", "polygon-mainnet", "137", "eip155:137"] },
  { key: "ethereum", chainId: 1, spellings: ["ethereum", "eth", "mainnet", "ethereum-mainnet", "1", "eip155:1"] },
  { key: "avalanche", chainId: 43114, spellings: ["avalanche", "avax", "avalanche-c", "avalanche-c-chain", "43114", "eip155:43114"] },
  { key: "optimism", chainId: 10, spellings: ["optimism", "op", "op-mainnet", "optimism-mainnet", "10", "eip155:10"] },
  { key: "solana", chainId: null, spellings: ["solana", "sol", "mainnet-beta", "solana-mainnet", "solana:5eykt4usfv8p8njdtrepy1vzqkqzkvdp"] },
];

const CHAIN_BY_SPELLING = new Map<string, { key: string; chainId: number | null }>();
for (const c of SWAP_CHAIN_TABLE) for (const s of c.spellings) CHAIN_BY_SPELLING.set(s, { key: c.key, chainId: c.chainId });

/** The chain key a spelling names, or the trimmed lowercase spelling itself when the table does not know it. */
export function swapChainKey(spelling: string): string {
  const t = spelling.trim().toLowerCase();
  return CHAIN_BY_SPELLING.get(t)?.key ?? t;
}

function chainIdOf(spelling: string): number | null | undefined {
  return CHAIN_BY_SPELLING.get(spelling.trim().toLowerCase())?.chainId;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * Same address on `chain`: case-insensitive for EVM hex, exact for anything
 * else. On Solana (base58, case-sensitive) it is always exact, even for a
 * string that happens to look like EVM hex.
 */
function sameAddress(a: string, b: string, chain: string): boolean {
  const x = a.trim();
  const y = b.trim();
  const evm = swapChainKey(chain) !== "solana" && EVM_ADDRESS.test(x) && EVM_ADDRESS.test(y);
  return evm ? x.toLowerCase() === y.toLowerCase() : x === y;
}

const isAddress = (s: string) => EVM_ADDRESS.test(s) || SOLANA_ADDRESS.test(s);

/**
 * Is this signed answer an answer to THIS request? A genuine Sato Hub
 * signature over someone else's build must not pass. Checks the amount, the
 * chains (normalised), each token you named by address (a symbol is resolved
 * by the hub, so it cannot be compared), the recipient, and the EVM chain id.
 *
 * THE TAKER IS NOT BOUND: the hub does not yet sign it into the answer. Check
 * the transaction's sender and target yourself before signing.
 */
export function checkRequestBinding(
  input: SwapBuildInput,
  body: Record<string, unknown>,
  tx: Partial<UnsignedSwapTx>,
): { ok: true } | SwapRefusal {
  const wrong = (reason: string) => refuse("wrong_answer", reason);
  if (body.amount_in !== input.amount_in) {
    return wrong(`The answer is for amount_in ${JSON.stringify(body.amount_in)}, not the ${input.amount_in} you asked for.`);
  }

  const chain = str(body.chain);
  if (!chain || swapChainKey(chain) !== swapChainKey(input.chain_in)) {
    return wrong(`The answer is for chain ${JSON.stringify(body.chain)}, not ${input.chain_in}.`);
  }
  const wantOut = input.chain_out && swapChainKey(input.chain_out) !== swapChainKey(input.chain_in) ? swapChainKey(input.chain_out) : null;
  const gotOutRaw = str(body.chain_out);
  const gotOut = gotOutRaw && swapChainKey(gotOutRaw) !== swapChainKey(chain) ? swapChainKey(gotOutRaw) : null;
  if (gotOut !== wantOut) {
    return wrong(`The answer's output chain is ${JSON.stringify(body.chain_out)}, not ${input.chain_out ? JSON.stringify(input.chain_out) : "the same chain"}.`);
  }

  // The output side lives on the output chain (the input chain when the order is same-chain).
  const outChain = input.chain_out?.trim() ? input.chain_out : input.chain_in;
  for (const k of ["token_in", "token_out"] as const) {
    const asked = input[k].trim();
    if (!isAddress(asked)) continue;
    const got = str(body[k]);
    const onChain = k === "token_in" ? input.chain_in : outChain;
    if (!got || !sameAddress(got, asked, onChain)) return wrong(`The answer's ${k} is ${JSON.stringify(body[k])}, not the ${asked} you asked for.`);
  }

  // Where the output goes. Asked for a recipient: it must be that one. Asked for none: it must be
  // the taker (a cross-chain answer echoes the taker as its destination; a same-chain answer
  // carries null, which means the taker). Compared on the output chain's address rules.
  const taker = input.taker.trim();
  const askedRecipient = input.recipient?.trim() || null;
  const expected = askedRecipient ?? taker;
  const gotRecipient = str(body.recipient)?.trim() || null;
  const effective = gotRecipient ?? taker;
  if (!sameAddress(effective, expected, outChain)) {
    return wrong(
      `The answer sends the output to ${gotRecipient ?? "the taker"}, not to ${askedRecipient ?? `the taker (${taker})`} as you asked.`,
    );
  }

  const wantId = chainIdOf(input.chain_in);
  if (typeof wantId === "number" && tx.chain_id !== wantId) {
    return wrong(`The transaction is for chain id ${JSON.stringify(tx.chain_id ?? null)}, not ${wantId} (${input.chain_in}).`);
  }
  if (wantId === null && tx.chain_id != null) {
    return wrong(`The transaction carries EVM chain id ${tx.chain_id}, but you asked for ${input.chain_in}.`);
  }
  return { ok: true };
}

/**
 * Fetch a swap build from Sato Hub, verify it and check its fee. Returns the
 * unsigned transaction, or a refusal with a plain reason. Never throws for
 * anything Sato Hub or the network did; throws only when the call itself is
 * malformed (a missing ceiling, a missing field).
 */
export async function buildVerifiedSwap(input: SwapBuildInput, opts: BuildVerifiedSwapOptions): Promise<VerifiedSwapResult> {
  assertCeiling(opts?.feeCeiling);
  for (const k of ["chain_in", "token_in", "token_out", "amount_in", "taker"] as const) {
    if (typeof input?.[k] !== "string" || !input[k].trim()) throw new TypeError(`${k} is required.`);
  }
  if (!/^[0-9]{1,78}$/.test(input.amount_in)) throw new TypeError("amount_in must be an integer string in the token's smallest unit.");

  const keys = opts.pinnedKeys ?? PINNED_SATO_KEYS;
  const doFetch = opts.fetch ?? (globalThis.fetch as FetchLike | undefined);
  if (!doFetch) throw new Error("No fetch available. Pass one as opts.fetch.");
  const url = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "") + SWAP_BUILD_PATH;
  const now = opts.now ?? Date.now;

  let res: Response;
  let text: string;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers: {
        "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(buildBody(input)),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    return refuse("network_error", `Could not reach Sato Hub: ${(e as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse(res.ok ? "bad_response" : "http_error", res.ok ? "Sato Hub's answer was not JSON." : `Sato Hub answered ${res.status}.`, { status: res.status });
  }
  if (!res.ok) {
    const err = (parsed as { error?: unknown; message?: unknown } | null) ?? {};
    const said = str(err.message) ?? str(err.error);
    // An error body is unverified: only its error text comes back, never anything that could be signed.
    return refuse("http_error", `Sato Hub answered ${res.status}${said ? `: ${said}` : "."}`, {
      status: res.status,
      body: { error: str(err.error), message: str(err.message) },
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refuse("bad_response", "Sato Hub's answer was not a JSON object.");
  const body = parsed as Record<string, unknown>;

  // 1. The signature, against pinned keys only. Before anything in the body is believed.
  //    A signature refusal carries NO body: an unverified transaction must never reach a caller.
  const sig = verifyPinned(text, res.headers, body, keys);
  if (!sig.ok) return sig;
  const signedAt = Date.parse(sig.signed_at);
  if (!Number.isFinite(signedAt)) return refuse("bad_signature", "The signature's timestamp cannot be read.", { body });
  const age = now() - signedAt;
  const maxAge = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  if (age > maxAge) return refuse("stale", `This build was signed ${Math.round(age / 1000)} s ago, older than your limit of ${Math.round(maxAge / 1000)} s. Ask for a fresh one.`, { body });
  if (age < -FUTURE_SKEW_MS) return refuse("stale", "This build is stamped in the future; your clock or the answer is wrong.", { body });

  // 2. Is this an answer to the question asked?
  if ("unavailable" in body && !("route_id" in body)) {
    return refuse("no_route", str(body.unavailable) ?? "No venue could quote this swap.", { body });
  }
  if (body.mode !== "build-tx") return refuse("wrong_answer", `Expected a build-tx answer, got mode ${JSON.stringify(body.mode)}.`, { body });
  const routeId = str(body.route_id);
  if (!routeId) return refuse("wrong_answer", "The answer carries no route_id.", { body });

  // 3. No transaction: the hub's own reason (a pause, a policy hold, a gate refusal), before
  //    any fee is read. A held answer carries null fee fields by design; that is a hold, not a fee problem.
  const tx = body.tx as UnsignedSwapTx | null | undefined;
  if (!tx || typeof tx !== "object") {
    const w = body.withheld as { reason?: unknown; rule?: unknown } | null | undefined;
    const why = str(w?.reason) ?? "Sato Hub returned no transaction.";
    return refuse("withheld", str(w?.rule) ? `${why} (rule ${w!.rule})` : why, { body });
  }

  // 4. Bound to YOUR request: amount, chains, address tokens, recipient, chain id.
  const binding = checkRequestBinding(input, body, tx);
  if (!binding.ok) return { ...binding, body };

  // 5. The fee, against your ceiling.
  const fee = checkFeeCeiling(body, opts.feeCeiling);
  if (!fee.ok) return { ...fee, body };

  if (!(str(tx.to) && str(tx.data)) && !str(tx.transaction_base64)) {
    return refuse("bad_response", "The transaction has neither a target and calldata nor a Solana transaction.", { body });
  }

  const receiptRaw = body.receipt as { written?: unknown; degraded?: unknown; reason?: unknown } | null | undefined;
  const receiptUrl = str(body.receipt_url);
  const receipt: VerifiedSwapReceipt | null =
    receiptRaw || receiptUrl
      ? {
          url: receiptUrl,
          written: typeof receiptRaw?.written === "boolean" ? receiptRaw.written : null,
          degraded: receiptRaw?.degraded ?? null,
          reason: str(receiptRaw?.reason),
        }
      : null;

  return {
    ok: true,
    unsignedTx: {
      to: str(tx.to),
      approval_target: str(tx.approval_target),
      data: str(tx.data),
      value: str(tx.value),
      gas: str(tx.gas),
      chain_id: typeof tx.chain_id === "number" ? tx.chain_id : null,
      transaction_base64: str(tx.transaction_base64),
    },
    quote: {
      venue: str(body.venue),
      chain: str(body.chain),
      chain_out: str(body.chain_out),
      token_in: str(body.token_in),
      token_out: str(body.token_out),
      amount_in: input.amount_in,
      amount_out: str(body.amount_out),
      price_impact: body.price_impact ?? null,
      disclosure: str(body.disclosure),
      checked_at: str(body.checked_at),
      preconditions: Array.isArray(body.preconditions) ? body.preconditions : [],
    },
    fee: fee.fee,
    routeId,
    receipt,
    signature: { kid: sig.kid, signed_at: sig.signed_at, via: sig.via },
    body,
  };
}
