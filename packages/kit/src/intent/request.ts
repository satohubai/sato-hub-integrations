// INTENT builder. The durable request id a caller may give prepare.
//
// intent_id is minted with a fresh nonce on every prepare, so it cannot tell a
// retry from a second payment. A `request_id` can: the store keeps
// request_id -> { intent_id, terms_digest }, written once and never replaced.
// One request id means one intent for good, whatever became of it.
//
// The terms digested are the CALLER'S (action, policy network, input), not the
// built payload: a build reads quotes and nonces, so the same request builds
// differently a second later. They are compared as given. A different spelling
// of the same terms (a default written out, "1.0" for "1") is a conflict, never
// a match; only object key order and the letter case of a 0x address are ignored.
import { isIntentId } from "../spec/index.js";
import type { PrepareOptions, RequestRecord, RequestStatus } from "../types.js";
import { withReadable } from "../send-errors.js";
import { paramsDigest } from "./hmac.js";

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** How every error ends that cannot rule out an earlier send. */
export const CHECK_FIRST = "This call signed nothing: check the receipts and the chain before using another request_id";

/**
 * Thrown by prepare when a request_id was already used for different terms (or
 * another action), or under another policy network. Nothing was built or
 * signed. `intent_id` is the intent the request_id belongs to, and `state` is
 * where that one stands. `networks` is set only when the policy's network is
 * all that changed: that intent was not sent, and is retired by then, so a new
 * request_id cannot pay twice.
 */
export class IdempotencyConflictError extends Error {
  readonly code = "idempotency_conflict" as const;
  readonly request_id: string;
  readonly intent_id: string;
  readonly state: RequestStatus;
  constructor(request_id: string, intent_id: string, state: RequestStatus, networks?: { was: string; is: string }) {
    super(
      `idempotency_conflict: request_id ${request_id} already belongs to intent ${intent_id}, ` +
        (networks
          ? `which was made under the policy network ${networks.was}; it is ${networks.is} now. This kit did not send that intent and no longer can ` +
            `(state "${state}"). This call signed nothing. Unless you sent that intent some other way, use a new request_id to ask again under ${networks.is}`
          : `which has different terms (state "${state}"). This call signed nothing. If this is a retry of the same payment, do not use a new id: ` +
            "ask again with the terms of the first call. A different payment needs a request_id of its own"),
    );
    withReadable(this, request_id);
    this.name = "IdempotencyConflictError";
    this.state = state;
    this.request_id = request_id;
    this.intent_id = intent_id;
  }
}

/**
 * The request_id in prepare's options, or null when none was asked for. A
 * misspelt option or an undefined id throws: ignoring it would drop the
 * protection the caller asked for without a word.
 */
export function requestIdOf(opts: PrepareOptions | undefined): string | null {
  if (opts === undefined || opts === null) return null;
  if (typeof opts !== "object") throw new Error("prepare options are an object such as { request_id }");
  const keys = Object.keys(opts);
  const extra = keys.filter((k) => k !== "request_id");
  if (extra.length > 0) throw new Error(`prepare knows one option, request_id; got ${extra.map((k) => JSON.stringify(k)).join(", ")}`);
  if (keys.length === 0) return null;
  const id: unknown = opts.request_id;
  if (typeof id !== "string" || !REQUEST_ID_RE.test(id)) {
    throw new Error("request_id is 1 to 128 letters, digits, or . _ : - and starts with a letter or digit (a UUID, for example)");
  }
  return id;
}

/**
 * A copy of plain JSON data with 0x addresses in lower case. undefined passes:
 * canonicalJson then leaves the property out, or writes null in an array.
 * Everything else that JSON cannot carry (a Date, a Map, a bigint, NaN, a
 * function) throws.
 */
function normalized(v: unknown, path: string): unknown {
  if (typeof v === "string") return EVM_ADDRESS_RE.test(v) ? v.toLowerCase() : v;
  if (v === null || v === undefined || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return v;
  if (Array.isArray(v)) return Array.from(v, (x, i) => normalized(x, `${path}[${i}]`));
  if (typeof v === "object") {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalized(x, `${path}.${k}`)]));
    }
  }
  // A Date or a Map would digest as {}, and two different ones as the same terms.
  throw new Error(`a request_id needs terms of plain JSON data; ${path} is not`);
}

/** Digest of what the caller asked for. Object key order and undefined properties do not count (canonicalJson). */
export function termsDigest(terms: { action: string; policy_network: string; input: unknown }): string {
  return paramsDigest(normalized(terms, "terms"));
}

/**
 * The record a store returned for `request_id`, checked. null only when the
 * store has none; anything else that is not this request's record throws, so a
 * damaged one is never taken for "no earlier request".
 */
export function checkedRequest(request_id: string, rec: RequestRecord | null | undefined): RequestRecord | null {
  if (rec === null || rec === undefined) return null;
  if (typeof rec !== "object" || rec.request_id !== request_id || !isIntentId(rec.intent_id) || typeof rec.terms_digest !== "string" || !DIGEST_RE.test(rec.terms_digest)) {
    throw withReadable(
      new Error(`the stored record of request_id ${request_id} is damaged, so an earlier send cannot be ruled out. ${CHECK_FIRST}`),
      request_id,
    );
  }
  return rec;
}
