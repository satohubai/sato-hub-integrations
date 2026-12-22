// Paying one x402 intent: the terms asked for again, the EIP-3009 authorization
// the signer gets, the paid request and its answer.
//
// Wire formats: github.com/x402-foundation/x402, specs/ as of commit e8134092
// (2026-12-21): x402-specification-v1.md and -v2.md, transports-v1/http.md,
// transports-v2/http.md, schemes/exact/scheme_exact_evm.md.
//   v1: X-PAYMENT, base64 JSON { x402Version: 1, scheme, network, payload };
//       settlement in X-PAYMENT-RESPONSE.
//   v2: PAYMENT-SIGNATURE, base64 JSON { x402Version: 2, resource, accepted,
//       payload, extensions }; settlement in PAYMENT-RESPONSE. `accepted` is the
//       seller's own requirement object, and `resource` and `extensions` its own
//       values: the spec has the client send them back.
//   payload = { signature, authorization: { from, to, value, validAfter,
//       validBefore, nonce } }, numbers as decimal strings.
//
// What the seller sends is untrusted. Its words reach no error and no record,
// except a status number, an error code of a fixed shape and a transaction hash.
import { randomBytes, randomUUID } from "node:crypto";
import { domainSeparator, getAddress, hashTypedData, parseAbi, parseSignature, recoverAddress, serializeSignature } from "viem";
import type { Hex } from "viem";
import { canonicalJson } from "../spec/index.js";
import type { UnsignedTypedData } from "../spec/index.js";
import { EVM_CHAIN_IDS } from "../actions/_util.js";
import type { EvmChain } from "../actions/_util.js";
import { isUsdc, transferMethod, x402Offers } from "../actions/x402_prepare.js";
import type { X402Offer, X402Requirement } from "../actions/x402_prepare.js";
import { TimedOutError, clean, getBounded } from "../hub/bounded.js";
import { x402Chain } from "../policy/known-chain.js";
import { redactText } from "../send-errors.js";
import { compactToFull } from "../signers/match.js";
import type { KitFetch } from "../types.js";
import type { AnswerEvent, ClaimEvent, PaidResource, PaymentEvent, SellerClaim, YesNoUnknown } from "./record.js";

/** The authorization starts this long before now, for clocks and blocks that run behind. */
const BACKDATE_S = 60;
/** The longest an authorization lives, whatever the seller allows. */
export const MAX_WINDOW_S = 300;
/** Below this there is no time to sign, send and settle. */
const MIN_WINDOW_S = 15;
/** A signature that comes with less than this left is not asked for. */
const SIGN_MARGIN_S = 5;
const TERMS = { timeoutMs: 15_000, maxBytes: 256 * 1024 };
const PAID = { timeoutMs: 30_000, maxBytes: 1024 * 1024 };
/** Common servers refuse more than 16 KB of headers. */
const MAX_HEADER_CHARS = 15 * 1024;

/** The chains execute pays an x402 payment on: every EVM chain x402.prepare knows. */
const PAYS_ON = ["base", "base-sepolia", "ethereum", "sepolia", "polygon", "arbitrum", "optimism"];
export const PAYS = `execute pays x402 payments of scheme "exact" on ${PAYS_ON.join(", ")}, with a token that has EIP-3009 transferWithAuthorization (USDC does)`;

/** The EIP-712 domain of each chain's own USDC. The kit's values, not the seller's. */
const USDC_DOMAIN: Record<string, { name: string; version: string }> = {
  base: { name: "USD Coin", version: "2" },
  ethereum: { name: "USD Coin", version: "2" },
  polygon: { name: "USD Coin", version: "2" },
  arbitrum: { name: "USD Coin", version: "2" },
  optimism: { name: "USD Coin", version: "2" },
  "base-sepolia": { name: "USDC", version: "2" },
};

const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

export const EIP3009_ABI = parseAbi([
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** What the intent is for, from its own bound payload and params. */
export type X402Terms = Omit<X402Requirement, "chain"> & { url: string; chain: EvmChain; chain_id: number; payer: string | null };

/** The terms of an x402 intent, or why execute cannot pay it. */
export function payableTerms(unsigned: { network: string; resource: string; pay_to: string; asset: string; amount: string }, params: unknown): X402Terms | { why: string } {
  const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
  const chain = x402Chain(unsigned.network);
  if (!chain || !PAYS_ON.includes(chain)) return { why: `network ${clean(redactText(String(unsigned.network)), 60)} is not one it pays on. ${PAYS}` };
  if (p.scheme !== "exact") return { why: `scheme ${clean(redactText(String(p.scheme)), 40)} is not one it pays. ${PAYS}` };
  if (typeof p.url !== "string" || (p.x402_version !== 1 && p.x402_version !== 2)) return { why: `it does not say which URL and x402 version to pay. ${PAYS}` };
  if (!isAddress(unsigned.asset) || !isAddress(unsigned.pay_to)) return { why: `its asset or payee is not an EVM address. ${PAYS}` };
  const { network, resource, pay_to, asset, amount } = unsigned;
  return {
    url: p.url, x402_version: p.x402_version, scheme: p.scheme, network, resource, pay_to, asset, amount,
    chain: chain as EvmChain, chain_id: EVM_CHAIN_IDS[chain as EvmChain], payer: typeof p.payer === "string" ? p.payer : null,
  };
}

const isAddress = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);

/**
 * Asks the seller for its terms again and gives back the offer that still says
 * exactly what the intent says. Anything else throws, before anything is signed.
 */
export async function sameTerms(t: X402Terms, ask: { fetch: KitFetch; userAgent: string }): Promise<X402Offer> {
  let answer;
  try {
    answer = await getBounded(ask.fetch, t.url, { ...TERMS, userAgent: ask.userAgent, redirect: "manual", read: [402] });
  } catch (e) {
    throw new Error(`the seller could not be asked for its terms again (${e instanceof TimedOutError ? "it took too long" : "the request failed"}), so nothing was signed`);
  }
  if (answer.status !== 402) {
    const what = redirects(answer.status) ? "with a redirect, which is not followed when paying" : `HTTP ${answer.status}, not 402`;
    throw new Error(`asked for its terms again, the seller answered ${what}, so nothing was signed`);
  }
  if (answer.text === null) throw new Error("asked for its terms again, the seller answered with more than the kit reads, so nothing was signed");
  let body: unknown = null;
  try {
    body = JSON.parse(answer.text);
  } catch {
    // v2 keeps the terms in a header
  }
  const lower = (v: string) => v.toLowerCase();
  const differs = ({ req, raw }: X402Offer): string[] => [
    ...(req.x402_version === t.x402_version ? [] : ["x402 version"]),
    ...(req.scheme === t.scheme ? [] : ["scheme"]),
    ...(req.network === t.network ? [] : ["network"]),
    ...(lower(req.asset) === lower(t.asset) ? [] : ["asset"]),
    ...(lower(req.pay_to) === lower(t.pay_to) ? [] : ["payee"]),
    ...(req.amount === t.amount ? [] : ["amount"]),
    ...(req.resource === t.resource ? [] : ["resource"]),
    ...(transferMethod(raw) === "eip3009" ? [] : ["transfer method"]),
  ];
  const offers = x402Offers(answer.headers, body, t.url);
  let closest: string[] | null = null;
  for (const offer of offers) {
    const d = differs(offer);
    if (d.length === 0) return offer;
    if (!closest || d.length < closest.length) closest = d;
  }
  throw new Error(
    closest
      ? `the seller's terms are no longer the ones in the intent (different: ${closest.join(", ")}), so nothing was signed`
      : "asked for its terms again, the seller gave none the kit can read, so nothing was signed",
  );
}

const redirects = (status: number) => status === 0 || (status >= 300 && status < 400);

/** Reads the token contract. Throws when it cannot. */
export type TokenReads = { domainSeparator(): Promise<unknown>; used(payer: Hex, nonce: Hex): Promise<unknown> };

/**
 * The authorization for these terms, before the signer sees it: the kit's own
 * nonce and time window, and a domain the kit knows or the token contract
 * confirms. `reads` is null when the kit cannot read this chain.
 */
export async function newClaim(t: X402Terms, offer: X402Offer, payer: string, nowMs: number, reads: TokenReads | null): Promise<ClaimEvent> {
  const allowed = offer.raw.maxTimeoutSeconds;
  if (typeof allowed !== "number" || !Number.isFinite(allowed) || allowed < MIN_WINDOW_S) {
    throw new Error(`the seller gives no time limit (maxTimeoutSeconds) of ${MIN_WINDOW_S} seconds or more, so nothing was signed`);
  }
  const now = Math.floor(nowMs / 1000);
  const extra = (typeof offer.raw.extra === "object" && offer.raw.extra !== null ? offer.raw.extra : {}) as Record<string, unknown>;
  const known = isUsdc(t.chain, t.asset) ? USDC_DOMAIN[t.chain] : undefined;
  const domain = known ?? { name: extra.name as string, version: extra.version as string };
  if (known && ((extra.name !== undefined && extra.name !== known.name) || (extra.version !== undefined && extra.version !== known.version))) {
    throw new Error("the seller names another signing domain (extra.name, extra.version) than this token has, so nothing was signed");
  }
  if (typeof domain.name !== "string" || typeof domain.version !== "string" || domain.name.length > 100 || domain.version.length > 20) {
    throw new Error("the seller does not name the token's signing domain (extra.name, extra.version), so nothing was signed");
  }
  const claim: ClaimEvent = {
    type: "claim",
    payer: getAddress(payer),
    chain: t.chain,
    chain_id: t.chain_id,
    asset: getAddress(t.asset),
    domain,
    to: getAddress(t.pay_to),
    value: BigInt(t.amount).toString(),
    valid_after: String(now - BACKDATE_S),
    valid_before: String(now + Math.min(Math.floor(allowed), MAX_WINDOW_S)),
    nonce: `0x${randomBytes(32).toString("hex")}`,
    auth_hash: "",
    url: t.url,
    x402_version: t.x402_version,
    accepted: t.x402_version === 2 ? offer.raw : { scheme: t.scheme, network: t.network },
    resource: t.x402_version === 2 ? offer.doc.resource ?? null : null,
    extensions: t.x402_version === 2 ? offer.doc.extensions ?? null : null,
  };
  claim.auth_hash = hashTypedData(typedData(claim) as never);
  if (!known) {
    // Neither the seller nor a list says what this token signs with: ask the token.
    let separator: unknown;
    let used: unknown;
    try {
      if (!reads) throw new Error("no reads");
      [separator, used] = await Promise.all([reads.domainSeparator(), reads.used(claim.payer as Hex, claim.nonce as Hex)]);
    } catch {
      throw new Error("the kit could not confirm on chain that this token takes EIP-3009 authorizations (it knows that of each chain's USDC only, and needs an RPC for any other), so nothing was signed");
    }
    const want = domainSeparator({ domain: typedData(claim).domain as never });
    if (typeof separator !== "string" || separator.toLowerCase() !== want.toLowerCase() || used !== false) {
      throw new Error("the token contract does not confirm the signing domain the seller names, so nothing was signed");
    }
  }
  if (paymentHeader(claim, `0x${"00".repeat(65)}`).value.length > MAX_HEADER_CHARS) {
    throw new Error("the seller's terms are too long to send back in a request header, so nothing was signed");
  }
  return claim;
}

/** When asking the signer stops making sense, in epoch milliseconds. */
export const signBefore = (c: ClaimEvent): number => (Number(c.valid_before) - SIGN_MARGIN_S) * 1000;

/** What the signer is asked to sign: every value from the claim, none from the seller. */
export function typedData(c: ClaimEvent): UnsignedTypedData {
  return {
    kind: "typed_data",
    chain: c.chain,
    chain_id: c.chain_id,
    signer: c.payer,
    domain: { name: c.domain.name, version: c.domain.version, chainId: c.chain_id, verifyingContract: c.asset },
    types: structuredClone(TYPES),
    primaryType: "TransferWithAuthorization",
    message: { from: c.payer, to: c.to, value: c.value, validAfter: c.valid_after, validBefore: c.valid_before, nonce: c.nonce },
    submit: null,
  } as UnsignedTypedData;
}

/**
 * The payer's own 65-byte signature of the claim, or a throw. Asked of every
 * signer, one that does not say its account is a key included: a contract
 * account's signature recovers to nothing, and is not sent.
 */
export async function payerSignature(c: ClaimEvent, signature: Hex): Promise<Hex> {
  let full: Hex | null = null;
  try {
    const { r, s, yParity } = parseSignature(compactToFull(signature));
    const candidate = serializeSignature({ r, s, yParity });
    if ((await recoverAddress({ hash: c.auth_hash as Hex, signature: candidate })).toLowerCase() === c.payer.toLowerCase()) full = candidate;
  } catch {
    // not a signature of anything
  }
  if (!full) throw new Error(`the signer returned a signature that is not ${c.payer}'s own signature of this payment, so it was not sent to the seller`);
  return full;
}

/** The payment header. The same claim and signature always give the same bytes. */
export function paymentHeader(c: ClaimEvent, signature: string): { name: string; value: string } {
  const payload = {
    signature,
    authorization: { from: c.payer, to: c.to, value: c.value, validAfter: c.valid_after, validBefore: c.valid_before, nonce: c.nonce },
  };
  const doc = c.x402_version === 2
    ? { x402Version: 2, accepted: c.accepted, payload, ...(c.resource === null ? {} : { resource: c.resource }), ...(c.extensions === null ? {} : { extensions: c.extensions }) }
    : { x402Version: 1, scheme: c.accepted.scheme, network: c.accepted.network, payload };
  return { name: c.x402_version === 2 ? "PAYMENT-SIGNATURE" : "X-PAYMENT", value: Buffer.from(canonicalJson(doc), "utf8").toString("base64") };
}

/** Takes the stored authorization out of what a seller sends back, in the forms the kit sent it in. */
function scrubber(c: ClaimEvent, signature: string): (text: string) => string {
  const hex = signature.slice(2);
  const header = paymentHeader(c, signature).value;
  const forms = [hex, hex.slice(0, 64), hex.slice(64, 128), header, header.replace(/=+$/, ""), header.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")];
  const all = new Set(forms.flatMap((f) => [f, f.replaceAll("/", "\\/"), encodeURIComponent(f)]));
  const any = new RegExp([...all].sort((a, b) => b.length - a.length).map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
  return (text) => text.replace(any, "[payment authorization removed]");
}

const LONG_HEX = /[0-9a-f]{24}/i;

/** The seller's settlement header, reduced to what cannot carry text of its choice. null = none, or not readable. */
function sellerClaim(headers: Headers, scrub: (text: string) => string): SellerClaim | null {
  const header = headers.get("payment-response") ?? headers.get("x-payment-response");
  if (!header || header.length > MAX_HEADER_CHARS) return null;
  let doc: Record<string, unknown> | null;
  try {
    doc = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null || typeof doc.success !== "boolean") return null;
  const tx = typeof doc.transaction === "string" && /^0x[0-9a-fA-F]{64}$/.test(doc.transaction) && scrub(doc.transaction) === doc.transaction ? doc.transaction.toLowerCase() : null;
  const code = typeof doc.errorReason === "string" && /^[a-z0-9_]{1,64}$/.test(doc.errorReason) && !LONG_HEX.test(doc.errorReason) ? doc.errorReason : null;
  return { says: doc.success ? "settled" : code === "settlement_pending" ? "pending" : "not_settled", tx_hash: tx, error: doc.success ? null : code };
}

function delivered(status: number, read: boolean): YesNoUnknown {
  if (status === 202) return "unknown"; // accepted, and perhaps still to come
  if (status >= 200 && status < 300) return read ? "yes" : "unknown";
  return "no";
}

export type PaidAnswer = {
  attempt: string;
  /** null = no answer came: whether the seller has the payment is not known. */
  answer: AnswerEvent | null;
  /** The body of a delivery, for the caller only. */
  resource: PaidResource | null;
  /** What happened, in the kit's own words. */
  what: string;
};

/**
 * One paid request to the URL of the claim, and only there: the `nth` on record.
 * `save` keeps "sending" before the last check, and "held" when that check
 * refuses. Nothing is awaited between the check and the request. Never throws
 * once it left.
 */
export async function sendPaid(
  c: ClaimEvent,
  signature: string,
  nth: number,
  ask: { fetch: KitFetch; userAgent: string },
  save: (e: PaymentEvent) => Promise<void>,
  beforeSending: () => Promise<void>,
): Promise<PaidAnswer> {
  const attempt = randomUUID();
  const header = paymentHeader(c, signature);
  const scrub = scrubber(c, signature);
  await save({ type: "sending", attempt, nth });
  try {
    await beforeSending();
  } catch (e) {
    await save({ type: "held", attempt }).catch(() => undefined);
    throw e;
  }
  let head: { status: number; headers: Headers } | null = null;
  let bytes: Uint8Array | null = null;
  let broke: string | null = null;
  try {
    const res = await getBounded(ask.fetch, c.url, {
      ...PAID, userAgent: ask.userAgent, headers: { [header.name]: header.value }, redirect: "manual",
      read: (status) => status >= 200 && status < 300,
      onHeaders: (status, headers) => { head = { status, headers }; },
    });
    bytes = res.bytes;
  } catch (e) {
    // Never the error itself: it can quote the request, and so the payment.
    broke = e instanceof TimedOutError ? `did not finish its answer in ${PAID.timeoutMs / 1000} seconds` : "could not be reached, or its answer broke off";
  }
  const got = head as { status: number; headers: Headers } | null;
  if (!got) return { attempt, answer: null, resource: null, what: `the seller ${broke ?? "gave no answer"}` };
  const answer: AnswerEvent = { type: "answer", attempt, status: got.status, delivered: delivered(got.status, bytes !== null), seller_claim: sellerClaim(got.headers, scrub) };
  const what = broke ? `the seller answered HTTP ${got.status} and ${broke}`
    : redirects(got.status) ? "the seller answered the paid request with a redirect, which was not followed"
    : answer.delivered === "unknown" && got.status !== 202 ? `the seller answered HTTP ${got.status} with more than the ${PAID.maxBytes / 1024 / 1024} MB the kit reads`
    : `the seller answered the paid request with HTTP ${got.status}`;
  return { attempt, answer, resource: answer.delivered === "yes" && bytes ? resourceOf(bytes, got.headers, scrub) : null, what };
}

function resourceOf(bytes: Uint8Array, headers: Headers, scrub: (text: string) => string): PaidResource {
  // As latin1 each byte is one character, so the authorization is found in any body and the rest stays as it was.
  const cleaned = Buffer.from(scrub(Buffer.from(bytes).toString("latin1")), "latin1");
  const type = headers.get("content-type");
  const text = cleaned.toString("utf8");
  const isText = Buffer.from(text, "utf8").equals(cleaned);
  return {
    from: "seller, not checked",
    content_type: type === null ? null : clean(scrub(type), 100),
    encoding: isText ? "utf8" : "base64",
    body: isText ? text : cleaned.toString("base64"),
  };
}
