import { test } from "node:test";
import assert from "node:assert/strict";
import { createKit } from "../src/kit.js";
import { memoryIntentStore } from "../src/intent/index.js";
import { memoryReceiptLog } from "../src/receipts/index.js";
import { evaluatePreflight } from "../src/policy/index.js";
import type { EvaluatePreflight, IntentRecord, IntentStore, PrepareAction } from "../src/types.js";
import type { SatoPolicy, UnsignedEvmTx, UnsignedPayload } from "../src/spec/index.js";
import { SECRET, T0, fakeEvaluator, fakeSigner, okSim, policy, readAction, rpc, sendAction, unhandled } from "./kit-fixtures.js";

function setup(o: { refuseAll?: boolean; noSim?: boolean; store?: IntentStore } = {}) {
  const calls: string[] = [];
  const sent: UnsignedEvmTx[] = [];
  let now = T0;
  const receipts = memoryReceiptLog();
  const store = o.store ?? memoryIntentStore();
  const kit = createKit({
    policy, rpc, secret: SECRET, clock: () => now, actions: [sendAction, readAction], signer: fakeSigner(sent),
    intents: store, receipts, evaluate: fakeEvaluator(calls, o),
    simulate: async () => { calls.push("simulate"); if (o.noSim) throw new Error("fork unreachable"); return okSim; },
    fetch: (async () => { throw new Error("no network"); }) as typeof fetch,
  });
  return { kit, calls, sent, receipts, store, tick: (ms: number) => { now += ms; } };
}

test("execute({intent_id, amount}) is rejected naming amount; nothing sent", async () => {
  const { kit, sent } = setup();
  const p = await kit.prepare("test.send", { amount: "5" });
  await assert.rejects(kit.execute({ intent_id: p.intent_id, amount: "999" } as never), /"amount"/);
  assert.equal(sent.length, 0);
});

test("prepare -> execute sends the stored tx once; second execute is rejected", async () => {
  const { kit, sent, receipts } = setup();
  const p = await kit.prepare("test.send", { amount: "5" });
  assert.equal(p.policy.ok, true);
  assert.equal(p.expires_at, new Date(T0 + policy.intent_ttl_s * 1000).toISOString());
  const r = await kit.execute({ intent_id: p.intent_id });
  assert.equal(r.status, "executed");
  assert.match(r.tx_hash ?? "", /^0x/);
  assert.equal(r.mandate.approval, "policy");
  await assert.rejects(kit.execute({ intent_id: p.intent_id }), /already used/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.value, "5");
  assert.deepEqual((await receipts.read()).map((x) => x.status), ["prepared", "executed"]);
  assert.deepEqual(await receipts.verify(), { ok: true, broken_at: null });
});

test("concurrent executes send exactly one tx", async () => {
  const { kit, sent } = setup();
  const p = await kit.prepare("test.send", { amount: "5" });
  const out = await Promise.allSettled([kit.execute({ intent_id: p.intent_id }), kit.execute({ intent_id: p.intent_id })]);
  assert.equal(out.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(sent.length, 1);
});

test("tampered stored params or payload -> HMAC mismatch -> rejected", async () => {
  for (const tamper of [
    (r: IntentRecord) => { (r.params as { params: { amount: string } }).params.amount = "999"; },
    (r: IntentRecord) => { r.unsigned = { ...(r.unsigned as UnsignedEvmTx), value: "999" }; },
    (r: IntentRecord) => { r.intent.expires_at = "2099-01-01T00:00:00.000Z"; r.expires_at_ms = Date.UTC(2099, 0, 1); },
  ]) {
    const inner = memoryIntentStore();
    const store: IntentStore = {
      put: async (rec) => { tamper(rec); return inner.put(rec); },
      get: (id) => inner.get(id), consume: (id) => inner.consume(id),
    };
    const { kit, sent } = setup({ store });
    const p = await kit.prepare("test.send", { amount: "5" });
    await assert.rejects(kit.execute({ intent_id: p.intent_id }), /HMAC mismatch/);
    assert.equal(sent.length, 0);
  }
});

test("expired intent is rejected and writes an expired receipt", async () => {
  const { kit, sent, receipts, tick } = setup();
  const p = await kit.prepare("test.send", { amount: "5" });
  tick(policy.intent_ttl_s * 1000);
  await assert.rejects(kit.execute({ intent_id: p.intent_id }), /expired/);
  assert.equal(sent.length, 0);
  assert.deepEqual((await receipts.read()).map((x) => x.status), ["prepared", "expired"]);
});

test("refused intent is returned with rule/limit/observed and cannot execute", async () => {
  const { kit, sent, receipts } = setup({ refuseAll: true });
  const p = await kit.prepare("test.send", { amount: "5" });
  assert.equal(p.policy.ok, false);
  assert.deepEqual(p.policy.refusals.map((r) => [r.rule, r.limit, r.observed]), [["max_usd_per_trade", "0", "1"]]);
  assert.equal(p.unsigned.kind, "evm_tx");
  await assert.rejects(kit.execute({ intent_id: p.intent_id }), /max_usd_per_trade \(limit 0, observed 1\)/);
  assert.equal(sent.length, 0);
  assert.deepEqual((await receipts.read()).map((x) => x.status), ["refused"]);
});

test("prepare simulates before evaluating; a missing simulation yields simulation_required", async () => {
  const a = setup();
  await a.kit.prepare("test.send", { amount: "5" });
  assert.deepEqual(a.calls, ["simulate", "evaluate:sim"]);

  const b = setup({ noSim: true });
  const p = await b.kit.prepare("test.send", { amount: "5" });
  assert.deepEqual(b.calls, ["simulate", "evaluate:nosim"]);
  assert.equal(p.simulation, null);
  assert.equal(p.policy.ok, false);
  assert.ok(p.policy.refusals.some((r) => r.rule === "simulation_required"));
});

test("kit adds simulation_required even if the evaluator forgets it", async () => {
  const kit = createKit({ policy, rpc, secret: SECRET, actions: [sendAction], evaluate: () => ({ ok: true, refusals: [] }),
    simulate: async () => { throw new Error("down"); } });
  const p = await kit.prepare("test.send", { amount: "5" });
  assert.equal(p.policy.ok, false);
  assert.deepEqual(p.policy.refusals.map((r) => r.rule), ["simulation_required"]);
});

/** A kit whose evaluator says what `answer` holds at that moment. */
function answering(first: unknown, over: { policy?: typeof policy } = {}) {
  const now = { answer: first };
  const sent: UnsignedEvmTx[] = [];
  const receipts = memoryReceiptLog();
  const kit = createKit({ policy, rpc, secret: SECRET, clock: () => T0, actions: [sendAction], signer: fakeSigner(sent), receipts,
    evaluate: () => now.answer as never, simulate: async () => okSim, ...over });
  return { kit, now, sent, receipts };
}
const YES = { ok: true, refusals: [] };
const NO_REASON = { rule: "unknown_verdict", limit: "allowed", observed: "refused without a reason", message: "The policy check refused this and gave no reason. The policy's unknown_verdict setting does not change that." };

for (const answer of [{ ok: false, refusals: [] }, { refusals: [] }, { ok: "true", refusals: [] }]) {
  test(`an evaluator that answers ${JSON.stringify(answer)} refuses at prepare`, async () => {
    const a = answering(answer, { policy: { ...policy, unknown_verdict: "allow" } });
    const p = await a.kit.prepare("test.send", { amount: "5" });
    assert.deepEqual(p.policy, { ok: false, refusals: [NO_REASON] });
    a.now.answer = YES; // what prepare refused stays refused
    await assert.rejects(a.kit.execute({ intent_id: p.intent_id }), /unknown_verdict \(limit allowed, observed refused without a reason\)/);
    assert.deepEqual([a.sent.length, (await a.receipts.read()).map((r) => r.status)], [0, ["refused"]]);
  });

  test(`an evaluator that answers ${JSON.stringify(answer)} from now on refuses at execute`, async () => {
    const b = answering(YES);
    const q = await b.kit.prepare("test.send", { amount: "5" });
    assert.equal(q.policy.ok, true);
    b.now.answer = answer;
    await assert.rejects(b.kit.execute({ intent_id: q.intent_id }), (e: Error & { refusals?: unknown }) => {
      assert.equal(e.message, `intent ${q.intent_id} was refused by the current policy at execute: unknown_verdict (limit allowed, observed refused without a reason)`);
      assert.deepEqual(e.refusals, [NO_REASON]);
      return true;
    });
    assert.equal(b.sent.length, 0);
    b.now.answer = YES; // the refusal did not use the intent
    assert.equal((await b.kit.execute({ intent_id: q.intent_id })).status, "executed");
  });
}

const NO_VERDICT: Array<[string, () => unknown]> = [
  ["nothing", () => undefined],
  ["null", () => null],
  ["a promise of a yes", () => Promise.resolve(YES)],
  ["a yes without a list", () => ({ ok: true })],
  ["a yes with an empty Set", () => ({ ok: true, refusals: new Set() })],
  ["a yes with an empty text", () => ({ ok: true, refusals: "" })],
];
for (const [what, answer] of NO_VERDICT) {
  test(`an evaluator that answers ${what} allows nothing: prepare and execute throw`, async () => {
    const { kit, now, sent, receipts } = answering(YES);
    const p = await kit.prepare("test.send", { amount: "5" });
    now.answer = answer();
    await assert.rejects(kit.prepare("test.send", { amount: "5" }), TypeError);
    await assert.rejects(kit.execute({ intent_id: p.intent_id }), TypeError);
    assert.deepEqual([sent.length, (await receipts.read()).map((r) => r.status)], [0, ["prepared"]]);
    now.answer = YES;
    assert.equal((await kit.execute({ intent_id: p.intent_id })).status, "executed");
  });
}

const OUTAGE = new Error("rules service down at https://rules.example/v1?key=abc");
const later = async () => { await new Promise((done) => setImmediate(done)); throw OUTAGE; };
const REJECTS: Array<[string, () => unknown]> = [
  ["is async and rejects at once", async () => { throw OUTAGE; }],
  ["is async and rejects later", later],
  ["gives its list as a promise that rejects", () => ({ ok: true, refusals: later() })],
  ["lists a promise that rejects", () => ({ ok: true, refusals: [later()] })],
  ["gives ok as a promise that rejects", () => ({ ok: later(), refusals: [] })],
  ...(["rule", "limit", "observed", "message"] as const).map((part): (typeof REJECTS)[number] =>
    [`gives a refusal whose ${part} is a promise that rejects`, () => ({ ok: false, refusals: [{ rule: "x", limit: "0", observed: "1", message: "m", [part]: later() }] })]),
  ["gives such a refusal after one whose limit cannot be written as a text", () => ({ ok: false, refusals: [{ rule: "x", limit: Object.create(null) }, { rule: "x", limit: later() }] })],
  ["gives such a refusal after one whose limit throws", () => ({ ok: false, refusals: [{ rule: "x", get limit() { throw OUTAGE; } }, { rule: "x", limit: later() }] })],
];
for (const [what, answer] of REJECTS) {
  test(`an evaluator that ${what} allows nothing and leaves no unhandled rejection, at prepare and at execute`, async () => {
    const { kit, now, sent } = answering(YES);
    const p = await kit.prepare("test.send", { amount: "5" });
    now.answer = undefined;
    const seen = await unhandled(async () => {
      now.answer = answer();
      const second = await kit.prepare("test.send", { amount: "5" }).then((i) => i.policy.ok, () => false);
      assert.equal(second, false);
      now.answer = answer();
      await assert.rejects(kit.execute({ intent_id: p.intent_id }));
    });
    assert.deepEqual([seen, sent.length], [[], 0]);
    now.answer = YES;
    assert.equal((await kit.execute({ intent_id: p.intent_id })).status, "executed");
  });
}

test("an evaluator that throws allows nothing, at prepare and at execute", async () => {
  let down = false;
  const sent: UnsignedEvmTx[] = [];
  const receipts = memoryReceiptLog();
  const kit = createKit({ policy, rpc, secret: SECRET, clock: () => T0, actions: [sendAction], signer: fakeSigner(sent), receipts,
    evaluate: () => { if (down) throw OUTAGE; return { ok: true, refusals: [] }; }, simulate: async () => okSim });
  const p = await kit.prepare("test.send", { amount: "5" });
  down = true;
  const same = (e: unknown) => e === OUTAGE;
  await assert.rejects(kit.prepare("test.send", { amount: "5" }), same);
  await assert.rejects(kit.execute({ intent_id: p.intent_id }), same);
  assert.deepEqual([sent.length, (await receipts.read()).map((r) => r.status)], [0, ["prepared"]]);
  down = false;
  assert.equal((await kit.execute({ intent_id: p.intent_id })).status, "executed");
});

test("the texts of an evaluator's refusal are cleaned; its rule, addresses and amounts are not changed", async () => {
  const KEY = `0x${"ab".repeat(32)}`;
  const HUGE = (2n ** 256n - 1n).toString(); // 78 digits, the longest amount the kit reads
  const MORE = "9".repeat(78);
  const TOKEN = "base-sepolia:0x000000000000000000000000000000000000dEaD";
  const RULE = "my_rule https://rules.example/v1?key=abc";
  const { kit, now } = answering(YES);
  const allowed = await kit.prepare("test.send", { amount: "5" });
  now.answer = { ok: false, refusals: [
    { rule: RULE, limit: "https://rules.example/v1?key=abc", observed: KEY, message: `asked https://rules.example/v1?key=abc with ${KEY}`, cause: OUTAGE, note: KEY },
    { rule: "max_per_trade", limit: HUGE, observed: MORE, message: `${MORE} of ${TOKEN} is over ${HUGE}` },
    { rule: "token_allowlist", limit: `${TOKEN},${TOKEN}`, observed: TOKEN, message: `Token ${TOKEN} is not in allow_tokens.` },
  ] };
  const refusals = [
    { rule: RULE, limit: "[url removed]", observed: "[hex removed]", message: "asked [url removed] with [hex removed]" },
    { rule: "max_per_trade", limit: HUGE, observed: MORE, message: `${MORE} of ${TOKEN} is over ${HUGE}` },
    { rule: "token_allowlist", limit: `${TOKEN},${TOKEN}`, observed: TOKEN, message: `Token ${TOKEN} is not in allow_tokens.` },
  ];
  assert.deepEqual((await kit.prepare("test.send", { amount: "5" })).policy, { ok: false, refusals });
  await assert.rejects(kit.execute({ intent_id: allowed.intent_id }), (e: Error & { refusals?: unknown }) => {
    assert.deepEqual(e.refusals, refusals);
    return true;
  });
});

test("the kit's own simulation refusal is cleaned too, for a simulator that quotes its RPC", async () => {
  const kit = createKit({ policy, rpc, secret: SECRET, clock: () => T0, actions: [sendAction], evaluate: () => ({ ok: true, refusals: [] }),
    simulate: async () => ({ ...okSim, ok: false, error: "no answer from https://rpc.example/v2/madeUpKey" }) });
  assert.deepEqual((await kit.prepare("test.send", { amount: "5" })).policy.refusals,
    [{ rule: "simulation_failed", limit: "ok", observed: "no answer from [url removed]", message: "Simulation failed: no answer from [url removed]." }]);
});

for (const kind of ["evm_tx", "solana_tx"] as const) {
  test(`what a host's simulator says is cleaned everywhere it goes: the intent, the stored record and the receipt (${kind})`, async () => {
    const KEY = `0x${"ab".repeat(32)}`;
    const URL_TEXT = "https://rpc.example/v2/madeUpKey";
    const RAW = `asked ${URL_TEXT} with ${KEY}`;
    const AMOUNT = (2n ** 256n - 1n).toString(); // 78 digits: a plain number is not taken for hex
    const dirty = { ok: false, method: RAW, block: RAW, gas_estimate: AMOUNT, error: RAW, as_of: RAW, logs: [RAW], cause: { url: URL_TEXT } };
    const clean = "asked [url removed] with [hex removed]";
    const simulation = { ok: false, method: clean, block: clean, gas_estimate: AMOUNT, error: clean, as_of: clean };
    const unsigned: UnsignedPayload | undefined = kind === "evm_tx" ? undefined
      : { kind, chain: "solana-devnet", fee_payer: "11111111111111111111111111111111", transaction_base64: "AA==", recent_blockhash: "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn", last_valid_block_height: 100 };
    for (const [said, ok, wants] of [
      [dirty, false, simulation],
      [{ ...dirty, ok: true }, true, { ...simulation, ok: true }],
      [{ ...dirty, error: new Error(RAW) }, false, simulation],
    ] as const) {
      const [store, receipts] = [memoryIntentStore(), memoryReceiptLog()];
      const simulate = async () => said as never;
      const kit = createKit({ policy, rpc, secret: SECRET, clock: () => T0, actions: [sending({ unsigned, chain: unsigned && "solana-devnet" })], evaluate: () => ({ ok: true, refusals: [] }), intents: store, receipts, simulate, simulateSolana: simulate });
      const p = await kit.prepare("test.send", { amount: "5" });
      assert.deepEqual([p.policy.ok, p.simulation], [ok, wants]);
      const [written] = await receipts.read();
      assert.deepEqual(written!.simulation, wants);
      for (const [where, what] of [["intent", p], ["record", await store.get(p.intent_id)], ["receipt", written]] as const) {
        const text = JSON.stringify(what);
        assert.ok(!text.includes("rpc.example") && !text.includes(KEY.slice(2, 40)), `${where}: ${text}`);
      }
    }
  });
}

test("a simulator's result is read once, and anything but ok: true is no success", async () => {
  for (const ok of ["true", 1, undefined]) {
    const kit = createKit({ policy, rpc, secret: SECRET, clock: () => T0, actions: [sendAction], simulate: async () => ({ ...okSim, ok }) as never });
    const p = await kit.prepare("test.send", { amount: "5" });
    assert.deepEqual([p.policy.refusals.map((r) => r.rule), p.simulation!.ok], [["simulation_failed"], false]);
  }
  for (const nothing of [undefined, null, "ok", true]) {
    const kit = createKit({ policy, rpc, secret: SECRET, clock: () => T0, actions: [sendAction], simulate: async () => nothing as never });
    const p = await kit.prepare("test.send", { amount: "5" });
    assert.deepEqual([p.policy.refusals.map((r) => r.rule), p.simulation], [["simulation_required"], null]);
  }
  let reads = 0;
  const kit = createKit({ policy, rpc, secret: SECRET, clock: () => T0, actions: [sendAction], simulate: async () => ({ ...okSim, get ok() { return reads++ > 0; } }) });
  assert.equal((await kit.prepare("test.send", { amount: "5" })).policy.ok, false);
  assert.equal(reads, 1);
});

test("a malformed policy network appears nowhere in what prepare and execute give, and a mainnet stays refused", async () => {
  const SAID = "https://rpc.example/v2/madeUpKey";
  const unsigned: UnsignedPayload = { kind: "evm_tx", chain: "base", chain_id: 8453, from: null, to: "0x000000000000000000000000000000000000dEaD", data: "0x", value: "1" };
  for (const [network, says] of [[SAID, "not one of fork, testnet, mainnet (a text)"], [{ url: SAID }, "not one of fork, testnet, mainnet (an object)"], ["Mainnet", "not one of fork, testnet, mainnet (a text)"], [undefined, "missing"]] as const) {
    const sent: UnsignedEvmTx[] = [];
    const [store, receipts] = [{ ...memoryIntentStore(), durable: true }, { ...memoryReceiptLog(), durable: true }];
    const kit = createKit({ policy: { ...policy, network } as unknown as SatoPolicy, rpc, secret: SECRET, clock: () => T0, actions: [sending({ unsigned, chain: "base" })], signer: { ...fakeSigner(sent), testOnly: false },
      evaluate: () => ({ ok: true, refusals: [] }), simulate: async () => okSim, intents: store, receipts });
    const p = await kit.prepare("test.send", { amount: "5" });
    assert.equal("policy_network" in p, false);
    const asked = await kit.prepare("test.send", { amount: "5" }, { request_id: "r1" });
    const message = `The payload is for a mainnet, or does not name a test chain, and the policy network is ${says}. Nothing was signed.`;
    await assert.rejects(kit.execute({ intent_id: p.intent_id }), (e: Error & { refusals?: unknown }) => {
      assert.deepEqual(e.refusals, [{ rule: "network_mainnet_not_enabled", limit: says, observed: "mainnet", message }]);
      assert.equal(e.message, `intent ${p.intent_id} was refused by the current policy at execute: network_mainnet_not_enabled (limit ${says}, observed mainnet)`);
      return true;
    });
    const all = JSON.stringify([p, asked, await store.get(p.intent_id), await store.get(asked.intent_id), await receipts.read(), await kit.outcome(p.intent_id)]);
    assert.ok(!all.includes("rpc.example") && !all.includes("Mainnet"), all);
    assert.equal(sent.length, 0);
  }
});

test("a request_id made under a malformed policy network belongs to that, and the error repeats no text of it", async () => {
  const live = { ...policy, network: "https://rpc.example/v2/madeUpKey" } as unknown as SatoPolicy;
  const kit = createKit({ policy: live, rpc, secret: SECRET, clock: () => T0, actions: [sendAction], signer: fakeSigner([]), evaluate: () => ({ ok: true, refusals: [] }), simulate: async () => okSim });
  const p = await kit.prepare("test.send", { amount: "5" }, { request_id: "r1" });
  assert.equal((await kit.prepare("test.send", { amount: "5" }, { request_id: "r1" })).intent_id, p.intent_id);
  live.network = "testnet";
  await assert.rejects(kit.prepare("test.send", { amount: "5" }, { request_id: "r1" }), (e: Error) => {
    assert.equal(e.name, "IdempotencyConflictError");
    assert.match(e.message, /was made under the policy network unknown; it is testnet now/);
    return !e.message.includes("rpc.example");
  });
});

test("a policy with a field missing is refused at prepare by its name, and at execute when it goes missing later", async () => {
  for (const field of ["max_usd_per_trade", "max_usd_per_day", "max_slippage_bps", "intent_ttl_s", "allow_chains", "allow_tokens"] as const) {
    const live = { ...policy } as Record<string, unknown>;
    const sent: UnsignedEvmTx[] = [];
    const kit = createKit({ policy: live as unknown as SatoPolicy, rpc, secret: SECRET, clock: () => T0, actions: [sending({ usd_value: 60 })], signer: fakeSigner(sent), simulate: async () => okSim });
    const p = await kit.prepare("test.send", { amount: "5" });
    assert.equal(p.policy.ok, true);
    delete live[field];
    const named = new RegExp(`unknown_verdict \\(limit ${field} must be .*, observed missing\\)`);
    await assert.rejects(kit.execute({ intent_id: p.intent_id }), named);
    // Without a lifetime there is no intent to give back, so prepare throws the refusal.
    if (field === "intent_ttl_s") await assert.rejects(kit.prepare("test.send", { amount: "5" }), named);
    else await assert.rejects(kit.execute({ intent_id: (await kit.prepare("test.send", { amount: "5" })).intent_id }), named);
    assert.equal(sent.length, 0);
  }
});

test("a payload for BNB Chain under an allow_chains that is no list is refused by name", async () => {
  const unsigned: UnsignedPayload = { kind: "evm_tx", chain: "bnb", chain_id: 56, from: null, to: "0x000000000000000000000000000000000000dEaD", data: "0x", value: "1" };
  const kit = createKit({ policy: { ...policy, allow_chains: undefined } as unknown as SatoPolicy, rpc, secret: SECRET, clock: () => T0, actions: [sending({ unsigned })],
    evaluate: () => ({ ok: true, refusals: [] }), simulate: async () => okSim });
  const p = await kit.prepare("test.send", { amount: "5" });
  assert.deepEqual([p.policy.ok, p.policy.refusals.map((r) => [r.rule, r.limit])], [false, [["chain_allowlist", "allow_chains must be a list"]]]);
});

const UNNAMED = { rule: "unknown_verdict", limit: "allowed", observed: "a refusal that names no rule", message: "The policy check listed a refusal that names no rule. The policy's unknown_verdict setting does not change that." };
const LIMIT = { rule: "max_usd_per_trade", limit: "0", observed: "1", message: "Trade over the per-trade limit." };
const LISTED: Array<[string, () => unknown, object[]]> = [
  ["a gap", () => ({ ok: false, refusals: new Array(1) }), [UNNAMED]],
  ["null, a text, a number, an empty object and a rule that is no text", () => ({ ok: false, refusals: [null, "no", 1, {}, { rule: 5 }] }), [UNNAMED, UNNAMED, UNNAMED, UNNAMED, UNNAMED]],
  ["null, with ok: true", () => ({ ok: true, refusals: [null] }), [UNNAMED]],
  ["null beside a real refusal", () => ({ ok: false, refusals: [LIMIT, null] }), [LIMIT, UNNAMED]],
  ["a rule and nothing else", () => ({ ok: false, refusals: [{ rule: "chain_allowlist" }] }), [{ rule: "chain_allowlist", limit: "not given", observed: "not given", message: "not given" }]],
  ["a number as the limit", () => ({ ok: false, refusals: [{ ...LIMIT, limit: 0 }] }), [LIMIT]],
  ["a refusal on the first two reads only", () => { let reads = 0; return { ok: false, get refusals() { return reads++ < 2 ? [LIMIT] : []; } }; }, [LIMIT]],
];
for (const [what, answer, refusals] of LISTED) {
  test(`an evaluator that lists ${what} refuses, at prepare and at execute`, async () => {
    const { kit, now, sent, receipts } = answering(YES);
    const allowed = await kit.prepare("test.send", { amount: "5" });
    now.answer = answer();
    const refused = await kit.prepare("test.send", { amount: "5" });
    assert.deepEqual(refused.policy, { ok: false, refusals });
    for (const [id, by] of [[refused.intent_id, "the policy pre-flight"], [allowed.intent_id, "the current policy at execute"]] as const) {
      now.answer = answer();
      await assert.rejects(kit.execute({ intent_id: id }), (e: Error & { refusals?: unknown }) => {
        const list = (refusals as Array<typeof LIMIT>).map((r) => `${r.rule} (limit ${r.limit}, observed ${r.observed})`).join("; ");
        assert.equal(e.message, `intent ${id} was refused by ${by}: ${list}`);
        assert.deepEqual(e.refusals, refusals);
        return true;
      });
    }
    assert.deepEqual([sent.length, (await receipts.read()).some((r) => r.status === "executed")], [0, false]);
  });
}

/** The send action with another USD value or payload. */
const sending = (over: { usd_value?: number; unsigned?: UnsignedPayload; chain?: "base" | "solana-devnet" }): PrepareAction<{ amount: string }> => ({
  ...sendAction,
  async build(input, ctx) {
    const built = await sendAction.build(input, ctx);
    return { ...built, unsigned: over.unsigned ?? built.unsigned, facts: { ...built.facts, usd_value: over.usd_value ?? 1, chain: over.chain ?? built.facts.chain } };
  },
});

/** A policy whose cap is a getter on its class, so a copy of its own fields does not have it. */
class CappedPolicy {
  constructor() {
    const { max_usd_per_trade: _cap, ...rest } = policy;
    Object.assign(this, rest);
  }
  get max_usd_per_trade() { return 10; }
}
const CHECKS: Array<[string, { evaluate?: EvaluatePreflight }]> = [
  ["the kit's own check", {}],
  ["an evaluator that wraps it", { evaluate: (p, facts) => { const v = evaluatePreflight(p, facts); return { ok: v.ok, refusals: v.refusals }; } }],
];
for (const [who, check] of CHECKS) {
  test(`a cap that is a getter on the policy's class still refuses: ${who}`, async () => {
    const sent: UnsignedEvmTx[] = [];
    const kit = createKit({ policy: new CappedPolicy() as unknown as SatoPolicy, rpc, secret: SECRET, clock: () => T0, actions: [sending({ usd_value: 60 })],
      signer: fakeSigner(sent), simulate: async () => okSim, ...check });
    const p = await kit.prepare("test.send", { amount: "5" });
    assert.deepEqual([p.policy.ok, p.policy.refusals.map((r) => [r.rule, r.limit, r.observed])], [false, [["max_usd_per_trade", "10", "60"]]]);
    await assert.rejects(kit.execute({ intent_id: p.intent_id }), /max_usd_per_trade/);
    assert.equal(sent.length, 0);
  });
}

test("typed data: ok: false with only simulation_required is allowed at prepare, and refused once another rule is listed", async () => {
  const unsigned: UnsignedPayload = {
    kind: "typed_data", chain: "base-sepolia", chain_id: 84532, signer: "0x0000000000000000000000000000000000000001", domain: { name: "x", chainId: 84532 },
    types: { Note: [{ name: "n", type: "uint256" }] }, primaryType: "Note", message: { n: "1" }, submit: null,
  };
  const NOT_SIMULATED = { rule: "simulation_required", limit: "simulated", observed: "not simulated", message: "Not simulated." };
  let refusals: object[] = [NOT_SIMULATED];
  const kit = createKit({ policy, rpc, secret: SECRET, clock: () => T0, actions: [sending({ unsigned })], evaluate: () => ({ ok: false, refusals }) as never });
  assert.deepEqual((await kit.prepare("test.send", { amount: "5" })).policy, { ok: true, refusals: [] });
  refusals = [NOT_SIMULATED, LIMIT];
  assert.deepEqual((await kit.prepare("test.send", { amount: "5" })).policy, { ok: false, refusals: [LIMIT] });
});

test("no signer -> execute rejected; unknown ids name themselves", async () => {
  const kit = createKit({ policy, rpc, actions: [sendAction, readAction], evaluate: () => ({ ok: true, refusals: [] }), simulate: async () => okSim });
  const p = await kit.prepare("test.send", { amount: "5" });
  await assert.rejects(kit.execute({ intent_id: p.intent_id }), /no signer/);
  await assert.rejects(kit.execute({ intent_id: "si_" + "A".repeat(43) }), /unknown intent_id/);
  await assert.rejects(kit.prepare("nope.x", {}), /unknown action "nope\.x"/);
  await assert.rejects(kit.read("nope.y", {}), /unknown action "nope\.y"/);
});

test("read runs only passive actions; describe adds approval hints; search matches id/title", async () => {
  const { kit } = setup();
  assert.deepEqual(await kit.read("test.read", { x: 2 }), { y: 4 });
  await assert.rejects(kit.read("test.send", {}), /not read-only/);
  const d = kit.describe("test.send") as unknown as { approval_hints: { destructiveHint: boolean; requiresUserInteraction: boolean } };
  assert.equal(d.approval_hints.destructiveHint, true);
  assert.equal(d.approval_hints.requiresUserInteraction, true);
  assert.deepEqual(kit.search("transfer").map((x) => x.id), ["test.send"]);
  assert.deepEqual(kit.search("test.read").map((x) => x.id), ["test.read"]);
});

test("failed send writes a failed receipt and the intent stays consumed", async () => {
  const sent: UnsignedEvmTx[] = [];
  const receipts = memoryReceiptLog();
  const kit = createKit({ policy, rpc, secret: SECRET, actions: [sendAction], signer: fakeSigner(sent, true), receipts,
    evaluate: () => ({ ok: true, refusals: [] }), simulate: async () => okSim });
  const p = await kit.prepare("test.send", { amount: "5" });
  await assert.rejects(kit.execute({ intent_id: p.intent_id }), /rpc down/);
  await assert.rejects(kit.execute({ intent_id: p.intent_id }), /already used/);
  assert.deepEqual((await receipts.read()).map((x) => x.status), ["prepared", "failed"]);
});
