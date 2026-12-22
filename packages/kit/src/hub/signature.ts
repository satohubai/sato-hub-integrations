// Checks that an answer came from Sato Hub, was not changed on the way, and how old it is.
//
// A PORT, not a new scheme: this is the Sato Agent kit's src/hub-signature.js
// (github.com/satohubai/sato-agent) in TypeScript, with the same checks in the
// same order and the same error codes. What differs, and why:
//   - the key list is read with a size limit and without following a redirect;
//   - an answer too deeply nested to write out counts as a bad signature instead
//     of throwing something else;
//   - messages never repeat a key id from an answer nobody has vouched for;
//   - canonical JSON is this package's own (spec/canonical.ts), which writes the
//     same bytes for anything that came out of JSON.parse.
//
// THE SCHEME (published at https://satohub.ai/.well-known/sato-signing.json):
//   message   = utf8(meta.signature.signed_at) || 0x0A
//               || utf8(canonicalJson(body with meta.signature removed))
//   signature = Ed25519 over message, raw 64 bytes, base64url, detached
//   kid       = first 8 hex characters of sha256(raw 32-byte public key)
//
// A signature that holds says where an answer came from and when it was signed.
// It does not say that a price is a good one.
import { createHash, createPublicKey, verify } from "node:crypto";
import { canonicalJson } from "../spec/index.js";
import type { KitFetch } from "../types.js";
import { getBounded } from "./bounded.js";

export const HUB_JWKS_URL = "https://satohub.ai/.well-known/jwks.json";

/**
 * The Sato Hub signing keys this version accepts, by kid, each with its raw public key (the JWK `x`). The published list is
 * only used to fetch one of these: an answer under any other kid, or a published key with other bytes, is refused. When Sato
 * Hub changes its key, a new release adds the new kid here and keeps the old one while answers signed with it can still arrive.
 */
export const PINNED_HUB_KEYS: Readonly<Record<string, string>> = Object.freeze({
  b04bd38b: "O6p4TLC9-KCD0JOA8Uga4cpX5G56DhgOEE884qIk7Zg",
});

const FETCH_TIMEOUT_MS = 15_000;
const MAX_JWKS_BYTES = 64 * 1024;
/** A signed_at this far ahead of the local clock is clock skew, not a date in the future. */
export const CLOCK_SKEW_MS = 30_000;
// An unknown kid triggers one re-fetch, at most once a minute, so a stream of bad answers cannot hammer the endpoint.
const REFETCH_MIN_INTERVAL_MS = 60_000;
const JWKS_TTL_MS = 60 * 60_000;

export type HubSignatureProblem = "missing_signature" | "unknown_kid" | "bad_signature" | "stale" | "future" | "jwks_unavailable";

export class HubSignatureError extends Error {
  readonly code: HubSignatureProblem;
  constructor(code: HubSignatureProblem, message: string) {
    super(message);
    this.name = "HubSignatureError";
    this.code = code;
  }
}

type Jwk = { kid?: unknown; kty?: unknown; crv?: unknown; x?: unknown };

const b64u = (s: string): Buffer => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

let cache: { keys: Jwk[]; fetchedAt: number } | null = null;

/** Forgets the cached key list. For tests. */
export function resetHubKeyCache(): void {
  cache = null;
}

type Ask = { fetch: KitFetch; now: number; userAgent: string };

async function fetchJwks(ask: Ask): Promise<Jwk[]> {
  let status: number;
  let text: string | null;
  try {
    ({ status, text } = await getBounded(ask.fetch, HUB_JWKS_URL, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: MAX_JWKS_BYTES, userAgent: ask.userAgent, read: [200] }));
  } catch {
    throw new HubSignatureError("jwks_unavailable", "Sato Hub's published keys could not be fetched");
  }
  if (status !== 200) throw new HubSignatureError("jwks_unavailable", `Sato Hub's published keys answered HTTP ${status}`);
  let json: { keys?: unknown } | null = null;
  try {
    json = JSON.parse(text ?? "") as { keys?: unknown } | null;
  } catch {
    /* handled below */
  }
  if (!json || !Array.isArray(json.keys)) throw new HubSignatureError("jwks_unavailable", "Sato Hub's published keys could not be read");
  cache = { keys: json.keys as Jwk[], fetchedAt: ask.now };
  return cache.keys;
}

async function findJwk(kid: string, ask: Ask): Promise<Jwk | undefined> {
  const pick = (keys: Jwk[]) => keys.find((k) => k && k.kid === kid);
  const held = cache;
  let jwk = pick(held && ask.now - held.fetchedAt < JWKS_TTL_MS ? held.keys : await fetchJwks(ask));
  if (!jwk && cache && cache.fetchedAt !== ask.now && ask.now - cache.fetchedAt >= REFETCH_MIN_INTERVAL_MS) {
    jwk = pick(await fetchJwks(ask)); // the key may have changed since the list was cached
  }
  return jwk;
}

export type VerifyHubOptions = {
  fetch: KitFetch;
  /** Epoch milliseconds. */
  now: number;
  maxAgeMs: number;
  userAgent: string;
  /** For tests: other keys than PINNED_HUB_KEYS. */
  pinned?: Readonly<Record<string, string>>;
};

/** Returns the key id and the time of a signature that holds and is recent enough; otherwise throws HubSignatureError. */
export async function verifyHubSignature(body: Record<string, unknown>, opts: VerifyHubOptions): Promise<{ kid: string; signed_at: string }> {
  const { now, maxAgeMs, pinned = PINNED_HUB_KEYS } = opts;
  const meta = body.meta as Record<string, unknown> | null | undefined;
  const sig = meta?.signature as Record<string, unknown> | null | undefined;
  if (!meta || !sig || typeof sig !== "object") throw new HubSignatureError("missing_signature", "the answer carries no signature");
  const { alg, kid, sig: raw, signed_at } = sig;
  if (alg !== "EdDSA" || typeof kid !== "string" || typeof raw !== "string" || typeof signed_at !== "string") {
    throw new HubSignatureError("bad_signature", "the signature block is malformed");
  }

  // Only a key this version holds, before any network call.
  const pinnedX = Object.hasOwn(pinned, kid) ? pinned[kid] : undefined;
  if (typeof pinnedX !== "string") throw new HubSignatureError("unknown_kid", "the answer names a signing key this version of the kit does not hold");

  let jwk: Jwk | undefined;
  try {
    jwk = await findJwk(kid, opts);
  } catch (err) {
    // The published list could not be fetched. The pinned key is what the check rests on, so it is used directly.
    if (!(err instanceof HubSignatureError) || err.code !== "jwks_unavailable") throw err;
    jwk = { kty: "OKP", crv: "Ed25519", kid, x: pinnedX };
  }
  if (!jwk || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || jwk.x !== pinnedX) {
    throw new HubSignatureError("unknown_kid", `Sato Hub's published keys do not match the key this version of the kit holds as ${kid}`);
  }
  // A kid is a label. It must also be the hash of the key it names.
  if (createHash("sha256").update(b64u(pinnedX)).digest("hex").slice(0, 8) !== kid) {
    throw new HubSignatureError("unknown_kid", `key ${kid} does not match its own public key`);
  }

  let good = false;
  try {
    const { signature: _removed, ...metaRest } = meta;
    const message = Buffer.concat([Buffer.from(signed_at, "utf8"), Buffer.from([0x0a]), Buffer.from(canonicalJson({ ...body, meta: metaRest }), "utf8")]);
    const bytes = b64u(raw);
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pinnedX }, format: "jwk" });
    good = bytes.length === 64 && verify(null, message, key, bytes); // Ed25519 takes no digest name
  } catch {
    good = false;
  }
  if (!good) throw new HubSignatureError("bad_signature", "the signature does not match the answer");

  // The signature itself never expires, so its age is judged here, and only once it holds.
  const at = Date.parse(signed_at);
  if (!Number.isFinite(at)) throw new HubSignatureError("bad_signature", "signed_at is not a date");
  if (at - now > CLOCK_SKEW_MS) throw new HubSignatureError("future", "the answer is dated ahead of this computer's clock");
  if (now - at > maxAgeMs) throw new HubSignatureError("stale", "the answer was signed too long ago");
  return { kid, signed_at };
}
