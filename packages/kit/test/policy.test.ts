import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { evaluatePreflight } from "../src/policy/index.js";
import { ODA_CHAINS, POLICY_DEFAULTS,POLICY_RULE_IDS, parsePolicyFile, type SatoPolicy } from "../src/spec/index.js";
import type { PreflightFacts } from "../src/types.js";
import { HIDDEN_CAPS, HIDDEN_LISTS } from "./policy-fixtures.js";

const RUNS = { numRuns: 300, seed: 42 };
const SIM = { ok: true, method: "eth_call", block: "1", gas_estimate: "21000", error: null, as_of: "2026-09-26T00:00:00Z" };
const policy = (p: Partial<SatoPolicy> = {}): SatoPolicy => ({ schema: "sato.policy/v1", version: 1, ...POLICY_DEFAULTS, ...p });
const facts = (f: Partial<PreflightFacts> = {}): PreflightFacts => ({
  action: "swap.prepare", chain: "base-sepolia", network: "testnet", usd_value: 10, usd_spent_today: 0, simulation: SIM, ttl_s: 60, ...f,
});
const rules = (r: { refusals: { rule: string }[] }) => r.refusals.map((x) => x.rule);

test("default policy passes a simulated testnet intent", () => {
  assert.deepEqual(evaluatePreflight(policy(), facts()), { ok: true, refusals: [] });
});

test("mainnet refused unless policy network is mainnet", () => {
  assert.deepEqual(rules(evaluatePreflight(policy(), facts({ network: "mainnet", chain: "base" }))), ["network_mainnet_not_enabled"]);
  assert.equal(evaluatePreflight(policy({ network: "mainnet" }), facts({ network: "mainnet", chain: "base" })).ok, true);
});

test("allowlists: empty = any, case-insensitive, chain-qualified", () => {
  const p = policy({ allow_chains: ["base"], allow_tokens: ["base-sepolia:USDC"], allow_contracts: ["base-sepolia:0xAbC"],
    allow_recipients: ["base-sepolia:0xdef"], allow_venues: ["uniswap"] });
  const r = evaluatePreflight(p, facts({ token: "usdc", contract: "0xabc", recipient: "0xDEF", venue: "Uniswap" }));
  assert.deepEqual(rules(r), ["chain_allowlist"]);
  const r2 = evaluatePreflight(p, facts({ chain: "base", token: "WETH", contract: "0x1", recipient: "0x2", venue: "sato" }));
  assert.deepEqual(rules(r2), ["contract_allowlist", "recipient_allowlist", "token_allowlist", "venue_allowlist"]);
});

test("USD caps, unknown price and unknown spend", () => {
  assert.deepEqual(rules(evaluatePreflight(policy({ max_usd_per_trade: 5 }), facts())), ["max_usd_per_trade"]);
  assert.deepEqual(rules(evaluatePreflight(policy({ max_usd_per_trade: 5, max_usd_per_day: 5 }), facts({ usd_value: null }))), ["unknown_price"]);
  assert.deepEqual(rules(evaluatePreflight(policy({ max_usd_per_day: 50 }), facts({ usd_value: null }))), ["unknown_price"]);
  assert.deepEqual(rules(evaluatePreflight(policy({ max_usd_per_day: 50 }), facts({ usd_spent_today: null }))), ["unknown_verdict"]);
  assert.deepEqual(rules(evaluatePreflight(policy({ max_usd_per_day: 50 }), facts({ usd_spent_today: 45 }))), ["max_usd_per_day"]);
  assert.equal(evaluatePreflight(policy({ max_usd_per_trade: 5, unknown_verdict: "allow" }), facts({ usd_value: null })).ok, true);
  const u = evaluatePreflight(policy({ max_usd_per_trade: 5 }), facts({ usd_value: null })).refusals[0];
  assert.equal(u!.observed, "unknown");
});

test("max_per_trade compares base units as BigInt", () => {
  const p = policy({ max_per_trade: { "base-sepolia:USDC": "100000000000000000000000" } });
  assert.equal(evaluatePreflight(p, facts({ token: "USDC", token_amount_base_units: "100000000000000000000000" })).ok, true);
  const r = evaluatePreflight(p, facts({ token: "usdc", token_amount_base_units: "100000000000000000000001" }));
  assert.deepEqual(rules(r), ["max_per_trade"]);
  assert.deepEqual(rules(evaluatePreflight(p, facts({ token: "USDC" }))), ["unknown_verdict"]);
});

test("slippage, ttl, simulation", () => {
  assert.deepEqual(rules(evaluatePreflight(policy({ max_slippage_bps: 50 }), facts({ slippage_bps: 51 }))), ["max_slippage_bps"]);
  assert.deepEqual(rules(evaluatePreflight(policy({ intent_ttl_s: 30 }), facts())), ["intent_ttl"]);
  assert.deepEqual(rules(evaluatePreflight(policy(), facts({ simulation: null }))), ["simulation_required"]);
  const f = evaluatePreflight(policy(), facts({ simulation: { ...SIM, ok: false, error: "execution reverted" } }));
  assert.deepEqual(rules(f), ["simulation_failed"]);
  assert.equal(f.refusals[0]!.observed, "execution reverted");
});

/** The parts of a policy as a host can write them without the types or parsePolicyFile. */
const loose = (p: Record<string, unknown>): SatoPolicy => ({ ...policy(), ...p }) as unknown as SatoPolicy;
const without = (field: keyof SatoPolicy): SatoPolicy => { const { [field]: _gone, ...rest } = policy(); return rest as SatoPolicy; };
/** An action that gives a fact to every rule, so every field of the policy is read. */
const full = facts({ usd_value: 60, token: "USDC", token_amount_base_units: "60000000", contract: "0xaaa", recipient: "0xbbb", venue: "uniswap", slippage_bps: 900 });

const CAP = "must be null or a number of 0 or more";
const LIST = "must be a list";
const TOKEN_CAPS = 'must be an object with "<chain>:<token>" keys';
const MALFORMED: Array<[keyof SatoPolicy, string, Array<[unknown, string]>]> = [
  ...(["max_usd_per_trade", "max_usd_per_day", "max_slippage_bps"] as const).map((f): (typeof MALFORMED)[number] =>
    [f, CAP, [[undefined, "missing"], [NaN, "NaN"], [Infinity, "Infinity"], [-1, "-1"], ["1000", "a text"], ["none", "a text"], [true, "a boolean"], [{}, "an object"], [[], "a list"]]]),
  ...(["allow_chains", "allow_tokens", "allow_contracts", "allow_recipients", "allow_venues"] as const).map((f): (typeof MALFORMED)[number] =>
    [f, LIST, [[undefined, "missing"], [null, "null"], ["", "a text"], [new Set(["base"]), "an object"], [{ length: 0 }, "an object"], [0, "0"]]]),
  ["max_per_trade", TOKEN_CAPS, [[undefined, "missing"], [null, "null"], [["1"], "a list"], [[], "a list"], [5, "5"], ["1", "a text"], [true, "a boolean"]]],
  ["intent_ttl_s", "must be a number of seconds", [[undefined, "missing"], [null, "null"], [NaN, "NaN"], [Infinity, "Infinity"], ["60", "a text"]]],
];
for (const [field, wants, values] of MALFORMED) {
  test(`a policy whose ${field} is missing or malformed refuses, and names the field`, () => {
    for (const [value, observed] of values) {
      for (const unknown_verdict of ["refuse", "allow"]) {
        const r = evaluatePreflight(loose({ [field]: value, unknown_verdict }), full);
        assert.equal(r.ok, false, `${field}: ${observed}`);
        const named = r.refusals.filter((x) => x.limit === `${field} ${wants}`);
        assert.deepEqual(named.map((x) => [x.rule, x.observed]), [["unknown_verdict", observed]], `${field}: ${observed}`);
        assert.match(named[0]!.message, new RegExp(`^The policy's ${field} is `));
      }
    }
    assert.equal(evaluatePreflight(without(field), full).ok, false);
  });
}

test("a cap is refused as malformed whatever the action reports; 0 and null keep their meaning", () => {
  for (const field of ["max_usd_per_trade", "max_usd_per_day", "max_slippage_bps"] as const) {
    assert.deepEqual(rules(evaluatePreflight(without(field), facts({ usd_value: 0 }))), ["unknown_verdict"]);
    assert.equal(evaluatePreflight(policy({ [field]: null }), full).ok, true);
    assert.deepEqual(rules(evaluatePreflight(policy({ [field]: 0 }), full)), [field]);
  }
});

test("a list or a token cap is only read when the action gives the fact it is about", () => {
  for (const field of ["allow_contracts", "allow_recipients", "allow_venues", "max_per_trade"] as const) {
    assert.equal(evaluatePreflight(without(field), facts()).ok, true, field);
  }
  for (const field of ["allow_chains", "allow_tokens"] as const) assert.equal(evaluatePreflight(without(field), facts()).ok, false, field);
});

test("a token cap that cannot be read, or whose name can never match, refuses", () => {
  const t = facts({ token: "USDC", token_amount_base_units: "60000000" });
  for (const cap of [undefined, null, "", "1.5", 1.5, "-5", "none", {}]) {
    const r = evaluatePreflight(loose({ max_per_trade: { "base-sepolia:USDC": cap } }), t);
    assert.deepEqual(r.refusals.map((x) => [x.rule, x.limit]), [["unknown_verdict", "max_per_trade for base-sepolia:USDC must be base units as a decimal text"]], String(cap));
  }
  for (const name of ["USDC", "base-sepolia/USDC", "base-sepolia:", "eip155:84532:USDC"]) {
    const r = evaluatePreflight(loose({ max_per_trade: { [name]: "1" } }), t);
    assert.deepEqual(r.refusals.map((x) => [x.rule, x.limit, x.observed]), [["unknown_verdict", `max_per_trade ${TOKEN_CAPS}`, name]]);
  }
  // What was compared before still is.
  assert.equal(evaluatePreflight(loose({ max_per_trade: { "Base-Sepolia:usdc": 60000000 } }), t).ok, true);
  assert.deepEqual(rules(evaluatePreflight(loose({ max_per_trade: { "Base-Sepolia:usdc": 59999999 } }), t)), ["max_per_trade"]);
  assert.equal(evaluatePreflight(loose({ max_per_trade: Object.create(null) }), t).ok, true);
});

test("one token capped under two spellings: the smallest cap decides, whatever the order, and a malformed one refuses", () => {
  const at = (amount: string, caps: object, f: Partial<PreflightFacts> = {}) =>
    evaluatePreflight(loose({ max_per_trade: caps }), facts({ token: "USDC", token_amount_base_units: amount, ...f }));
  const both = (a: unknown, b: unknown) => [{ "base-sepolia:USDC": a, "base-sepolia:usdc": b }, { "base-sepolia:usdc": b, "base-sepolia:USDC": a }, { "BASE-sepolia:usdc": a, "base-sepolia:Usdc": b }];
  // 9 and 10 would go the other way as texts, the two long ones are equal as numbers.
  for (const [small, large, over] of [["1", "60000000", "2"], ["9", "10", "10"], ["9007199254740992", "9007199254740993", "9007199254740993"], ["0", "5", "1"]] as const) {
    for (const caps of [...both(small, large), ...both(large, small)]) {
      assert.equal(at(small, caps).ok, true, JSON.stringify(caps));
      assert.deepEqual(at(over, caps).refusals.map((r) => [r.rule, r.limit, r.observed]), [["max_per_trade", small, over]], JSON.stringify(caps));
    }
  }
  for (const caps of [...both("1.5", "60"), ...both("60", null)]) {
    assert.deepEqual(at("1", caps).refusals.map((r) => [r.rule, r.limit]), [["unknown_verdict", "max_per_trade for base-sepolia:USDC must be base units as a decimal text"]]);
  }
  // Two Solana mints that differ only in case are two tokens. Neither gets more than its own cap: both get the smaller one.
  const [one, two] = ["So11111111111111111111111111111111111111112", "so11111111111111111111111111111111111111112"];
  for (const token of [one, two]) {
    const f = { chain: "solana-devnet", token } as const;
    assert.equal(at("5", { [`solana-devnet:${one}`]: "5", [`solana-devnet:${two}`]: "900" }, f).ok, true);
    assert.deepEqual(rules(at("6", { [`solana-devnet:${one}`]: "5", [`solana-devnet:${two}`]: "900" }, f)), ["max_per_trade"]);
  }
});

test("a policy file refuses a cap that could never apply: an unknown chain, one token twice, caps it does not list", () => {
  const said = (p: object) => { const r = parsePolicyFile({ schema: "sato.policy/v1", ...p }); return r.ok ? "" : r.error; };
  assert.match(said({ max_per_trade: { "basee:ETH": "1" } }), /^max_per_trade: unknown chain "basee" in "basee:ETH", so the cap would not apply; this version knows ethereum, .*, bnb$/);
  assert.match(said({ allow_chains: ["bsc"] }), /^allow_chains\[0\]: unknown chain "bsc"; this version knows /);
  for (const f of ["allow_tokens", "allow_contracts", "allow_recipients"]) assert.match(said({ [f]: ["basee:0x1"] }), new RegExp(`^${f}\\[0\\]: unknown chain "basee" in "basee:0x1"`));
  assert.match(said({ max_per_trade: { "base:USDC": "60000000", "base:usdc": "1" } }), /two caps for one token: "base:USDC" and "base:usdc" differ only in upper and lower case/);
  for (const [what, make, observed] of HIDDEN_CAPS) assert.ok(said({ max_per_trade: make() }).startsWith(`max_per_trade is ${observed}`), `${what}: ${said({ max_per_trade: make() })}`);
  // Every chain the kit knows can be named in every field.
  for (const c of ODA_CHAINS) {
    assert.equal(said({ allow_chains: [c], allow_tokens: [`${c}:X`], allow_contracts: [`${c}:X`], allow_recipients: [`${c}:X`], max_per_trade: { [`${c}:X`]: "1" } }), "", c);
  }
});

test("a max_per_trade that holds more than it lists refuses by name, for the token it lists and for any other", () => {
  for (const [what, make, observed] of HIDDEN_CAPS) {
    for (const token of ["ETH", "USDC"]) {
      const r = evaluatePreflight(loose({ max_per_trade: make() }), facts({ token, token_amount_base_units: "5000" }));
      assert.deepEqual(r.refusals.map((x) => [x.rule, x.limit, x.observed]), [["unknown_verdict", `max_per_trade ${TOKEN_CAPS}`, observed]], `${what}, ${token}`);
      assert.equal(r.refusals[0]!.message, `The policy's max_per_trade is ${observed}. It ${TOKEN_CAPS}. The policy's unknown_verdict setting does not change that.`);
    }
  }
});

test("a list that holds more than its entries refuses by name, and so does an entry that is no text", () => {
  for (const field of ["allow_chains", "allow_tokens", "allow_contracts", "allow_recipients", "allow_venues"] as const) {
    const said = (value: unknown) => evaluatePreflight(loose({ [field]: value }), full).refusals.map((x) => [x.rule, x.limit, x.observed]);
    for (const [what, make, observed] of HIDDEN_LISTS) assert.deepEqual(said(make()), [["unknown_verdict", `${field} ${LIST}`, observed]], `${field}: ${what}`);
    assert.deepEqual(said(new Array(1)), [["unknown_verdict", `entry 1 of ${field} must be a text`, "missing"]]);
    assert.deepEqual(said(["base:X", 5]), [["unknown_verdict", `entry 2 of ${field} must be a text`, "5"]]);
  }
});

test("a cap and a list entry are read once: a getter cannot show the check one value and the decision another", () => {
  const t = facts({ token: "USDC", token_amount_base_units: "60000000" });
  let n = 0;
  const caps = { get "base-sepolia:USDC"() { return n++ === 0 ? "1" : "99999999"; } };
  const r = evaluatePreflight(loose({ max_per_trade: caps }), t);
  assert.deepEqual([r.refusals.map((x) => [x.rule, x.limit]), n], [[["max_per_trade", "1"]], 1]);
  let m = 0;
  const list = Object.defineProperty(["base-sepolia"], 0, { get: () => (m++ === 0 ? "ethereum" : "base-sepolia"), enumerable: true });
  const l = evaluatePreflight(loose({ allow_chains: list }), t);
  assert.deepEqual([l.refusals.map((x) => [x.rule, x.limit]), m], [[["chain_allowlist", "ethereum"]], 1]);
});

test("a malformed network is named, and its text is not repeated", () => {
  for (const [value, says] of [[undefined, "missing"], ["https://rpc.example/v1/SECRET", "not one of fork, testnet, mainnet (a text)"], [{}, "not one of fork, testnet, mainnet (an object)"], [Symbol("x"), "not one of fork, testnet, mainnet (a symbol)"]] as const) {
    assert.deepEqual(evaluatePreflight(loose({ network: value }), facts({ network: "mainnet", chain: "base" })).refusals,
      [{ rule: "network_mainnet_not_enabled", limit: says, observed: "mainnet", message: `The intent targets mainnet and the policy's network is ${says}.` }]);
  }
});

test("network and unknown_verdict open nothing when they are missing or malformed", () => {
  for (const value of [undefined, null, "", "Mainnet", true, ["mainnet"]]) {
    assert.deepEqual(rules(evaluatePreflight(loose({ network: value }), facts({ network: "mainnet", chain: "base" }))), ["network_mainnet_not_enabled"]);
    assert.deepEqual(rules(evaluatePreflight(loose({ unknown_verdict: value, max_usd_per_trade: 5 }), facts({ usd_value: null }))), ["unknown_price"]);
  }
});

test("each field of the policy is read once, so one that reads differently later changes nothing", () => {
  const reads: Record<string, number> = {};
  const p = new Proxy(policy({ max_usd_per_trade: 5, max_usd_per_day: 5, max_slippage_bps: 5, allow_chains: ["base"], allow_tokens: ["base:X"], allow_contracts: ["base:0x1"],
    allow_recipients: ["base:0x1"], allow_venues: ["other"], intent_ttl_s: 1, max_per_trade: { "base-sepolia:USDC": "1" } }), {
    get: (o, k) => { reads[String(k)] = (reads[String(k)] ?? 0) + 1; return Reflect.get(o, k); },
  });
  assert.equal(evaluatePreflight(p, { ...full, network: "mainnet" }).refusals.length, 11);
  assert.deepEqual(Object.entries(reads).filter(([, n]) => n > 1), []);
});

test("every policy parsePolicyFile accepts is well formed for the check", () => {
  for (const input of [{}, { max_usd_per_trade: null, max_usd_per_day: null, max_slippage_bps: null }, { max_usd_per_trade: 0.5, max_slippage_bps: 0, intent_ttl_s: 60, max_per_trade: { "base-sepolia:USDC": "60000000" }, allow_tokens: ["base-sepolia:USDC"] }]) {
    const parsed = parsePolicyFile({ schema: "sato.policy/v1", version: 1, ...input });
    assert.ok(parsed.ok);
    const r = evaluatePreflight(parsed.policy, { ...full, usd_spent_today: 0 });
    assert.deepEqual(r.refusals.filter((x) => x.limit.includes(" must be ")), []);
  }
});

// ── properties ───────────────────────────────────────────────────────────────
const addr = fc.constantFrom("0xaaa", "0xbbb", "0xccc");
const arbPolicy = fc.record({
  network: fc.constantFrom("fork", "testnet", "mainnet"),
  allow_chains: fc.subarray(["base", "base-sepolia", "ethereum"]),
  allow_tokens: fc.subarray(["base:USDC", "base-sepolia:USDC", "base:WETH"]),
  allow_contracts: fc.subarray(["base:0xaaa", "base-sepolia:0xbbb"]),
  allow_recipients: fc.subarray(["base:0xccc", "base-sepolia:0xaaa"]),
  allow_venues: fc.subarray(["uniswap", "kyberswap"]),
  max_usd_per_trade: fc.option(fc.integer({ min: 1, max: 1000 }), { nil: null }),
  max_usd_per_day: fc.option(fc.integer({ min: 1, max: 5000 }), { nil: null }),
  max_per_trade: fc.dictionary(fc.constantFrom("base:USDC", "base-sepolia:USDC"), fc.bigInt({ min: 0n, max: 10n ** 30n }).map(String)),
  max_slippage_bps: fc.option(fc.integer({ min: 0, max: 5000 }), { nil: null }),
  intent_ttl_s: fc.integer({ min: 1, max: 3600 }),
  unknown_verdict: fc.constantFrom("refuse", "allow"),
  human_approval: fc.boolean(),
}).map((p) => {
  const r = parsePolicyFile({ schema: "sato.policy/v1", ...p });
  if (!r.ok) throw new Error(r.error);
  return r.policy;
});
const arbFacts = fc.record({
  action: fc.constant("swap.prepare"),
  chain: fc.constantFrom("base", "base-sepolia", "ethereum"),
  network: fc.constantFrom("fork", "testnet", "mainnet"),
  token: fc.option(fc.constantFrom("USDC", "WETH"), { nil: undefined }),
  token_amount_base_units: fc.option(fc.bigInt({ min: 0n, max: 10n ** 31n }).map(String), { nil: undefined }),
  usd_value: fc.option(fc.double({ min: 0, max: 10000, noNaN: true }), { nil: null }),
  usd_spent_today: fc.option(fc.double({ min: 0, max: 10000, noNaN: true }), { nil: null }),
  contract: fc.option(addr, { nil: undefined }),
  recipient: fc.option(addr, { nil: undefined }),
  venue: fc.option(fc.constantFrom("uniswap", "kyberswap", "sato", "0x"), { nil: undefined }),
  slippage_bps: fc.option(fc.integer({ min: 0, max: 10000 }), { nil: undefined }),
  simulation: fc.option(fc.record({ ok: fc.boolean(), method: fc.constant("eth_call"), block: fc.constant("1"),
    gas_estimate: fc.constant(null), error: fc.option(fc.constant("reverted"), { nil: null }), as_of: fc.constant("2026-09-26T00:00:00Z") }), { nil: null }),
  ttl_s: fc.integer({ min: -5, max: 4000 }),
}) as fc.Arbitrary<PreflightFacts>;

test("property: ok iff no refusals; every refusal is complete and sorted", () => {
  fc.assert(fc.property(arbPolicy, arbFacts, (p, f) => {
    const r = evaluatePreflight(p, f);
    assert.equal(r.ok, r.refusals.length === 0);
    for (const x of r.refusals) {
      assert.ok(POLICY_RULE_IDS.includes(x.rule));
      for (const k of ["limit", "observed", "message"] as const) assert.ok(typeof x[k] === "string" && x[k].length > 0);
    }
    const ids = rules(r);
    assert.deepEqual(ids, [...ids].sort());
  }), RUNS);
});

test("property: deterministic", () => {
  fc.assert(fc.property(arbPolicy, arbFacts, (p, f) => {
    assert.deepEqual(evaluatePreflight(p, f), evaluatePreflight(structuredClone(p), structuredClone(f)));
  }), RUNS);
});

test("property: unknown USD never passes a USD cap under the default verdict", () => {
  fc.assert(fc.property(arbPolicy, arbFacts, fc.integer({ min: 1, max: 1000 }), (p, f, cap) => {
    const r = evaluatePreflight({ ...p, unknown_verdict: "refuse", max_usd_per_trade: cap }, { ...f, usd_value: null });
    assert.equal(r.ok, false);
    assert.ok(rules(r).includes("unknown_price"));
  }), RUNS);
});

test("property: increasing an amount never turns a refusal into a pass", () => {
  fc.assert(fc.property(arbPolicy, arbFacts, fc.bigInt({ min: 0n, max: 10n ** 20n }), fc.double({ min: 0, max: 1000, noNaN: true }),
    (p, f, dAmt, dUsd) => {
      const before = evaluatePreflight(p, f);
      const bigger: PreflightFacts = { ...f,
        token_amount_base_units: f.token_amount_base_units === undefined ? undefined : String(BigInt(f.token_amount_base_units) + dAmt),
        usd_value: f.usd_value === null ? null : f.usd_value + dUsd };
      if (!before.ok) assert.equal(evaluatePreflight(p, bigger).ok, false);
    }), RUNS);
});

test("property: venue neutrality — a Sato venue and any other venue get identical results", () => {
  fc.assert(fc.property(arbPolicy, arbFacts, fc.constantFrom("uniswap", "kyberswap", "0x", "direct", "jupiter"), (p, f, other) => {
    const pol = { ...p, allow_venues: [] as string[] };
    const a = evaluatePreflight(pol, { ...f, venue: "sato" });
    const b = evaluatePreflight(pol, { ...f, venue: other });
    assert.deepEqual(a, b);
    // with an explicit allowlist, only venue_allowlist may differ
    const strip = (r: typeof a) => r.refusals.filter((x) => x.rule !== "venue_allowlist");
    assert.deepEqual(strip(evaluatePreflight(p, { ...f, venue: "sato" })), strip(evaluatePreflight(p, { ...f, venue: other })));
  }), RUNS);
});
