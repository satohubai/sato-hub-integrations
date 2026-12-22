import { test } from "node:test";
import assert from "node:assert/strict";
import { createKit } from "../src/kit.js";
import { memoryIntentStore } from "../src/intent/index.js";
import { memoryReceiptLog } from "../src/receipts/index.js";
import { evaluatePreflight } from "../src/policy/index.js";
import type { EvaluatePreflight, IntentRecord, IntentStore, PrepareAction } from "../src/types.js";
import type { SatoPolicy, UnsignedEvmTx, UnsignedPayload } from "../src/spec/index.js";
import { SECRET, T0, fakeEvaluator, fakeSigner, okSim, policy, readAction, rpc, sendAction } from "./kit-fixtures.js";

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
const sending = (over: { usd_value?: number; unsigned?: UnsignedPayload }): PrepareAction<{ amount: string }> => ({
  ...sendAction,
  async build(input, ctx) {
    const built = await sendAction.build(input, ctx);
    return { ...built, unsigned: over.unsigned ?? built.unsigned, facts: { ...built.facts, usd_value: over.usd_value ?? 1 } };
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
