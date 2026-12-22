// A signer, an approval callback, a hook and a store each get the payload as an
// object they can edit. An edit must change neither what is signed nor what the
// return, the receipt and the Safe service are held to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { hashTypedData, recoverTypedDataAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createKit } from "../src/kit.js";
import { memoryIntentStore } from "../src/intent/index.js";
import { humanApprove, solanaLocalSigner } from "../src/signers/index.js";
import { compileUnsignedLegacyTx, fromBase64, splitTransaction, systemTransferIx, toBase64 } from "../src/solana/codec.js";
import type { UnsignedEvmTx, UnsignedPayload, UnsignedSolanaTx } from "../src/spec/index.js";
import type { IntentRecord, IntentStore, PrepareAction, Signer, SolanaSigner, TypedDataInput } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, policy, rpc } from "./kit-fixtures.js";
import { OTHER_EVM, OTHER_SOL, evmTx, firstSignature, kitWith, note, solanaTx, uncertain } from "./signer-conformance.js";
import { ADDR, SOL_SIG, TX_HASH, TYPED_SIG, inTemp, spendKit, STORE_KINDS, stubSigner, thrown } from "./spend-fixtures.js";

const NEWER_BLOCKHASH = "9sHcv6xwn9YkB8nxTUGKDwPwNnmqVp5oAXxU8Fdkm4J6";

/** Rebuilds the same transfer on a newer blockhash, in the object it was given. */
function refresh(tx: UnsignedSolanaTx): void {
  tx.recent_blockhash = NEWER_BLOCKHASH;
  tx.transaction_base64 = toBase64(compileUnsignedLegacyTx(tx.fee_payer, NEWER_BLOCKHASH, [systemTransferIx(tx.fee_payer, OTHER_SOL, 1n)]));
}
const execute = async (kit: ReturnType<typeof createKit>, id = "test.conform") => kit.execute({ intent_id: (await kit.prepare(id, {})).intent_id });

// ── signers ─────────────────────────────────────────────────────────────────────

test("sign-only Solana: a signer that refreshes the blockhash in place does not change what the kit sends", () => inTemp(async (dir) => {
  const local = solanaLocalSigner({ generate: true });
  const account = await local.publicKey();
  const sent: string[] = [];
  const signer: SolanaSigner = {
    kind: "solana-local",
    async signSolanaTransaction(tx) { refresh(tx); return local.signSolanaTransaction(tx); },
  };
  const e = await uncertain(kitWith(dir, signer, solanaTx(account), { solanaRpc: () => ({ async request(m, params) { sent.push(m); return firstSignature(params[0] as string); } }) }), "refreshed in place");
  assert.match(e.message, /a different transaction from the one requested/);
  assert.deepEqual(sent, []);
}));

test("Solana: a sending signer that edits the payload is held to the transaction the kit asked for", () => inTemp(async (dir) => {
  const local = solanaLocalSigner({ generate: true });
  const account = await local.publicKey();
  const signer: SolanaSigner = {
    kind: "solana-local",
    signerDescription: { families: { solana: { account: async () => account, operations: { send_transaction: "signer" } } } },
    async sendSolanaTransaction(tx) { refresh(tx); return { signature: (await local.signSolanaTransaction(tx)).signature }; },
  };
  const e = await uncertain(kitWith(dir, signer, solanaTx(account)), "sent an edited transaction");
  assert.match(e.message, /not the fee payer's signature of the requested transaction/);
}));

test("typed data: a signer that edits the domain, the types or the message is held to what the kit asked for", () => inTemp(async (dir) => {
  const key = privateKeyToAccount(generatePrivateKey());
  const edits: Record<string, (td: TypedDataInput) => void> = {
    domain: (td) => { (td.domain as { chainId: number }).chainId = 8453; },
    types: (td) => { (td.types as unknown as Record<string, Array<{ type: string }>>).Note![0]!.type = "uint8"; },
    message: (td) => { (td.message as { n: string }).n = "999"; },
  };
  for (const [what, edit] of Object.entries(edits)) {
    const signer: Signer = {
      kind: "ows",
      signerDescription: { families: { evm: { account_is_key: true } } },
      address: async () => key.address,
      sendTransaction: async () => assert.fail("not used"),
      async signTypedData(td) { edit(td); return key.signTypedData(td as never); },
    };
    const e = await uncertain(kitWith(join(dir, what), signer, note(key.address)), what);
    assert.match(e.message, /signature of the requested typed data/, what);
  }
}));

test("the receipt names the chain the kit asked for, whatever the signer does to its copy", () => inTemp(async (dir) => {
  const seen: unknown[] = [];
  const edit = (tx: { chain: string }) => { seen.push(tx); tx.chain = "somewhere"; };
  const signer = {
    kind: "ows",
    address: async () => ADDR,
    async sendTransaction(tx: UnsignedEvmTx) { edit(tx); return { tx_hash: TX_HASH }; },
    signTypedData: async () => TYPED_SIG,
    async sendSolanaTransaction(tx: UnsignedSolanaTx) { edit(tx); return { signature: SOL_SIG }; },
  } as Signer;
  for (const u of [evmTx(null), solanaTx(OTHER_SOL)]) {
    const r = await execute(kitWith(join(dir, u.kind), signer, u));
    assert.deepEqual([r.status, r.chain], ["executed", (u as { chain: string }).chain]);
  }
  assert.equal(seen.length, 2);
}));

test("a Safe proposal is posted as the kit built it, whatever the signer does to its copy", () => inTemp(async (dir) => {
  const posted: Array<Record<string, unknown>> = [];
  const signer = stubSigner([], {
    async signTypedData(td) { Object.assign(td.message as object, { value: "999999", nonce: "8" }); return TYPED_SIG; },
  });
  const kit = spendKit(STORE_KINDS["file store"]!(dir), signer, {
    fetch: (async (_url: string, init?: RequestInit) => { posted.push(JSON.parse(String(init?.body))); return new Response("{}", { status: 201 }); }) as typeof fetch,
  });
  const { intent_id } = await kit.prepare("test.spend_safe", { n: 1 });
  assert.equal((await kit.execute({ intent_id })).status, "executed");
  assert.deepEqual(posted.map((p) => [String(p.value), String(p.nonce)]), [["1000", "7"]]);
}));

// ── human approval ──────────────────────────────────────────────────────────────

test("human-approve: an edit in the callback, at once or later, changes nothing that is signed", async () => {
  const signed: unknown[] = [];
  const later = () => new Promise((r) => setTimeout(r, 5));
  const inner = {
    kind: "ows",
    address: async () => ADDR,
    async sendTransaction(tx: UnsignedEvmTx) { await later(); signed.push(structuredClone(tx)); return { tx_hash: TX_HASH }; },
    async signTypedData(td: TypedDataInput) { await later(); signed.push(structuredClone(td)); return TYPED_SIG; },
    async signSolanaTransaction(tx: UnsignedSolanaTx) { await later(); signed.push(structuredClone(tx)); return { transaction_base64: "", signature: SOL_SIG }; },
    async sendSolanaTransaction(tx: UnsignedSolanaTx) { await later(); signed.push(structuredClone(tx)); return { signature: SOL_SIG }; },
  } as Signer;
  const spoil = (o: Record<string, unknown>): void => {
    for (const k of Object.keys(o)) typeof o[k] === "object" && o[k] !== null ? spoil(o[k] as Record<string, unknown>) : (o[k] = "edited");
  };
  const { kind: _k, chain: _c, chain_id: _i, signer: _s, submit: _u, ...td } = note(ADDR);
  const cases = [["sendTransaction", evmTx(ADDR)], ["signTypedData", td], ["signSolanaTransaction", solanaTx(OTHER_SOL)], ["sendSolanaTransaction", solanaTx(OTHER_SOL)]] as const;
  for (const when of ["in the callback", "after it answered"]) {
    for (const [method, payload] of cases) {
      signed.length = 0;
      const s = humanApprove(inner, async (summary) => {
        const shown = (summary.kind === "typed_data" ? summary.typed_data : summary.tx) as unknown as Record<string, unknown>;
        assert.deepEqual(shown, payload, "the person is shown the payload itself");
        if (when === "in the callback") spoil(shown);
        else setTimeout(() => spoil(shown), 0);
        return true;
      }) as unknown as Record<string, (x: unknown) => Promise<unknown>>;
      await s[method]!(structuredClone(payload));
      assert.deepEqual(signed, [payload], `${method}, edited ${when}`);
    }
  }
});

test("human-approve: what the caller does to the payload while a person decides does not change what is signed", async () => {
  const signed: UnsignedEvmTx[] = [];
  const mine = evmTx(ADDR);
  const inner = stubSigner([], { async sendTransaction(tx) { signed.push(tx); return { tx_hash: TX_HASH }; } });
  const s = humanApprove(inner, async () => { mine.to = OTHER_EVM; return true; });
  await s.sendTransaction(mine);
  assert.equal(signed[0]!.to, evmTx(ADDR).to);
});

test("human-approve: bigint and byte values reach the callback and the inner signer unchanged", async () => {
  const key = privateKeyToAccount(generatePrivateKey());
  const td: TypedDataInput = {
    domain: { name: "x", chainId: 84532n as never }, types: { Blob: [{ name: "n", type: "uint256" }, { name: "b", type: "bytes" }] },
    primaryType: "Blob", message: { n: 2n ** 200n, b: Uint8Array.of(1, 2, 255) },
  };
  const inner = stubSigner([], { async signTypedData(x) {
    assert.deepEqual(x, td);
    // viem reads bytes as hex here; the point is that they arrived as bytes.
    return key.sign({ hash: hashTypedData({ ...x, message: { ...x.message as object, b: "0x0102ff" } } as never) });
  } });
  let shown: unknown;
  const signature = await humanApprove(inner, async (s) => { shown = (s as { typed_data: unknown }).typed_data; return true; }).signTypedData(td);
  assert.deepEqual(shown, td);
  assert.equal(await recoverTypedDataAddress({ ...td, message: { ...td.message as object, b: "0x0102ff" }, signature } as never), key.address);
});

test("human-approve through execute: an edited approval still signs, and records, the prepared payload", () => inTemp(async (dir) => {
  const sent: string[] = [];
  const inner = stubSigner([], { async sendTransaction(tx) { sent.push(tx.to); return { tx_hash: TX_HASH }; } });
  const signer = humanApprove(inner, async (s) => { (s as { tx: UnsignedEvmTx }).tx.to = OTHER_EVM; return true; });
  assert.equal((await execute(kitWith(dir, signer, evmTx(null)))).status, "executed");
  assert.deepEqual(sent, [evmTx(null).to]);
}));

// ── hooks, actions and stores ───────────────────────────────────────────────────

/** A kit with one action that returns `unsigned` itself, and whichever hooks a test sets. */
function hooked(unsigned: UnsignedPayload, o: Partial<Parameters<typeof createKit>[0]> = {}) {
  const act: PrepareAction<object> = {
    descriptor: descriptor("test.conform", ["sign", "broadcast"]),
    async build() {
      return { params: {}, unsigned, facts: { action: "test.conform", chain: (unsigned as { chain: string }).chain as never, network: "testnet", usd_value: 1, usd_spent_today: 0 }, summary: "Conform", fee_disclosure: null };
    },
  };
  return createKit({
    policy: { ...policy, network: "testnet" }, rpc, secret: SECRET, clock: () => T0, signer: stubSigner([]), actions: [act],
    simulate: async () => okSim, simulateSolana: async () => okSim, ...o,
  });
}

test("a simulation hook that edits its transaction does not change the intent", async () => {
  const evm = evmTx(null);
  const sol = solanaTx(OTHER_SOL);
  const kits = [
    [hooked(evm, { simulate: async (tx) => { tx.to = OTHER_EVM; return okSim; } }), evmTx(null)],
    [hooked(sol, { simulateSolana: async (tx) => { refresh(tx); return okSim; } }), solanaTx(OTHER_SOL)],
  ] as const;
  for (const [kit, asked] of kits) assert.deepEqual((await kit.prepare("test.conform", {})).unsigned, asked);
});

test("an action that edits its payload after build does not change the intent", async () => {
  const kept = evmTx(null);
  const kit = hooked(kept, { simulate: async (tx) => { assert.equal(tx.to, evmTx(null).to); kept.to = OTHER_EVM; return okSim; } });
  assert.deepEqual((await kit.prepare("test.conform", {})).unsigned, evmTx(null));
});

test("an evaluate hook cannot edit the simulation result or the facts the kit goes on to use", async () => {
  const kit = hooked(evmTx(null), {
    simulate: async () => ({ ...okSim, ok: false, error: "reverted" }),
    evaluate: (_p, facts) => { Object.assign(facts.simulation!, { ok: true, error: null }); facts.chain = "base"; return { ok: true, refusals: [] }; },
  });
  const p = await kit.prepare("test.conform", {});
  assert.deepEqual(p.policy.refusals.map((r) => r.rule), ["simulation_failed"]);
  assert.equal(p.simulation?.ok, false);
});

test("a store that hands out its own live record cannot change a payload once execute has checked it", async () => {
  let live: IntentRecord | undefined;
  const inner = memoryIntentStore();
  const intents: IntentStore = {
    async put(r) { live = structuredClone(r); await inner.put(r); },
    get: async () => live ?? null,
    consume: async (id) => ((await inner.consume(id)) ? live! : null),
  };
  const sent: string[] = [];
  const signer = stubSigner([], {
    // Asked for after the intent was checked and reserved, and before the payload is handed over.
    async address() { (live!.unsigned as UnsignedEvmTx).to = OTHER_EVM; return ADDR; },
    async sendTransaction(tx) { sent.push(tx.to); return { tx_hash: TX_HASH }; },
  });
  assert.equal((await execute(hooked(evmTx(ADDR), { intents, signer }))).status, "executed");
  assert.deepEqual(sent, [evmTx(ADDR).to]);
});

test("a payload that cannot be copied is refused before anything is signed", async () => {
  const signer = humanApprove(stubSigner([], { sendTransaction: async () => assert.fail("must not be reached") }), async () => assert.fail("must not be asked"));
  const e = await thrown<{ notSent?: boolean }>(signer.sendTransaction({ ...evmTx(null), extra: () => 1 } as UnsignedEvmTx));
  assert.equal(e.notSent, true);
});

test("the fixtures here are what they say: a refreshed transaction is another message for the same account", () => {
  const before = solanaTx(OTHER_SOL);
  const after = structuredClone(before);
  refresh(after);
  const [a, b] = [before, after].map((t) => splitTransaction(fromBase64(t.transaction_base64))!);
  assert.deepEqual(a!.signers, b!.signers);
  assert.notDeepEqual(a!.message, b!.message);
});
