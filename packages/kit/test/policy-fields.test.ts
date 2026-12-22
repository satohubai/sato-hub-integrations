// A policy built by hand, with a field missing or malformed, in the places that
// read it apart from the pre-flight: the compilers, `status` and x402_prepare.
// The pre-flight's own rows are in policy.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ActionRefusedError, buildX402Prepare } from "../src/actions/index.js";
import { kitSurface } from "../src/adapters/_dispatch.js";
import { createKit } from "../src/kit.js";
import { createKitMcpServer } from "../src/mcp/server.js";
import { compileCdpPolicy, compilePrivyPolicy, compileTurnkeyPolicy } from "../src/policy/index.js";
import { parsePolicyFile, type SatoPolicy } from "../src/spec/index.js";
import { buildStatus } from "../src/surface/index.js";
import { ctxWith, DEFAULT_POLICY, fakeFetch, fixture } from "./fixtures/actions-harness.js";
import { HIDDEN_CAPS, HIDDEN_LISTS } from "./policy-fixtures.js";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const T = "0x3333333333333333333333333333333333333333";
const ME = { address: "0x9999999999999999999999999999999999999999" } as const;
const COMPILERS = { CDP: compileCdpPolicy, Privy: compilePrivyPolicy, Turnkey: compileTurnkeyPolicy };

type Field = Exclude<keyof SatoPolicy, "schema" | "version" | "scan">;
type Fault = { field: string; wants: string; observed: string };
type Row = [value: unknown, observed: string, field?: string, wants?: string];

const good = (): SatoPolicy => {
  const r = parsePolicyFile({
    schema: "sato.policy/v1", network: "testnet", allow_chains: ["base-sepolia"], allow_tokens: ["base-sepolia:USDC"], allow_contracts: [`base-sepolia:${B}`],
    allow_recipients: [`base-sepolia:${A}`], allow_venues: ["uniswap"], max_usd_per_trade: 50, max_usd_per_day: 200,
    max_per_trade: { "base-sepolia:ETH": "1000", [`base-sepolia:${T}`]: "5000000" }, max_slippage_bps: 100, human_approval: true,
  });
  assert.ok(r.ok);
  return r.policy;
};
const loose = (p: Record<string, unknown>): SatoPolicy => ({ ...good(), ...p }) as unknown as SatoPolicy;
const without = (field: string): SatoPolicy => { const { [field as Field]: _gone, ...rest } = good(); return rest as SatoPolicy; };

const CAP = "null or a number of 0 or more";
const TOKEN_CAPS = 'an object with "<chain>:<token>" keys';
const AMOUNT = "base units as a decimal text";
const YES_NO = "true or false";
const amountRow = (value: unknown, observed: string, key = "base-sepolia:USDC"): Row => [{ [key]: value }, observed, `max_per_trade for ${key}`, AMOUNT];
const MISSING: Row = [undefined, "missing"];
const ROWS: Array<[Field, string, Row[]]> = [
  ["network", "one of fork, testnet, mainnet", [MISSING, [null, "null"], ["Mainnet", "another text"], ["", "another text"], [["mainnet"], "a list"]]],
  ...(["allow_chains", "allow_tokens", "allow_contracts", "allow_recipients", "allow_venues"] as const).map((f): (typeof ROWS)[number] => [f, "a list", [
    MISSING, [null, "null"], ["", "a text"], [new Set(["base"]), "an object"], [{ length: 0 }, "an object"], [0, "0"], ...HIDDEN_LISTS.map(([, make, observed]): Row => [make(), observed]),
    [["base-sepolia:X", undefined], "missing", `entry 2 of ${f}`, "a text"], [[{}], "an object", `entry 1 of ${f}`, "a text"], [new Array(1), "missing", `entry 1 of ${f}`, "a text"],
  ]]),
  ...(["max_usd_per_trade", "max_usd_per_day", "max_slippage_bps"] as const).map((f): (typeof ROWS)[number] => [f, CAP, [
    MISSING, [NaN, "NaN"], [Infinity, "Infinity"], [-1, "-1"], ["1000", "a text"], [true, "a boolean"], [{}, "an object"], [[], "a list"],
  ]]),
  ["max_per_trade", TOKEN_CAPS, [
    MISSING, [null, "null"], ...HIDDEN_CAPS.map(([, make, observed]): Row => [make(), observed]), [["1"], "a list"], [[], "a list"], [5, "5"], ["1", "a text"], [true, "a boolean"],
    [{ ETH: "1" }, "an object with a key in another form"], [{ "base-sepolia/ETH": "1" }, "an object with a key in another form"], [{ "eip155:84532:ETH": "1" }, "an object with a key in another form"],
    amountRow(undefined, "missing"), amountRow(null, "null"), amountRow("", "a text"), amountRow("0xff", "a text"), amountRow(" 5 ", "a text"), amountRow("none", "a text"),
    amountRow(1.5, "1.5"), amountRow(-5, "-5"), amountRow({}, "an object"), amountRow(Object.create(null), "an object"),
    // All of them, also one for a chain this document does not cover.
    amountRow("1.5", "a text", "ethereum:USDC"),
  ]],
  ["intent_ttl_s", "a number of seconds", [MISSING, [null, "null"], [NaN, "NaN"], [Infinity, "Infinity"], ["60", "a text"]]],
  ["unknown_verdict", "one of refuse, allow", [MISSING, [null, "null"], ["Allow", "another text"], [true, "a boolean"]]],
  ["require_simulation", YES_NO, [MISSING, [null, "null"], ["true", "a text"], [1, "1"]]],
  ["human_approval", YES_NO, [MISSING, [null, "null"], ["false", "a text"], [0, "0"]]],
];

const FIELDS = ROWS.map(([f]) => f);

/** The error a call throws, which must be the named one. */
function faultsOf(call: () => unknown, what: string): { message: string; faults: Fault[] } {
  try {
    call();
  } catch (e) {
    const { name, message, faults } = e as Error & { faults: Fault[] };
    assert.equal(name, "PolicyFieldError", `${what}: ${message}`);
    return { message, faults };
  }
  assert.fail(`${what}: nothing was thrown`);
}

for (const [door, compile] of Object.entries(COMPILERS)) {
  for (const [field, wants, rows] of ROWS) {
    test(`${door} compiler: a policy whose ${field} is missing or malformed compiles to nothing, and the error names it`, () => {
      for (const [value, observed, at = field, need = wants] of rows) {
        // Outside allow_chains too, where the compiler used to answer before it read the rest.
        for (const network of [undefined, "base-sepolia", "ethereum"] as const) {
          const { message, faults } = faultsOf(() => compile(loose({ [field]: value }), { ...ME, network }), `${field}: ${observed}`);
          assert.deepEqual(faults, [{ field: at, wants: need, observed }]);
          assert.ok(message.includes(`${at} is ${observed} (needs ${need})`), message);
        }
      }
      assert.deepEqual(faultsOf(() => compile(without(field), ME), field).faults, [{ field, wants, observed: "missing" }]);
    });
  }

  test(`${door} compiler: the error lists every bad field, and repeats no text of the policy`, () => {
    for (const nothing of [{}, undefined, null]) {
      assert.deepEqual(faultsOf(() => compile(nothing as unknown as SatoPolicy, ME), "empty").faults.map((f) => f.field), FIELDS);
    }
    const secret = "https://rpc.example/v1/SECRET";
    const { message, faults } = faultsOf(() => compile(Object.fromEntries(FIELDS.map((f) => [f, secret])) as unknown as SatoPolicy, ME), "all");
    assert.deepEqual(faults.map((f) => f.field), FIELDS);
    const keys = faultsOf(() => compile(loose({ max_per_trade: { [secret]: "1" } }), ME), "key");
    assert.ok(!`${message}${keys.message}${JSON.stringify([faults, keys.faults])}`.includes("SECRET"));
  });

  test(`${door} compiler: each field is read once, so what was checked is what is compiled`, () => {
    const reads: Record<string, number> = {};
    const p = new Proxy(good(), { get: (o, k) => { reads[String(k)] = (reads[String(k)] ?? 0) + 1; return Reflect.get(o, k); } });
    assert.deepEqual(compile(p, ME), compile(good(), ME));
    assert.deepEqual(Object.entries(reads).filter(([, n]) => n > 1), []);
    // The same for the entries of a list and the amounts of max_per_trade.
    let n = 0;
    const list = Object.defineProperty([""], 0, { get: () => (n++ === 0 ? `base-sepolia:${B}` : undefined), enumerable: true });
    let m = 0;
    const caps = { get "base-sepolia:ETH"() { return m++ === 0 ? "7" : undefined; } };
    assert.deepEqual(compile(loose({ allow_contracts: list, max_per_trade: caps }), ME), compile(loose({ max_per_trade: { "base-sepolia:ETH": "7" } }), ME));
  });

  test(`${door} compiler: one token capped under two spellings gets the smallest cap, whatever the order`, () => {
    const mint = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
    const made = (caps: object) => ({ ...compile(loose({ max_per_trade: caps }), ME), not_compiled: null }); // it quotes the keys as written
    for (const [a, b] of [["base-sepolia:ETH", "base-sepolia:eth"], [`base-sepolia:${mint}`, `Base-Sepolia:${mint.toUpperCase().replace("0X", "0x")}`]] as const) {
      const small = made({ [a]: "9" });
      if (door !== "CDP" || a.endsWith("ETH")) assert.notDeepEqual(small, made({ [a]: "10" })); // CDP has no token caps
      for (const caps of [{ [a]: "9", [b]: "10" }, { [a]: "10", [b]: "9" }, { [b]: "9", [a]: "10" }, { [b]: "10", [a]: "9" }]) assert.deepEqual(made(caps), small, JSON.stringify(caps));
    }
  });

  test(`${door} compiler: null and 0 keep their meaning, and an empty list still means any`, () => {
    const none = compile(loose({ max_usd_per_trade: null, max_usd_per_day: null, max_slippage_bps: null, allow_tokens: [], allow_venues: [], human_approval: false }), ME);
    const listed = (r: { not_compiled: Array<{ field: string }> }) => r.not_compiled.map((x) => x.field);
    for (const f of ["max_usd_per_trade", "max_usd_per_day", "max_slippage_bps", "allow_tokens", "allow_venues", "human_approval"]) assert.ok(!listed(none).includes(f), f);
    const zero = compile(loose({ max_usd_per_trade: 0, max_usd_per_day: 0, max_slippage_bps: 0 }), ME);
    for (const f of ["max_usd_per_trade", "max_usd_per_day", "max_slippage_bps"]) assert.ok(listed(zero).includes(f), f);
    // A whole number, which the pre-flight reads as an amount too.
    assert.deepEqual(compile(loose({ max_per_trade: { "base-sepolia:ETH": 1000 } }), ME), compile(loose({ max_per_trade: { "base-sepolia:ETH": "1000" } }), ME));
  });
}

// ── status ───────────────────────────────────────────────────────────────────

const SHOWN: readonly Field[] = ["network", "allow_chains", "allow_venues", "max_usd_per_trade", "max_usd_per_day", "max_slippage_bps", "intent_ttl_s", "unknown_verdict", "human_approval"];

test("status: a missing or malformed field it would show makes it throw, and is never shown as no limit; so does max_per_trade, which it does not show", () => {
  const status = (policy: SatoPolicy) => buildStatus({ policy, tools: [], signerKind: null, actionsStatus: null });
  for (const [field, wants, rows] of ROWS.filter(([f]) => SHOWN.includes(f) || f === "max_per_trade")) {
    for (const [value, observed, at = field, need = wants] of rows) {
      assert.deepEqual(faultsOf(() => status(loose({ [field]: value })), field).faults, [{ field: at, wants: need, observed }]);
    }
  }
  assert.deepEqual(status(good()).policy, {
    allow_chains: ["base-sepolia"], allow_venues: ["uniswap"], intent_ttl_s: 300, unknown_verdict: "refuse", human_approval: true, max_usd_per_trade: 50, max_usd_per_day: 200, max_slippage_bps: 100,
  });
  const none = status(loose({ max_usd_per_trade: null, max_usd_per_day: null, max_slippage_bps: null })).policy;
  assert.deepEqual(Object.keys(none).filter((k) => k.startsWith("max_")), []);
  assert.equal(status(loose({ max_usd_per_trade: 0 })).policy.max_usd_per_trade, 0);
});

test("status: both doors give the model the error that names the field", async () => {
  const policy = without("max_usd_per_trade");
  const kit = createKit({ actions: [], policy, rpc: () => { throw new Error("no rpc"); } });
  const offline = (async () => { throw new Error("offline"); }) as never;
  const said = /max_usd_per_trade is missing \(needs null or a number of 0 or more\)/;

  const r = await kitSurface(kit, { policy, actions: [], fetch: offline }).call("status", {});
  assert.ok(!r.ok);
  assert.match(r.error.message, said);
  assert.equal(r.error.code, "error", "the caller's input is not at fault");

  const server = createKitMcpServer(kit, { policy, actions: [], fetch: offline });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const m = await client.callTool({ name: "status", arguments: {} });
  await client.close();
  await server.close();
  assert.equal(m.isError, true);
  assert.match(JSON.stringify(m.content), said);
});

// ── x402_prepare ─────────────────────────────────────────────────────────────

test("x402.prepare: a list of the policy that is not a list is a named refusal, before the seller is asked", async () => {
  const input = { url: "https://api.example.com/v1-data", max_amount_base_units: "50000" };
  const seller = () => fakeFetch([{ match: () => true, status: 402, body: fixture("x402-v1-body.json") }]);
  const lists = ["allow_chains", "allow_tokens", "allow_recipients"] as const;
  const refused = async (policy: Record<string, unknown>, fields: readonly string[], observed: string) => {
    const f = seller();
    await assert.rejects(buildX402Prepare(input, ctxWith({ fetch: f.fetch, policy: { ...DEFAULT_POLICY, ...policy } as SatoPolicy })), (e: unknown) => {
      assert.ok(e instanceof ActionRefusedError, String(e));
      assert.deepEqual(e.refusals.map((x) => [x.rule, x.limit, x.observed]), fields.map((n) => ["unknown_verdict", `${n} must be a list`, observed]));
      return true;
    });
    assert.equal(f.calls.length, 0);
  };
  for (const field of lists) {
    for (const [value, observed] of [[undefined, "missing"], [null, "null"], ["", "a text"], [new Set(), "an object"]] as const) await refused({ [field]: value }, [field], observed);
    for (const [, make, observed] of HIDDEN_LISTS) await refused({ [field]: make() }, [field], observed);
  }
  await refused(Object.fromEntries(lists.map((l) => [l, undefined])), lists, "missing");
  assert.equal((await buildX402Prepare(input, ctxWith({ fetch: seller().fetch }))).facts.chain, "base");
});

test("x402.prepare: each list of the policy is read once, so one that opens up later changes nothing", async () => {
  const input = { url: "https://api.example.com/v1-data", max_amount_base_units: "50000" };
  const own = { allow_chains: ["ethereum"], allow_tokens: ["base:0x1"], allow_recipients: ["base:0x2"] };
  const rule = { allow_chains: "chain_allowlist", allow_tokens: "token_allowlist", allow_recipients: "recipient_allowlist" };
  for (const field of Object.keys(own) as Array<keyof typeof own>) {
    let reads = 0;
    const policy = Object.defineProperty({ ...DEFAULT_POLICY }, field, { get: () => (reads++ === 0 ? own[field] : []), enumerable: true }) as SatoPolicy;
    const f = fakeFetch([{ match: () => true, status: 402, body: fixture("x402-v1-body.json") }]);
    await assert.rejects(buildX402Prepare(input, ctxWith({ fetch: f.fetch, policy })), (e: unknown) => {
      assert.ok(e instanceof ActionRefusedError, String(e));
      assert.deepEqual([...new Set(e.refusals.map((x) => `${x.rule} ${x.limit}`))], [`${rule[field]} ${own[field].join()}`]);
      return true;
    });
    assert.equal(reads, 1, field);
  }
});
