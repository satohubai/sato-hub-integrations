// Shared fakes for the spend tests that follow the slice 2 + 3 review.
// Signer stubs hold no key, clocks are fixed, stores are in memory or in a temp directory.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKit } from "../src/kit.js";
import { fileIntentStore, memoryIntentStore } from "../src/intent/index.js";
import { fileReceiptLog, memoryReceiptLog } from "../src/receipts/index.js";
import type { SatoPolicy, UnsignedPayload, UnsignedSolanaTx, UnsignedTypedData } from "../src/spec/index.js";
import { base58Encode, compileUnsignedLegacyTx, systemTransferIx, toBase64 } from "../src/solana/codec.js";
import type { IntentStore, PrepareAction, ReceiptLog, SignedSolanaTx, Signer, SolanaRpcProvider } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, policy, rpc, tx } from "./kit-fixtures.js";

export const ADDR = "0x0000000000000000000000000000000000000001" as const;
export const TX_HASH = `0x${"c".repeat(64)}` as `0x${string}`;
export const SOL_SIG = "5".repeat(88);
export const TYPED_SIG = `0x${"ab".repeat(65)}` as `0x${string}`;
export const capped: SatoPolicy = { ...policy, max_usd_per_day: 100 };
export const TTL_MS = policy.intent_ttl_s * 1000;

// A throwaway key per test process, so the Solana payload can be read and really signed.
const solKey = generateKeyPairSync("ed25519");
const SOL_PAYER = base58Encode(solKey.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
const SOL_BLOCKHASH = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
const solWire = compileUnsignedLegacyTx(SOL_PAYER, SOL_BLOCKHASH, [systemTransferIx(SOL_PAYER, SOL_PAYER, 1n)]);
const solTx: UnsignedSolanaTx = {
  kind: "solana_tx", chain: "solana-devnet", fee_payer: SOL_PAYER,
  transaction_base64: toBase64(solWire), recent_blockhash: SOL_BLOCKHASH, last_valid_block_height: 100,
};
/** What a signer returns for the solana_tx spend: the transaction asked for, with its fee payer's signature. */
export function signedSolTx(): SignedSolanaTx {
  const signature = sign(null, solWire.subarray(65), solKey.privateKey); // one signature slot, so the message starts at byte 65
  return { transaction_base64: toBase64(Uint8Array.from([1, ...signature, ...solWire.subarray(65)])), signature: base58Encode(signature) };
}
const typedTx: UnsignedTypedData = {
  kind: "typed_data", chain: "base-sepolia", chain_id: 84532, signer: ADDR,
  domain: { chainId: 84532 }, types: { Note: [{ name: "n", type: "uint256" }] }, primaryType: "Note", message: { n: "1" }, submit: null,
};
const SAFE = "0x1111111111111111111111111111111111111111";
const ZERO = "0x0000000000000000000000000000000000000000";
const safeTx: UnsignedTypedData = {
  ...typedTx,
  domain: { chainId: 84532, verifyingContract: SAFE },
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
    gasPrice: "0", gasToken: ZERO, refundReceiver: ZERO, nonce: "7",
  },
  submit: { kind: "safe_tx_service", url: "https://safe-transaction-base-sepolia.safe.global", safe_address: SAFE },
};

export type SpendKind = "evm_tx" | "solana_tx" | "typed_data" | "safe";
const unsignedFor = (k: SpendKind, n: number): UnsignedPayload =>
  k === "evm_tx" ? { ...tx, value: String(n) } : k === "solana_tx" ? solTx : k === "safe" ? safeTx : { ...typedTx, message: { n: String(n) } };

function spendAction(k: SpendKind): PrepareAction<{ n: number }> {
  const id = `test.spend_${k}`;
  return {
    descriptor: descriptor(id, ["sign", "broadcast"], `Spend via ${k}`),
    async build(input) {
      return {
        params: { n: input.n }, unsigned: unsignedFor(k, input.n),
        facts: { action: id, chain: k === "solana_tx" ? "solana-devnet" : "base-sepolia", network: "fork", usd_value: 60, usd_spent_today: 0 },
        summary: `Spend 60 USD via ${k}`, fee_disclosure: null,
      };
    },
  };
}
export const ACTIONS = (["evm_tx", "solana_tx", "typed_data", "safe"] as const).map(spendAction);

/** Records every payload and returns a well-formed reference. `over` replaces single methods. */
export function stubSigner(log: string[], over: Partial<Signer> = {}): Signer {
  return {
    kind: "viem-local", testOnly: true,
    async address() { return ADDR; },
    async sendTransaction() { log.push("evm_tx"); return { tx_hash: TX_HASH }; },
    async signTypedData() { log.push("typed_data"); return TYPED_SIG; },
    async sendSolanaTransaction() { log.push("solana_tx"); return { signature: SOL_SIG }; },
    ...over,
  };
}

export type Stores = { intents: IntentStore; receipts: ReceiptLog };

/** The three store shapes a host can have: on disk, in memory, and a custom store with only put/get/consume. */
export const STORE_KINDS: Record<string, (dir: string) => Stores> = {
  "file store": (dir) => ({ intents: fileIntentStore(join(dir, "intents")), receipts: fileReceiptLog(join(dir, "receipts.jsonl")) }),
  "memory store": () => ({ intents: memoryIntentStore(), receipts: memoryReceiptLog() }),
  "store without consumed()": () => {
    const inner = memoryIntentStore();
    return { intents: { put: (r) => inner.put(r), get: (id) => inner.get(id), consume: (id) => inner.consume(id) }, receipts: memoryReceiptLog() };
  },
};

export function spendKit(stores: Stores, signer: Signer, o: { clock?: () => number; solanaRpc?: SolanaRpcProvider; fetch?: typeof fetch } = {}) {
  return createKit({
    policy: capped, rpc, secret: SECRET, clock: o.clock ?? (() => T0), actions: ACTIONS, signer, ...stores,
    simulate: async () => okSim, simulateSolana: async () => okSim, solanaRpc: o.solanaRpc,
    fetch: o.fetch ?? ((async () => { throw new Error("no network in tests"); }) as typeof fetch),
  });
}

/** The USD total the pre-flight sees, read off a further 60 (its own value is taken away). Null = refused as unknown. */
export async function spentToday(kit: ReturnType<typeof createKit>): Promise<number | null> {
  const p = await kit.prepare("test.spend_evm_tx", { n: 999 });
  if (p.policy.ok) return 0; // a further 60 fits under 100, so less than 41 is counted; every fixture spend is 60
  const r = p.policy.refusals.find((x) => x.rule === "max_usd_per_day");
  return r ? Number(r.observed) - 60 : null;
}

export async function inTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "sato-kit-spend-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The error a promise rejects with. Fails the test when it resolves. */
export async function thrown<T = Record<string, unknown>>(p: Promise<unknown>): Promise<Error & T> {
  return p.then(() => assert.fail("expected a rejection"), (e: unknown) => e as Error & T);
}
