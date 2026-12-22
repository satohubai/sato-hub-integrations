// The chain a payload names, against the chain its action reports, for every
// chain the kit knows; and payloads of a kind the kit has no rules for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EVM_CHAIN_IDS } from "../src/actions/_util.js";
import { computeIntentId, memoryIntentStore, newNonce, paramsDigest } from "../src/intent/index.js";
import { createKit } from "../src/kit.js";
import { chainMismatchRefusal } from "../src/policy/payload-network.js";
import { memoryReceiptLog } from "../src/receipts/index.js";
import type { UnsignedPayload } from "../src/spec/index.js";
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
  const kit = createKit({
    policy: { ...policy, network: "mainnet", allow_chains: chain === "bnb" ? ["bnb"] : [] }, rpc, secret: SECRET, clock: () => T0,
    signer: o.signer ?? stubSigner(sent), actions: [act], intents, receipts,
    simulate: async () => okSim, simulateSolana: async () => okSim, ...(o.evaluate ? { evaluate: o.evaluate } : {}),
  });
  return { kit, sent, intents, receipts };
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

test("a chain the kit does not know, on either side, is not compared: as before", async () => {
  for (const [reported, u] of [["gnosis", evm("gnosis", 100)], ["base", evm("gnosis", 100)], ["gnosis", evm("base", 8453)]] as Array<[string, UnsignedPayload]>) {
    assert.equal(chainMismatchRefusal(reported, u), null);
    const t = own(u, reported);
    await t.kit.execute({ intent_id: (await t.kit.prepare("test.own", {})).intent_id });
    assert.deepEqual(t.sent.length, 1);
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
