/**
 * What each field of a policy has to hold, in one place. A policy that did not
 * come through parsePolicyFile can miss a field or hold something else in it,
 * and that is never read as "no limit".
 *
 * The pre-flight judges only the fields an action touches, and refuses. The
 * compilers and `status` need all the fields they use at once, and throw.
 *
 * No text value of the policy is repeated: a text can be anything, an RPC URL
 * included. The one text named is a key of max_per_trade: by the pre-flight as
 * it stands, by the rest only when it has the right form.
 */
import { BASE_UNITS_RE, CHAIN_QUALIFIED_RE, POLICY_NETWORKS } from "../spec/index.js";
import type { PolicyNetwork, Refusal, SatoPolicy } from "../spec/index.js";

/** What a field needs, worded to finish the sentence "the field must be ...". */
export const NEEDS = {
  cap: "null or a number of 0 or more",
  list: "a list",
  tokenCaps: 'an object with "<chain>:<token>" keys',
  baseUnits: "base units as a decimal text",
  seconds: "a number of seconds",
} as const;

export function isUsd(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** What stands in a policy field, in words. The value itself only when it is a number: a text can be anything. */
export function whatIs(v: unknown): string {
  if (v === undefined) return "missing";
  if (v === null || typeof v === "number") return String(v);
  if (Array.isArray(v)) return "a list";
  return typeof v === "object" ? "an object" : typeof v === "string" ? "a text" : `a ${typeof v}`;
}

/** The refusal for a policy field that is missing or malformed. */
export function malformed(field: string, needs: string, observed: string): Refusal {
  return {
    rule: "unknown_verdict", limit: `${field} must be ${needs}`, observed: observed || "unknown",
    message: `The policy's ${field} is ${observed}. It must be ${needs}. The policy's unknown_verdict setting does not change that.`,
  };
}

/** The network when it is one a policy can name, else null. */
export function knownNetwork(v: unknown): PolicyNetwork | null {
  return (POLICY_NETWORKS as readonly unknown[]).includes(v) ? (v as PolicyNetwork) : null;
}

/** The network in words. A text that names none is not repeated. */
export function networkName(v: unknown): string {
  return knownNetwork(v) ?? (v === undefined ? "missing" : `not one of ${POLICY_NETWORKS.join(", ")} (${whatIs(v)})`);
}

/**
 * The keys of max_per_trade, or what is wrong with it as a whole. Only a plain
 * object that lists every key it has will do. Caps can also stand in a
 * prototype, a Map or a key that is not enumerable, where a walk over the keys
 * does not find them, and a cap nobody finds does not apply. An object of
 * another realm (`node:vm`) is refused with them.
 */
export function tokenCapKeys(caps: unknown): { keys: readonly string[] } | { observed: string; key?: string } {
  if (typeof caps !== "object" || caps === null || Array.isArray(caps)) return { observed: whatIs(caps) };
  const proto: unknown = Object.getPrototypeOf(caps);
  if (proto !== null && proto !== Object.prototype) return { observed: "not a plain object" };
  const keys: string[] = [];
  for (const key of Reflect.ownKeys(caps)) {
    if (typeof key === "symbol") return { observed: "an object with a symbol as a key" };
    if (!Object.prototype.propertyIsEnumerable.call(caps, key)) return { observed: "an object with a hidden key" };
    keys.push(key);
  }
  // A key in another form never matches a trade, so its cap would never apply. Keys are compared without case.
  const key = keys.find((k) => !CHAIN_QUALIFIED_RE.test(k.toLowerCase()));
  return key === undefined ? { keys } : { observed: "an object with a key in another form", key };
}

/** Adds a fault for the field being read, or for a part of it named by `part`. */
export type Fault = (wants: string, observed: string, part?: string) => void;

/**
 * An allow_* list as a copy with each entry read once, or null when it is no
 * plain list. Every fault is given to `fault`, one for each entry that is no
 * text. An empty list means "any", so a list that holds something beside its
 * entries, or inherits it, is not read as an empty one.
 */
export function readList(v: unknown, field: string, fault: Fault): string[] | null {
  const no = (observed: string) => { fault(NEEDS.list, observed); return null; };
  if (!Array.isArray(v)) return no(whatIs(v));
  if (Object.getPrototypeOf(v) !== Array.prototype) return no("not a plain list");
  let own = 1; // its length
  const entries = Array.from({ length: v.length }, (_, i): unknown => {
    if (!Object.hasOwn(v, i)) return undefined; // a gap becomes an entry too
    own++;
    return v[i];
  });
  if (Reflect.ownKeys(v).length !== own) return no("a list with something beside its entries");
  entries.forEach((e, i) => { if (typeof e !== "string") fault("a text", whatIs(e), `entry ${i + 1} of ${field}`); });
  return entries as string[];
}

// ── all fields at once, for the compilers and status ─────────────────────────

/** Every field that sets a limit. */
export type PolicyField = Exclude<keyof SatoPolicy, "schema" | "version" | "scan">;
export type PolicyFieldFault = { field: string; wants: string; observed: string };

/** Thrown when a policy has fields that are missing or malformed. `faults` lists them all. */
export class PolicyFieldError extends Error {
  readonly faults: readonly PolicyFieldFault[];
  constructor(what: string, faults: readonly PolicyFieldFault[]) {
    super(`${what}: ${faults.map((f) => `${f.field} is ${f.observed} (needs ${f.wants})`).join("; ")}. parsePolicyFile fills in every field`);
    this.name = "PolicyFieldError";
    this.faults = faults;
  }
}

type Reader = (v: unknown, field: string, fault: Fault) => unknown;

const oneOf = (allowed: readonly string[]): Reader => (v, _field, fault) => {
  if (!(allowed as readonly unknown[]).includes(v)) fault(`one of ${allowed.join(", ")}`, typeof v === "string" ? "another text" : whatIs(v));
  return v;
};
const cap: Reader = (v, _field, fault) => {
  if (v !== null && !isUsd(v)) fault(NEEDS.cap, whatIs(v));
  return v;
};
const yesNo: Reader = (v, _field, fault) => {
  if (typeof v !== "boolean") fault("true or false", whatIs(v));
  return v;
};
const tokenCaps: Reader = (v, field, fault) => {
  const found = tokenCapKeys(v);
  if (!("keys" in found)) return fault(NEEDS.tokenCaps, found.observed);
  return Object.fromEntries(found.keys.map((key) => {
    const written = (v as Record<string, unknown>)[key]; // once: it can be a getter
    // A whole number is read as the pre-flight reads it.
    const most = typeof written === "string" || typeof written === "number" ? String(written) : "";
    if (!BASE_UNITS_RE.test(most)) fault(NEEDS.baseUnits, whatIs(written), `${field} for ${key}`);
    return [key, most];
  }));
};

const READERS: Record<PolicyField, Reader> = {
  network: oneOf(POLICY_NETWORKS),
  allow_chains: readList,
  allow_tokens: readList,
  allow_contracts: readList,
  allow_recipients: readList,
  allow_venues: readList,
  max_usd_per_trade: cap,
  max_usd_per_day: cap,
  max_slippage_bps: cap,
  max_per_trade: tokenCaps,
  intent_ttl_s: (v, _field, fault) => {
    if (typeof v !== "number" || !Number.isFinite(v)) fault(NEEDS.seconds, whatIs(v));
    return v;
  },
  unknown_verdict: oneOf(["refuse", "allow"]),
  require_simulation: yesNo,
  human_approval: yesNo,
};
export const POLICY_FIELDS = Object.keys(READERS) as readonly PolicyField[];

/**
 * The named fields of a policy, each read once, or a PolicyFieldError that
 * lists every one that is missing or malformed. `what` starts its message. Use
 * the answer and not the policy after this: a field can be a getter, and read
 * differently the next time.
 */
export function readPolicyFields<F extends PolicyField>(policy: SatoPolicy, fields: readonly F[], what: string): Pick<SatoPolicy, F> {
  const faults: PolicyFieldFault[] = [];
  const given = (policy ?? {}) as SatoPolicy;
  const read = Object.fromEntries(fields.map((field) =>
    [field, READERS[field](given[field], field, (wants, observed, part = field) => { faults.push({ field: part, wants, observed }); })]));
  if (faults.length > 0) throw new PolicyFieldError(what, faults);
  return read as Pick<SatoPolicy, F>;
}
