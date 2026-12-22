// Vendored verbatim into @satohub/kit (packages/kit/src/spec). Edit here, then re-vendor.
/**
 * `sato.policy/v1` — the policy.json a generated repo carries and the kit's
 * pre-flight reads. FILE FORMAT, DEFAULTS, RULE IDS AND THE REFUSAL SHAPE ONLY.
 * The evaluator is the kit's (packages/kit); this file decides nothing about a
 * live intent.
 *
 * WHAT THIS FILE IS HONEST ABOUT: the kit's pre-flight runs in the agent's own
 * process. It EXPLAINS refusals; it does not enforce them. Enforcement lives in
 * the signer (CDP, Privy, Turnkey, OWS, a Safe allowance module), which the
 * kit compiles this same file into where the signer supports it. Nothing here
 * may be described as a guarantee.
 *
 * SEMANTICS, carried over from Sato Swap's swapPolicySchema (lib/swap/policy.ts):
 *   - STRICT ON UNKNOWN, PERMISSIVE ON EMPTY. An empty allowlist means "any,
 *     subject to the other rules" — an operator who listed no venues has not
 *     thereby refused every venue. `unknown_verdict` defaults to "refuse": a
 *     reading we cannot make (no price, no record) does not pass by default.
 *   - EVERY REFUSAL NAMES ITS RULE AND THE TWO VALUES IT COMPARED. `limit` and
 *     `observed` are strings and are never absent; an unreadable value is the
 *     string "unknown".
 *   - VENUE NEUTRALITY. `allow_venues` empty = any venue or aggregator. Nothing
 *     in the format ranks, penalises or prefers a venue (scope §0.3).
 *   - `require_simulation` is a CONSTANT `true`, not a setting: tx_simulate
 *     runs before any signature (scope §0.1). A file that sets it false is
 *     malformed.
 *   - `human_approval` defaults to FALSE in the file format, which is right for
 *     a plain-ts developer template on a fork. Scope §0.1: consumer-facing
 *     agents default to human approval — a template for a consumer-facing
 *     agent MUST write `"human_approval": true` into its policy_defaults.
 *   - Amounts in `max_per_trade` are BASE UNITS as decimal strings. A USD cap
 *     only bites when a price is known; with no price the reading is unknown
 *     and `unknown_verdict` decides — never a silent zero.
 *   - A LIMIT THAT COULD NEVER APPLY IS REFUSED, not kept. The chain in
 *     allow_chains, in an "<chain>:<token or address>" entry and in a
 *     max_per_trade key must be one of ODA_CHAINS. A mistyped chain in a cap
 *     matches no trade, so the owner would believe in a limit that is not
 *     there. In an allowlist it only refuses too much, but it is the same
 *     typing error and is found here instead of at the first refused trade. A
 *     reader older than a chain name refuses the file and names the chain.
 *   - Entries are compared WITHOUT CASE, Solana addresses included. Two
 *     max_per_trade keys that differ only in case are therefore refused: a
 *     trade would match both, and only one amount can be the limit.
 *
 * Pure and dependency-free.
 */
import { ODA_CHAINS } from "./types.js";

export const POLICY_SCHEMA_ID = "sato.policy/v1" as const;

export const POLICY_NETWORKS = ["fork", "testnet", "mainnet"] as const;
export type PolicyNetwork = (typeof POLICY_NETWORKS)[number];

/** Stable rule ids. A refusal carries exactly one. Additive only; never renamed. */
export const POLICY_RULES = [
  { id: "chain_allowlist", meaning: "The intent's chain is not in allow_chains." },
  { id: "token_allowlist", meaning: "A token the intent touches is not in allow_tokens." },
  { id: "contract_allowlist", meaning: "The contract the transaction calls is not in allow_contracts." },
  { id: "recipient_allowlist", meaning: "The recipient of funds is not in allow_recipients." },
  { id: "venue_allowlist", meaning: "The quote's venue is not in allow_venues." },
  { id: "max_usd_per_trade", meaning: "The trade's USD notional is over max_usd_per_trade." },
  { id: "max_usd_per_day", meaning: "The day's USD total including this trade is over max_usd_per_day." },
  { id: "max_per_trade", meaning: "The trade's base-unit amount of a token is over its max_per_trade entry." },
  { id: "max_slippage_bps", meaning: "The requested slippage tolerance is over max_slippage_bps." },
  { id: "intent_ttl", meaning: "The intent expired before execute, or asked for a TTL over intent_ttl_s." },
  { id: "unknown_price", meaning: "A USD cap is set and no price was available to read the notional." },
  { id: "unknown_verdict", meaning: "A reading the policy needs could not be made and unknown_verdict is refuse." },
  { id: "simulation_required", meaning: "No simulation result is attached to the intent." },
  { id: "simulation_failed", meaning: "The simulation of the unsigned transaction reverted or errored." },
  { id: "network_mainnet_not_enabled", meaning: "The intent targets mainnet and the policy's network is not mainnet." },
] as const;

export type PolicyRuleId = (typeof POLICY_RULES)[number]["id"];
export const POLICY_RULE_IDS: readonly PolicyRuleId[] = POLICY_RULES.map((r) => r.id);

export function isPolicyRuleId(v: unknown): v is PolicyRuleId {
  return typeof v === "string" && (POLICY_RULE_IDS as readonly string[]).includes(v);
}

/**
 * One refusal. `limit` and `observed` are always strings; "unknown" when the
 * value could not be read. `message` is one plain sentence naming both.
 */
export type Refusal = {
  rule: PolicyRuleId;
  limit: string;
  observed: string;
  message: string;
};

export type SatoPolicy = {
  schema: typeof POLICY_SCHEMA_ID;
  version: 1;
  network: PolicyNetwork;
  /** Chain names (the ODA chain enum). Empty = any. */
  allow_chains: string[];
  /** "<chain>:<address or SYMBOL>". Empty = any. */
  allow_tokens: string[];
  /** "<chain>:<address>". Empty = any. */
  allow_contracts: string[];
  /** "<chain>:<address>". Empty = any. */
  allow_recipients: string[];
  /** Venue or aggregator names. EMPTY = ANY VENUE (venue neutrality). */
  allow_venues: string[];
  max_usd_per_trade: number | null;
  max_usd_per_day: number | null;
  /** { "<chain>:<token>": "<base units, decimal string>" } */
  max_per_trade: Record<string, string>;
  max_slippage_bps: number | null;
  intent_ttl_s: number;
  unknown_verdict: "refuse" | "allow";
  require_simulation: true;
  human_approval: boolean;
  /**
   * The Sato Scan recipient-guard settings (policy.v1.json `scan`). Present
   * ONLY when the file carried a `scan` object, with every missing field
   * filled from SCAN_POLICY_DEFAULTS; absent otherwise, so a policy without
   * one parses to exactly what it always did. NOT part of policyDigest (that
   * covers the fields above); a file's own sha256 covers it.
   */
  scan?: ScanPolicy;
};

/** Enums of the `scan` block. Additive to sato.policy/v1; closed keys. */
export const SCAN_LOOKALIKE_MODES = ["refuse", "caution", "off"] as const;
export const SCAN_TOKEN_MODES = ["refuse_not_canonical", "off"] as const;
export const SCAN_PAYTO_MODES = ["caution", "refuse", "off"] as const;
export const SCAN_TREASURY_MODES = ["allowlist_only", "off"] as const;

export type ScanPolicy = {
  lookalike: (typeof SCAN_LOOKALIKE_MODES)[number];
  token: (typeof SCAN_TOKEN_MODES)[number];
  /** Recorded in the file; enforced only by hosts that implement it. The offline guard in satohub-core and the kit do not enforce it today. */
  payto_changed: (typeof SCAN_PAYTO_MODES)[number];
  treasury_recipients: (typeof SCAN_TREASURY_MODES)[number];
  /** Recorded in the file; the caller decides whether to make the hosted call. */
  hosted_check: boolean;
};

export const SCAN_POLICY_DEFAULTS: Readonly<ScanPolicy> = {
  lookalike: "refuse",
  token: "refuse_not_canonical",
  payto_changed: "caution",
  treasury_recipients: "allowlist_only",
  hosted_check: false,
};

export const SCAN_POLICY_KEYS = ["lookalike", "token", "payto_changed", "treasury_recipients", "hosted_check"] as const;

export const INTENT_TTL_DEFAULT_S = 300;
export const INTENT_TTL_MAX_S = 3600;
export const MAX_SLIPPAGE_BPS_CEILING = 5000;

export const POLICY_DEFAULTS: Omit<SatoPolicy, "schema" | "version"> = {
  network: "fork",
  allow_chains: [],
  allow_tokens: [],
  allow_contracts: [],
  allow_recipients: [],
  allow_venues: [],
  max_usd_per_trade: null,
  max_usd_per_day: null,
  max_per_trade: {},
  max_slippage_bps: null,
  intent_ttl_s: INTENT_TTL_DEFAULT_S,
  unknown_verdict: "refuse",
  require_simulation: true,
  human_approval: false,
};

/** "<chain>:<address or symbol>" — chain as a lowercase name, the rest alphanumeric. */
export const CHAIN_QUALIFIED_RE = /^[a-z][a-z0-9-]{0,39}:[A-Za-z0-9]{1,64}$/;
/** Base units: decimal digits only, no sign, no point, at most uint256's 78 digits. */
export const BASE_UNITS_RE = /^[0-9]{1,78}$/;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,59}$/;

export const POLICY_KEYS = [
  "schema",
  "version",
  "network",
  "allow_chains",
  "allow_tokens",
  "allow_contracts",
  "allow_recipients",
  "allow_venues",
  "max_usd_per_trade",
  "max_usd_per_day",
  "max_per_trade",
  "max_slippage_bps",
  "intent_ttl_s",
  "unknown_verdict",
  "require_simulation",
  "human_approval",
  "scan",
] as const;

export type PolicyParse = { ok: true; policy: SatoPolicy } | { ok: false; error: string };

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A property name an error may repeat: short and plain. A URL is not. */
const PLAIN_RE = /^[\w.:-]{1,24}$/;
const named = (k: string, what: string) => `${what}${PLAIN_RE.test(k) ? ` ${JSON.stringify(k)}` : " (its name is long or has other characters, so it is not repeated)"}`;
/** An EVM address, or the length and alphabet of a Solana one. */
const ADDRESS_RE = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;

/** A chain name or "<chain>:<token>" as an error repeats it. A long part is cut, unless it is a token's address. */
function shown(entry: string): string {
  return JSON.stringify(entry.split(":").map((s, i) => (s.length <= 20 || (i === 1 && ADDRESS_RE.test(s)) ? s : `${s.slice(0, 8)}...`)).join(":"));
}

/** What is wrong with the chain of an entry that already has the right form, or null when it is a known one. */
function chainFault(entry: string): string | null {
  const chain = entry.split(":", 1)[0]!;
  if ((ODA_CHAINS as readonly string[]).includes(chain)) return null;
  return `unknown chain ${shown(chain)}${chain === entry ? "" : ` in ${shown(entry)}`}`;
}
const KNOWN_CHAINS = `this version knows ${ODA_CHAINS.join(", ")}`;

function list(v: unknown, field: string, re: RegExp, startsWithChain: boolean): string[] | string {
  const max = 200;
  if (v === undefined) return [];
  if (!Array.isArray(v)) return `${field} must be an array`;
  if (v.length > max) return `${field} has more than ${max} entries`;
  const entries: string[] = [];
  for (const [i, x] of v.entries()) {
    if (typeof x !== "string" || !re.test(x)) return `${field}[${i}] is not in the expected form`;
    const fault = startsWithChain ? chainFault(x) : null;
    if (fault) return `${field}[${i}]: ${fault}; ${KNOWN_CHAINS}`;
    entries.push(x);
  }
  return [...new Set(entries)];
}

/**
 * max_per_trade as a copy, or what is wrong with it. Caps can also stand in a
 * prototype, a Map, a hidden key or under a symbol, where a walk over the keys
 * does not find them, so only a plain object that lists every key it has will
 * do. JSON always gives one. An object of another realm (`node:vm`) is refused
 * with them.
 */
function tokenCaps(v: unknown): Record<string, string> | string {
  if (v === undefined) return {};
  if (!isObj(v)) return "max_per_trade must be an object of token → base units";
  const hides = (what: string) => `max_per_trade is ${what}, so it can hold caps that would not apply; it must be a plain object that lists every cap`;
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== null && proto !== Object.prototype) return hides("not a plain object");
  const caps: Record<string, string> = {};
  const written = new Map<string, string>(); // each key without case -> as it is written
  const keys = Reflect.ownKeys(v);
  for (const k of keys) {
    if (typeof k === "symbol") return hides("an object with a symbol as a key");
    if (!Object.prototype.propertyIsEnumerable.call(v, k)) return hides("an object with a hidden key");
  }
  for (const [i, k] of (keys as string[]).entries()) {
    if (!CHAIN_QUALIFIED_RE.test(k)) return `max_per_trade key ${PLAIN_RE.test(k) ? JSON.stringify(k) : `number ${i + 1}`} must be "<chain>:<token>"`;
    const fault = chainFault(k);
    if (fault) return `max_per_trade: ${fault}, so the cap would not apply; ${KNOWN_CHAINS}`;
    const twin = written.get(k.toLowerCase());
    if (twin !== undefined) return `max_per_trade has two caps for one token: ${shown(twin)} and ${shown(k)} differ only in upper and lower case, which the check does not tell apart; keep one`;
    written.set(k.toLowerCase(), k);
    const amount = v[k];
    if (typeof amount !== "string" || !BASE_UNITS_RE.test(amount)) return `max_per_trade[${shown(k)}] must be base units as a decimal string`;
    caps[k] = amount;
  }
  return caps;
}

function usd(v: unknown, field: string): number | null | string {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return `${field} must be a positive number or null`;
  return v;
}

function parseScan(v: unknown): ScanPolicy | string {
  if (!isObj(v)) return "scan must be an object";
  for (const k of Object.keys(v)) {
    if (!(SCAN_POLICY_KEYS as readonly string[]).includes(k)) return named(k, "unknown scan property");
  }
  const out: ScanPolicy = { ...SCAN_POLICY_DEFAULTS };
  const modes: [Exclude<keyof ScanPolicy, "hosted_check">, readonly string[]][] = [
    ["lookalike", SCAN_LOOKALIKE_MODES],
    ["token", SCAN_TOKEN_MODES],
    ["payto_changed", SCAN_PAYTO_MODES],
    ["treasury_recipients", SCAN_TREASURY_MODES],
  ];
  for (const [field, allowed] of modes) {
    const x = v[field];
    if (x === undefined) continue;
    if (typeof x !== "string" || !allowed.includes(x)) return `scan.${field} must be one of ${allowed.join(", ")}`;
    (out as Record<string, unknown>)[field] = x;
  }
  if (v.hosted_check !== undefined) {
    if (typeof v.hosted_check !== "boolean") return "scan.hosted_check must be a boolean";
    out.hosted_check = v.hosted_check;
  }
  return out;
}

/** Parse a policy.json value. Fills every default; refuses unknown keys. */
export function parsePolicyFile(input: unknown): PolicyParse {
  if (!isObj(input)) return { ok: false, error: "policy must be a JSON object" };
  for (const k of Object.keys(input)) {
    if (!(POLICY_KEYS as readonly string[]).includes(k)) return { ok: false, error: named(k, "unknown property") };
  }
  if (input.schema !== POLICY_SCHEMA_ID) return { ok: false, error: `schema must be ${JSON.stringify(POLICY_SCHEMA_ID)}` };
  if (input.version !== undefined && input.version !== 1) return { ok: false, error: "version must be 1" };

  const network = input.network === undefined ? POLICY_DEFAULTS.network : input.network;
  if (!(POLICY_NETWORKS as readonly unknown[]).includes(network)) return { ok: false, error: `network must be one of ${POLICY_NETWORKS.join(", ")}` };

  const chains = list(input.allow_chains, "allow_chains", NAME_RE, true);
  if (typeof chains === "string") return { ok: false, error: chains };
  const tokens = list(input.allow_tokens, "allow_tokens", CHAIN_QUALIFIED_RE, true);
  if (typeof tokens === "string") return { ok: false, error: tokens };
  const contracts = list(input.allow_contracts, "allow_contracts", CHAIN_QUALIFIED_RE, true);
  if (typeof contracts === "string") return { ok: false, error: contracts };
  const recipients = list(input.allow_recipients, "allow_recipients", CHAIN_QUALIFIED_RE, true);
  if (typeof recipients === "string") return { ok: false, error: recipients };
  const venues = list(input.allow_venues, "allow_venues", NAME_RE, false);
  if (typeof venues === "string") return { ok: false, error: venues };

  const perTrade = usd(input.max_usd_per_trade, "max_usd_per_trade");
  if (typeof perTrade === "string") return { ok: false, error: perTrade };
  const perDay = usd(input.max_usd_per_day, "max_usd_per_day");
  if (typeof perDay === "string") return { ok: false, error: perDay };

  const maxPer = tokenCaps(input.max_per_trade);
  if (typeof maxPer === "string") return { ok: false, error: maxPer };

  let slip: number | null = null;
  if (input.max_slippage_bps !== undefined && input.max_slippage_bps !== null) {
    const s = input.max_slippage_bps;
    if (typeof s !== "number" || !Number.isInteger(s) || s < 0 || s > MAX_SLIPPAGE_BPS_CEILING) {
      return { ok: false, error: `max_slippage_bps must be an integer in 0..${MAX_SLIPPAGE_BPS_CEILING} or null` };
    }
    slip = s;
  }

  let ttl = INTENT_TTL_DEFAULT_S;
  if (input.intent_ttl_s !== undefined) {
    const t = input.intent_ttl_s;
    if (typeof t !== "number" || !Number.isInteger(t) || t < 1 || t > INTENT_TTL_MAX_S) {
      return { ok: false, error: `intent_ttl_s must be an integer in 1..${INTENT_TTL_MAX_S}` };
    }
    ttl = t;
  }

  const uv = input.unknown_verdict === undefined ? "refuse" : input.unknown_verdict;
  if (uv !== "refuse" && uv !== "allow") return { ok: false, error: "unknown_verdict must be 'refuse' or 'allow'" };

  if (input.require_simulation !== undefined && input.require_simulation !== true) {
    return { ok: false, error: "require_simulation is a constant true — simulation runs before every signature" };
  }
  if (input.human_approval !== undefined && typeof input.human_approval !== "boolean") {
    return { ok: false, error: "human_approval must be a boolean" };
  }

  let scan: ScanPolicy | undefined;
  if (input.scan !== undefined) {
    const sc = parseScan(input.scan);
    if (typeof sc === "string") return { ok: false, error: sc };
    scan = sc;
  }

  return {
    ok: true,
    policy: {
      schema: POLICY_SCHEMA_ID,
      version: 1,
      network: network as PolicyNetwork,
      allow_chains: chains,
      allow_tokens: tokens,
      allow_contracts: contracts,
      allow_recipients: recipients,
      allow_venues: venues,
      max_usd_per_trade: perTrade,
      max_usd_per_day: perDay,
      max_per_trade: maxPer,
      max_slippage_bps: slip,
      intent_ttl_s: ttl,
      unknown_verdict: uv,
      require_simulation: true,
      human_approval: input.human_approval === true,
      ...(scan ? { scan } : {}),
    },
  };
}

/** An allowlist check with the format's one semantic: empty = any. Case-insensitive. */
export function allowlistPermits(list: readonly string[], value: string): boolean {
  if (list.length === 0) return true;
  const v = value.toLowerCase();
  return list.some((x) => x.toLowerCase() === v);
}
