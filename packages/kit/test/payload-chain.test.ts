// The chain a payload names, against the chain its action reports, for every
// chain the kit knows; and payloads of a kind the kit has no rules for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EVM_CHAIN_IDS } from "../src/actions/_util.js";
import { computeIntentId, memoryIntentStore, newNonce, paramsDigest } from "../src/intent/index.js";
import { createKit } from "../src/kit.js";
import { chainMismatchRefusal } from "../src/policy/payload-network.js";
import { memoryReceiptLog } from "../src/receipts/index.js";
import type { SatoPolicy, UnsignedPayload } from "../src/spec/index.js";
import type { AnySigner, EvaluatePreflight, IntentStore, PrepareAction, Signer } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, policy, rpc } from "./kit-fixtures.js";
import { evmTx, note, solanaTx, OTHER_SOL } from "./signer-conformance.js";
import { stubSigner, thrown } from "./spend-fixtures.js";

const evm = (chain: string, chain_id: number) => evmTx(null, { chain: chain as never, chain_id });
const x402 = (network: string): UnsignedPayload =>
  ({ kind: "x402_payment", network, resource: "https://shop.example/x", pay_to: "0x000000000000000000000000000000000000dEaD", asset: "0x000000000000000000000000000000000000dEaD", amount: "1" });

function own(unsigned: unknown, chain: string, o: { evaluate?: EvaluatePreflight; signer?: AnySigner } = {}) {
  const sent: string[] = [];
  const intents = memoryIntentStore();
  const receipts = memoryReceiptLog();
  const act: PrepareAction<object> = {
    descriptor: descriptor("test.own", ["sign", "broadcast"]),
    async build() {
      return { params: {}, unsigned: unsigned as UnsignedPayload, facts: { action: "test.own", chain: chain as never, network: "mainnet", usd_value: 1, usd_spent_today: 0 }, summary: "Own", fee_disclosure: null };
    },
  };
  const live: SatoPolicy = { ...policy, network: "mainnet", allow_chains: chain === "bnb" ? ["bnb"] : [] };
  const kit = createKit({
    policy: live, rpc, secret: SECRET, clock: () => T0,
    signer: o.signer ?? stubSigner(sent), actions: [act], intents, receipts,
    simulate: async () => okSim, simulateSolana: async () => okSim, ...(o.evaluate ? { evaluate: o.evaluate } : {}),
  });
  return { kit, sent, intents, receipts, policy: live };
}

/** The same intent as a kit without this check would have stored it: allowed, under a valid id. */
async function storedAllowed(intents: IntentStore, id: string, unsigned?: unknown): Promise<string> {
  const r = (await intents.get(id))!;
  const verdict = { ok: true, refusals: [] };
  const params = { ...(r.params as object), verdict, ...(unsigned === undefined ? {} : { unsigned }) };
  const params_digest = paramsDigest(params);
  const nonce = newNonce();
  const intent_id = computeIntentId(SECRET, { action: r.intent.action, params_digest, expires_at: r.intent.expires_at, nonce });
  await intents.put({ ...r, ...(unsigned === undefined ? {} : { unsigned: unsigned as UnsignedPayload }), intent: { ...r.intent, intent_id, policy: verdict, ...(unsigned === undefined ? {} : { unsigned: unsigned as UnsignedPayload }) }, params, params_digest, nonce });
  return intent_id;
}

async function refusedBothTimes(unsigned: UnsignedPayload, chain: string, message: RegExp, evaluate?: EvaluatePreflight): Promise<void> {
  const what = `${JSON.stringify(unsigned)} reported as ${chain}`;
  const t = own(unsigned, chain, { evaluate });
  const p = await t.kit.prepare("test.own", {});
  assert.equal(p.policy.ok, false, what);
  assert.ok(p.policy.refusals.some((r) => r.rule === "chain_allowlist" && message.test(r.message)), `${what}: ${JSON.stringify(p.policy.refusals)}`);
  for (const intent_id of [p.intent_id, await storedAllowed(t.intents, p.intent_id)]) {
    const e = await thrown<{ refusals?: Array<{ rule: string }> }>(t.kit.execute({ intent_id }));
    if (unsigned.kind !== "x402_payment") assert.ok(e.refusals?.some((r) => r.rule === "chain_allowlist"), `${what}: ${e.message}`);
    assert.equal(await t.intents.consumed!(intent_id), false, what);
  }
  assert.deepEqual(t.sent, [], what);
}

const CHAINS = Object.entries(EVM_CHAIN_IDS);

test("a payload for one known chain is refused when the action reports another, for every pair", async () => {
  for (const [payload, id] of CHAINS) {
    for (const [reported] of CHAINS) {
      const r = chainMismatchRefusal(reported, evm(payload, id));
      if (reported === payload) assert.equal(r, null, `${payload}/${reported}`);
      else assert.deepEqual([r?.rule, r?.limit, r?.observed], ["chain_allowlist", payload, reported]);
    }
  }
});

test("refused at prepare and at execute, for every payload kind, and a custom evaluate cannot drop it", async () => {
  const allOk: EvaluatePreflight = () => ({ ok: true, refusals: [] });
  const base = note("0x000000000000000000000000000000000000dEaD");
  const cases: Array<[UnsignedPayload, string]> = [
    [evm("polygon", 137), "base"],
    [evm("base-sepolia", 84532), "base"],
    [{ ...base, chain: "polygon", chain_id: 137, domain: { name: "x", chainId: 137 } } as UnsignedPayload, "base"],
    [solanaTx(OTHER_SOL), "solana"],
    [solanaTx(OTHER_SOL, 1n, { chain: "solana" }), "base"],
    [x402("eip155:137"), "base"],
  ];
  for (const [u, chain] of cases) {
    for (const evaluate of [undefined, allOk]) await refusedBothTimes(u, chain, /The payload is for .*, and the action reports the chain/, evaluate);
  }
});

test("a payload that names two known chains is refused whichever one is reported", async () => {
  const base = note("0x000000000000000000000000000000000000dEaD");
  for (const chain of ["base", "polygon"]) {
    for (const u of [evm("base", 137), { ...base, chain: "base", chain_id: 8453, domain: { name: "x", chainId: 137 } } as UnsignedPayload]) {
      await refusedBothTimes(u, chain, /names more than one chain/);
    }
  }
});

test("two spellings of one chain agree, and a local fork keeps the forked chain's name", () => {
  for (const [reported, u] of [
    ["base", x402("eip155:8453")], ["base", x402("base")], ["BASE", evm("base", 8453)], ["eip155:8453", evm("base", 8453)],
    ["base-sepolia", x402("eip155:84532")], ["solana-devnet", solanaTx(OTHER_SOL)],
    ["base", evm("base", 31337)], ["base-sepolia", evm("base-sepolia", 31337)],
  ] as Array<[string, UnsignedPayload]>) assert.equal(chainMismatchRefusal(reported, u), null, `${reported}: ${JSON.stringify(u)}`);
  assert.equal(chainMismatchRefusal("polygon", evm("base", 31337))?.observed, "polygon", "the fork's name is still compared");
});

test("a known chain reported for a payload that names one the kit does not know is refused, by name or by id", async () => {
  const data = note("0x000000000000000000000000000000000000dEaD");
  const typed = (chain: string, chain_id: number, chainId: unknown) => ({ ...data, chain, chain_id, domain: { name: "x", chainId } }) as UnsignedPayload;
  const cases: Array<[string, UnsignedPayload, RegExp]> = [
    ["base", evm("gnosis", 100), /names gnosis, .*reports the chain base/],
    ["base", evm("base", 43114), /names chain id 43114, .*reports the chain base/],
    ["base", evm("gnosis", 8453), /names gnosis, /],
    ["bnb", evm("gnosis", 100), /names gnosis, .*reports the chain BNB Chain/],
    ["base", evm("gnosis", 31337), /names gnosis, /],
    ["base", typed("base", 8453, 43114), /names chain id 43114, /],
    ["base", typed("base", 8453, "0x64"), /names chain id 0x64, /],
    ["base", typed("base", 43114, 8453), /names chain id 43114, /],
    ["solana-devnet", solanaTx(OTHER_SOL, 1n, { chain: "eclipse" as never }), /names eclipse, /],
    ["base", x402("eip155:100"), /names eip155:100, /],
  ];
  const allOk: EvaluatePreflight = () => ({ ok: true, refusals: [] });
  for (const [reported, u, message] of cases) {
    for (const evaluate of [undefined, allOk]) await refusedBothTimes(u, reported, message, evaluate);
  }
  assert.ok(chainMismatchRefusal("base", evm("x".repeat(500), 8453))!.message.length < 400, "a long name is cut");
});

test("an unknown chain reported as itself, a local fork, and typed data with no chain id keep working", async () => {
  const data = note("0x0000000000000000000000000000000000000001");
  const unbound = { ...data, chain: "base", chain_id: 8453, domain: { name: "x" } } as UnsignedPayload;
  const { chain_id: _id, ...none } = unbound as unknown as Record<string, unknown>;
  const passes: Array<[string, UnsignedPayload]> = [
    ["gnosis", evm("gnosis", 100)], ["base", evm("base", 31337)], ["base", unbound], ["base", none as unknown as UnsignedPayload],
    // The report is what the kit does not know: there is nothing to hold the payload to.
    ["gnosis", evm("base", 8453)],
  ];
  for (const [reported, u] of passes) {
    assert.equal(chainMismatchRefusal(reported, u), null, `${reported}: ${JSON.stringify(u)}`);
    const t = own(u, reported);
    const r = await t.kit.execute({ intent_id: (await t.kit.prepare("test.own", {})).intent_id });
    assert.equal(r.status, "executed");
  }
  assert.equal(chainMismatchRefusal("base", x402("eip155:31337")), null, "a fork written as a network id names no chain either");
});

test("a payload whose chain is a URL: the refusal comes back without it, at prepare and at execute", async () => {
  const SAID = "https://u.example/madeUpKey"; // short, so cutting it alone does not hide the key
  const cases: Array<[what: string, unsigned: UnsignedPayload, reported: string, message: RegExp]> = [
    ["the chain is a URL", evm(SAID, 8453), "base", /^The payload names .* which is not a chain the kit knows, and the action reports the chain base\./],
    ["the chain id is a URL", evm("base", SAID as never), "base", /^The payload names chain id .* which is not a chain the kit knows/],
    ["the x402 network is a URL", x402(SAID), "base", /^The payload names .* which is not a chain the kit knows/],
    ["BNB Chain and a URL", evm(SAID, 56), "bnb", /^The payload names more than one chain: BNB Chain \(bnb\) and /],
    ["BNB Chain, and the action reports a URL", evm("bnb", 56), SAID, /^The payload is for BNB Chain \(bnb\), and the action reports the chain /],
  ];
  for (const [what, unsigned, reported, message] of cases) {
    const t = own(unsigned, reported);
    if (reported === SAID) t.policy.allow_chains = ["bnb", SAID];
    const p = await t.kit.prepare("test.own", {});
    assert.ok(p.policy.refusals.some((r) => r.rule === "chain_allowlist" && message.test(r.message)), `${what}: ${JSON.stringify(p.policy.refusals)}`);
    const e = await thrown<{ refusals?: unknown[] }>(t.kit.execute({ intent_id: await storedAllowed(t.intents, p.intent_id) }));
    for (const said of [p.policy, e.refusals ?? [], e.message]) {
      const text = JSON.stringify(said);
      assert.ok(!text.includes("u.example") && !text.includes("madeUpKey"), `${what}: ${text}`);
    }
    assert.deepEqual(t.sent, [], what);
  }
});

// ── payload kinds ───────────────────────────────────────────────────────────

test("a payload kind the kit has no rules for is refused before anything is stored, reserved or signed", async () => {
  const reached: unknown[] = [];
  // A custom signer that sends whatever it is handed.
  const anything: Signer = {
    kind: "ows",
    async address() { return "0x0000000000000000000000000000000000000001"; },
    async sendTransaction(t) { reached.push(t); return { tx_hash: `0x${"1".repeat(64)}` }; },
    async signTypedData(t) { reached.push(t); return `0x${"1".repeat(130)}`; },
    testOnly: true,
  };
  const like = { chain: "base", chain_id: 56, from: null, to: "0x000000000000000000000000000000000000dEaD", data: "0x", value: "1" };
  for (const unsigned of [{ ...like, kind: "evm" }, { ...like, kind: "EVM_TX" }, { ...like, kind: "toString" }, { ...like, kind: null }, like, null, undefined, "evm_tx"]) {
    const t = own(unsigned, "base", { signer: anything });
    const e = await thrown(t.kit.prepare("test.own", {}));
    assert.match(e.message, /action "test\.own" was refused at prepare: the kit has no rules for .*Kinds it knows: evm_tx, solana_tx, typed_data, x402_payment\. Nothing was stored or signed/, JSON.stringify(unsigned));
    assert.deepEqual(await t.receipts.read(), []);
  }
  // Stored as allowed by a kit without the check.
  const t = own(evm("base", 8453), "base", { signer: anything });
  const id = await storedAllowed(t.intents, (await t.kit.prepare("test.own", {})).intent_id, { ...like, kind: "evm" });
  assert.match((await thrown(t.kit.execute({ intent_id: id }))).message, /was refused at execute: the kit has no rules for the payload kind "evm".*Nothing was signed/);
  assert.equal(await t.intents.consumed!(id), false);
  assert.deepEqual(reached, []);
});
