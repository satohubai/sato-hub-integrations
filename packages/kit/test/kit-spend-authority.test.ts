// One spending authority in the library (design 08 §6, slices 2 and 3).
// Offline: signer stubs that hold no key, a fixed clock, temp directories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKit } from "../src/kit.js";
import { fileIntentStore } from "../src/intent/index.js";
import { fileReceiptLog } from "../src/receipts/index.js";
import { humanApprove } from "../src/signers/index.js";
import type { SatoPolicy, UnsignedPayload, UnsignedSolanaTx, UnsignedTypedData } from "../src/spec/index.js";
import type { PrepareAction, Signer } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, policy, rpc, tx } from "./kit-fixtures.js";

const ADDR = "0x0000000000000000000000000000000000000001" as const;
const capped: SatoPolicy = { ...policy, max_usd_per_day: 100 };

const solTx: UnsignedSolanaTx = {
  kind: "solana_tx", chain: "solana-devnet", fee_payer: "11111111111111111111111111111111",
  transaction_base64: "AA==", recent_blockhash: "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn", last_valid_block_height: 100,
};
const typedTx: UnsignedTypedData = {
  kind: "typed_data", chain: "base-sepolia", chain_id: 84532, signer: ADDR,
  domain: { chainId: 84532 }, types: { Note: [{ name: "n", type: "uint256" }] }, primaryType: "Note", message: { n: "1" }, submit: null,
};

/** A Safe proposal whose signature is POSTed to the Safe Transaction Service after signing. */
const safeTypedTx: UnsignedTypedData = {
  kind: "typed_data", chain: "base-sepolia", chain_id: 84532, signer: ADDR,
  domain: { chainId: 84532, verifyingContract: "0x1111111111111111111111111111111111111111" },
  types: {
    SafeTx: [
      { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" },
      { name: "operation", type: "uint8" }, { name: "safeTxGas", type: "uint256" }, { name: "baseGas", type: "uint256" },
      { name: "gasPrice", type: "uint256" }, { name: "gasToken", type: "address" }, { name: "refundReceiver", type: "address" },
      { name: "nonce", type: "uint256" },
    ],
  },
  primaryType: "SafeTx",
  message: {
    to: "0x000000000000000000000000000000000000dEaD", value: "1000", data: "0x", operation: 0, safeTxGas: "0", baseGas: "0",
    gasPrice: "0", gasToken: "0x0000000000000000000000000000000000000000", refundReceiver: "0x0000000000000000000000000000000000000000", nonce: "7",
  },
  submit: { kind: "safe_tx_service", url: "https://safe-transaction-base-sepolia.safe.global", safe_address: "0x1111111111111111111111111111111111111111" },
};

type Kind = "evm_tx" | "solana_tx" | "typed_data";
const unsignedFor = (k: Kind, n: number): UnsignedPayload =>
  k === "evm_tx" ? { ...tx, value: String(n) } : k === "solana_tx" ? solTx : { ...typedTx, message: { n: String(n) } };

/** One action per payload kind; each spends `usd` (default 60). */
function spendAction(k: Kind): PrepareAction<{ n: number; usd?: number }> {
  const id = `test.spend_${k}`;
  return {
    descriptor: descriptor(id, ["sign", "broadcast"], `Spend via ${k}`),
    async build(input) {
      const usd = input.usd ?? 60;
      return {
        params: { n: input.n, usd },
        unsigned: unsignedFor(k, input.n),
        facts: { action: id, chain: k === "solana_tx" ? "solana-devnet" : "base-sepolia", network: "fork", usd_value: usd, usd_spent_today: 0 },
        summary: `Spend ${usd} USD via ${k}`,
        fee_disclosure: null,
      };
    },
  };
}
const ACTIONS = [spendAction("evm_tx"), spendAction("solana_tx"), spendAction("typed_data")];

/** Records "broadcast" for every payload it is handed, then throws as if the connection dropped after sending. */
function broadcastThenThrow(log: string[]): Signer {
  const fail = (what: string) => { log.push(`broadcast:${what}`); throw new Error(`connection reset after sending ${what}`); };
  return {
    kind: "viem-local",
    async address() { return ADDR; },
    async sendTransaction() { return fail("evm_tx"); },
    async signTypedData() { return fail("typed_data"); },
    async sendSolanaTransaction() { return fail("solana_tx"); },
  };
}

/** Records every payload and returns a well-formed reference. */
function okSigner(log: string[]): Signer {
  return {
    kind: "viem-local",
    async address() { return ADDR; },
    async sendTransaction() { log.push("broadcast:evm_tx"); return { tx_hash: `0x${String(log.length).padStart(64, "0")}` as `0x${string}` }; },
    async signTypedData() { log.push("broadcast:typed_data"); return `0x${"ab".repeat(65)}` as `0x${string}`; },
    async sendSolanaTransaction() { log.push("broadcast:solana_tx"); return { signature: "5".repeat(88) }; },
  };
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "sato-kit-spend-"));
}

/** A kit on durable stores in `dir`, the real pre-flight, a fixed clock and offline simulators. */
function kitIn(dir: string, signer: Signer, o: { policy?: SatoPolicy; clock?: () => number } = {}) {
  return createKit({
    policy: o.policy ?? capped, rpc, secret: SECRET, clock: o.clock ?? (() => T0), actions: ACTIONS, signer,
    intents: fileIntentStore(join(dir, "intents")), receipts: fileReceiptLog(join(dir, "receipts.jsonl")),
    simulate: async () => okSim, simulateSolana: async () => okSim,
    fetch: (async () => { throw new Error("no network in tests"); }) as typeof fetch,
  });
}

// ── slice 2: an uncertain send stays counted ────────────────────────────────

for (const k of ["evm_tx", "solana_tx", "typed_data"] as const) {
  test(`slice 2: a ${k} signer that broadcast then threw stays counted; a further 60 under 100 is refused`, async () => {
    const dir = await tempDir();
    try {
      const log: string[] = [];
      const kit = kitIn(dir, broadcastThenThrow(log));
      const first = await kit.prepare(`test.spend_${k}`, { n: 1 });
      assert.equal(first.policy.ok, true, JSON.stringify(first.policy.refusals));
      const err = await kit.execute({ intent_id: first.intent_id }).then(
        () => assert.fail("execute should have thrown"),
        (e: unknown) => e as Error & { send_state?: string; counted?: boolean; receipt?: { status: string } },
      );
      assert.match(err.message, /connection reset after sending/);
      assert.deepEqual(log, [`broadcast:${k}`]);

      // The send may have gone out: its 60 still counts, so 60 more is over 100.
      const second = await kit.prepare("test.spend_evm_tx", { n: 2 });
      assert.equal(second.policy.ok, false);
      assert.deepEqual(second.policy.refusals.map((r) => [r.rule, r.limit, r.observed]), [["max_usd_per_day", "100", "120"]]);
      await assert.rejects(kit.execute({ intent_id: second.intent_id }), /max_usd_per_day/);
      assert.deepEqual(log, [`broadcast:${k}`], "nothing further reached the signer, and nothing was resent");

      // The result says the state is uncertain and counted.
      assert.equal(err.send_state, "uncertain");
      assert.equal(err.counted, true);
      assert.equal(err.receipt?.status, "failed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("slice 2: a signer that proves nothing was sent (a declined approval) releases the spend", async () => {
  const dir = await tempDir();
  try {
    const log: string[] = [];
    const decline = humanApprove(okSigner(log), async () => false);
    const kit = kitIn(dir, decline);
    const first = await kit.prepare("test.spend_evm_tx", { n: 1 });
    await assert.rejects(kit.execute({ intent_id: first.intent_id }), /was not approved/);
    assert.deepEqual(log, []);
    const statuses = (await kit.receipts.read()).map((r) => r.status);
    assert.deepEqual(statuses, ["prepared", "refused"]);

    const second = await kit.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal(second.policy.ok, true, JSON.stringify(second.policy.refusals));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("slice 2: a failure before anything reached the signer (typed-data signer mismatch) releases the spend", async () => {
  const dir = await tempDir();
  try {
    const log: string[] = [];
    const other: Signer = { ...okSigner(log), async address() { return "0x0000000000000000000000000000000000000002"; } };
    const kit = kitIn(dir, other);
    const first = await kit.prepare("test.spend_typed_data", { n: 1 });
    await assert.rejects(kit.execute({ intent_id: first.intent_id }), /names signer/);
    assert.deepEqual(log, []);
    assert.deepEqual((await kit.receipts.read()).map((r) => r.status), ["prepared", "refused"]);
    const second = await kit.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal(second.policy.ok, true, JSON.stringify(second.policy.refusals));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("slice 2: typed data that was signed but whose Safe proposal POST failed stays counted", async () => {
  const dir = await tempDir();
  try {
    const log: string[] = [];
    const posting: PrepareAction<{ n: number }> = {
      descriptor: descriptor("test.spend_safe", ["sign"], "Propose to a Safe"),
      async build(input) {
        return {
          params: { n: input.n },
          unsigned: safeTypedTx,
          facts: { action: "test.spend_safe", chain: "base-sepolia", network: "fork", usd_value: 60, usd_spent_today: 0 },
          summary: "Propose 60 USD", fee_disclosure: null,
        };
      },
    };
    const kit = createKit({
      policy: capped, rpc, secret: SECRET, clock: () => T0, actions: [...ACTIONS, posting], signer: okSigner(log),
      intents: fileIntentStore(join(dir, "intents")), receipts: fileReceiptLog(join(dir, "receipts.jsonl")),
      simulate: async () => okSim,
      fetch: (async () => { throw new TypeError("fetch failed: socket hang up"); }) as typeof fetch,
    });
    const first = await kit.prepare("test.spend_safe", { n: 1 });
    await assert.rejects(kit.execute({ intent_id: first.intent_id }), (e: Error & { send_state?: string }) => e.send_state === "uncertain");
    assert.deepEqual(log, ["broadcast:typed_data"]);
    const second = await kit.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal(second.policy.ok, false);
    assert.ok(second.policy.refusals.some((r) => r.rule === "max_usd_per_day"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
