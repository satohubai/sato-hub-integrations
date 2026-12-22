// The signers this package ships, run through the one conformance suite, then
// the cases that belong to a single shape: a Solana signer that only signs, a
// signer written against 0.1.1, and what a description may and may not change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createPublicClient, custom, keccak256 } from "viem";
import type { PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { cdpSigner, describeSigner, evmSigner, humanApprove, isProvenNotSent, owsSigner, solanaLocalSigner, viemLocalSigner } from "../src/signers/index.js";
import type { StatedSigner } from "../src/signers/index.js";
import { SOLANA_DEVNET_GENESIS_HASH } from "../src/solana/index.js";
import { fromBase64, splitTransaction, toBase64 } from "../src/solana/codec.js";
import type { AnySigner, SignedSolanaTx, Signer, SolanaRpcProvider, SolanaSigner } from "../src/types.js";
import type { UnsignedEvmTx } from "../src/spec/index.js";
import { OTHER_EVM, OTHER_SOL, PRIVATE_URL, counted, evmTx, firstSignature, kitWith, note, refusedReleased, refusedUnused, signerConformance, solanaTx, tamper, uncertain } from "./signer-conformance.js";
import type { Made, SignerSubject } from "./signer-conformance.js";
import { ADDR, SOL_SIG, TX_HASH, TYPED_SIG, inTemp, thrown } from "./spend-fixtures.js";

/** A fake EVM node: base-sepolia unless `id` says otherwise. It records a broadcast and answers with the real hash. */
function evmRpc(reached: string[], id = 84532): PublicClient {
  return createPublicClient({ transport: custom({ async request({ method, params }: { method: string; params?: unknown[] }) {
    if (method === "eth_chainId") return `0x${id.toString(16)}`;
    if (method === "eth_sendRawTransaction") { reached.push("broadcast"); return keccak256(params![0] as `0x${string}`); }
    if (method === "eth_getBlockByNumber") return { baseFeePerGas: "0x1", number: "0x1", gasLimit: "0x1c9c380", transactions: [] };
    return "0x5208";
  } }) }) as PublicClient;
}

/** A fake Solana devnet node. It records a broadcast and answers with the transaction's own first signature. */
const solanaRpc = (reached: string[]): SolanaRpcProvider => () => ({ async request(method, params) {
  if (method === "getGenesisHash") return SOLANA_DEVNET_GENESIS_HASH;
  if (method === "sendTransaction") { reached.push("broadcast"); return firstSignature(params[0] as string); }
  throw new Error(`unexpected ${method}`);
} });

const viemLocal = async (): Promise<Made> => {
  const reached: string[] = [];
  const privateKey = generatePrivateKey();
  return { signer: viemLocalSigner({ privateKey, rpc: () => evmRpc(reached) }), account: privateKeyToAccount(privateKey).address, reached };
};
const cdp = async (): Promise<Made> => {
  const reached: string[] = [];
  const key = privateKeyToAccount(generatePrivateKey());
  const account = {
    address: key.address,
    async sendTransaction() { reached.push("send"); return { transactionHash: TX_HASH }; },
    async signTypedData(td: never) { reached.push("typed"); return key.signTypedData(td); },
  };
  return { signer: cdpSigner({ account }), account: key.address, reached };
};
const ows = async (): Promise<Made> => {
  const reached: string[] = [];
  const key = privateKeyToAccount(generatePrivateKey());
  const wallet = {
    ...key,
    async signTransaction(...a: Parameters<typeof key.signTransaction>) { reached.push("sign"); return key.signTransaction(...a); },
    async signTypedData(td: never) { reached.push("typed"); return key.signTypedData(td); },
  };
  return { signer: owsSigner({ wallet, rpc: () => evmRpc(reached) }), account: key.address, reached };
};
const solanaLocal = async (): Promise<Made> => {
  const reached: string[] = [];
  const signer = solanaLocalSigner({ generate: true, rpc: solanaRpc(reached) });
  return { signer, account: await signer.publicKey(), reached };
};
const approvedBy = (make: () => Promise<Made>) => async (): Promise<Made> => {
  const m = await make();
  return { ...m, signer: humanApprove(m.signer, async (s) => { m.reached.push(`asked:${s.kind}`); return true; }) };
};

const EVM = { evm: { operations: { send_transaction: "signer", sign_typed_data: "kit" }, account: "stated" } } as const;
const VIEM: StatedSigner = {
  kind: "viem-local", families: EVM, enforces: [], approval: "none",
  checks: [
    "signs only for the test chain ids 31337, 11155111, 84532, 421614, 11155420",
    "for a transaction, the RPC's chain id matches the transaction's (or is a 31337 fork, when built with fork: true)",
  ],
};
const SOLANA: StatedSigner = {
  kind: "solana-local", enforces: [], approval: "none",
  families: { solana: { operations: { send_transaction: "signer", sign_transaction: "elsewhere" }, account: "stated" } },
  checks: ["the transaction is labelled solana-devnet and its fee payer is this key", "before sending, the RPC reports the devnet genesis hash"],
};

const SUBJECTS: SignerSubject[] = [
  { name: "viem-local", family: "evm", make: viemLocal, states: VIEM },
  { name: "cdp", family: "evm", make: cdp, states: {
    kind: "cdp", families: EVM, approval: "none",
    enforces: [{ control: "the policies registered with Coinbase for this account or project (this adapter registers none)", by: "Coinbase CDP", applies: "if_configured" }],
    checks: ["the transaction's chain name is one Coinbase sends on and matches its chain_id"],
  } },
  { name: "ows", family: "evm", make: ows, states: {
    // OWS embeds its core in the process that calls it, so its policy is a check there and no outside control.
    kind: "ows", families: EVM, approval: "none", enforces: [],
    checks: [
      "the transaction's chain name matches its chain_id",
      "the policy attached to the OWS API key in use, if there is one: OWS's own code checks it in this process, before it decrypts the key",
    ],
  } },
  { name: "solana-local", family: "solana", make: solanaLocal, states: SOLANA },
  { name: "human-approve over viem-local", family: "evm", make: approvedBy(viemLocal), states: { ...VIEM, kind: "human-approve", approval: "each_action" } },
  { name: "human-approve over solana-local", family: "solana", make: approvedBy(solanaLocal), states: { ...SOLANA, kind: "human-approve", approval: "each_action" } },
];
for (const s of SUBJECTS) signerConformance(s);

// ── human approval ──────────────────────────────────────────────────────────────

test("human-approve: a declined action is not sent, the USD is free again, and the inner signer is not called", () => inTemp(async (dir) => {
  for (const [make, u] of [[viemLocal, evmTx], [solanaLocal, solanaTx]] as const) {
    const m = await make();
    const kit = kitWith(join(dir, m.signer.kind), humanApprove(m.signer, async () => false), u(m.account));
    await refusedReleased(kit, m.reached, /was not approved/);
  }
}));

// ── a Solana signer that only signs: the kit sends ──────────────────────────────

/** Signs with a real throwaway key and states that the kit submits. */
async function signOnly(change: (s: SignedSolanaTx, other: SignedSolanaTx) => unknown = (s) => s) {
  const local = solanaLocalSigner({ generate: true });
  const account = await local.publicKey();
  const signer: SolanaSigner = {
    kind: "solana-local",
    signerDescription: { families: { solana: { account: async () => account, operations: { sign_transaction: "kit" } } } },
    signSolanaTransaction: async (tx) => change(await local.signSolanaTransaction(tx), await local.signSolanaTransaction(solanaTx(account, 2n))) as SignedSolanaTx,
  };
  return { signer, account };
}
/** The same wire bytes with the first signature slot replaced. */
function withSlot(wire: string, slot: Uint8Array): string {
  const bytes = fromBase64(wire);
  bytes.set(slot, 1);
  return toBase64(bytes);
}

test("sign-only Solana: the kit sends exactly the signed transaction it asked for", () => inTemp(async (dir) => {
  const sent: string[] = [];
  const { signer, account } = await signOnly();
  const kit = kitWith(dir, signer, solanaTx(account), { solanaRpc: solanaRpc(sent) });
  assert.equal((await kit.execute({ intent_id: (await kit.prepare("test.conform", {})).intent_id })).status, "executed");
  assert.deepEqual(sent, ["broadcast"]);
}));

test("sign-only Solana: another message, a missing or foreign signature, or a wrong reference is never sent, and is held", () => inTemp(async (dir) => {
  const cases: Record<string, (s: SignedSolanaTx, other: SignedSolanaTx) => unknown> = {
    "nothing": () => undefined,
    "no transaction": (s) => ({ signature: s.signature }),
    "bytes that are no transaction": (s) => ({ ...s, transaction_base64: "AA==" }),
    "an address of an RPC": (s) => ({ ...s, transaction_base64: PRIVATE_URL }),
    "another transaction": (_s, other) => other,
    "an empty signature slot": (s) => ({ ...s, transaction_base64: withSlot(s.transaction_base64, new Uint8Array(64)) }),
    "the signature of another message": (s, other) => ({ transaction_base64: withSlot(s.transaction_base64, fromBase64(other.transaction_base64).slice(1, 65)), signature: other.signature }),
    "a signature field that is not the transaction's": (s, other) => ({ ...s, signature: other.signature }),
  };
  for (const [i, [what, change]] of Object.entries(cases).entries()) {
    const sent: string[] = [];
    const { signer, account } = await signOnly(change);
    await uncertain(kitWith(join(dir, String(i)), signer, solanaTx(account), { solanaRpc: solanaRpc(sent) }), what);
    assert.deepEqual(sent, [], what);
  }
}));

test("sign-only Solana: an RPC that names another transaction leaves the send uncertain", () => inTemp(async (dir) => {
  for (const [i, answer] of [SOL_SIG, "", 7, PRIVATE_URL].entries()) {
    const { signer, account } = await signOnly();
    await uncertain(kitWith(join(dir, String(i)), signer, solanaTx(account), { solanaRpc: () => ({ async request() { return answer; } }) }), String(i));
  }
}));

test("solana-local without an rpc only signs, for the caller to submit: the kit refuses before it reserves", () => inTemp(async (dir) => {
  const sent: string[] = [];
  const signer = solanaLocalSigner({ generate: true });
  assert.deepEqual(describeSigner(signer).families.solana?.operations, { sign_transaction: "elsewhere" });
  const kit = kitWith(dir, signer, solanaTx(await signer.publicKey()), { solanaRpc: solanaRpc(sent) });
  await refusedUnused(kit, sent, /solana_tx; signer "solana-local".*supports: Solana \(sign a transaction without sending it\)/);
}));

test("ows without an rpc signs typed data and refuses a transaction before it reserves", () => inTemp(async (dir) => {
  const key = privateKeyToAccount(generatePrivateKey());
  await refusedUnused(kitWith(dir, owsSigner({ wallet: key }), evmTx(key.address)), [], /evm_tx.*signer "ows".*supports: EVM \(sign typed data\)/);
}));

// ── the built-in EVM signers on their own ───────────────────────────────────────

test("cdp: chain_id 31337 is a local fork, and Coinbase only sends on live networks, so it is refused", async () => {
  const { signer, reached, account } = await cdp();
  const e = await thrown((signer as Signer).sendTransaction(evmTx(account, { chain: "base", chain_id: 31337 })));
  assert.equal(isProvenNotSent(e), true);
  assert.match(e.message, /31337 is a local fork.*live network base/);
  assert.deepEqual(reached, []);
});

test("every EVM signer refuses a chain name and chain_id that disagree, before it signs", async () => {
  const key = privateKeyToAccount(generatePrivateKey());
  const pairs = [["base", 137, 8453], ["polygon", 8453, 137], ["base", 84532, 8453], ["ethereum", 1337, 1], ["base-sepolia", 8453, 84532]] as const;
  for (const [chain, chain_id, real] of pairs) {
    const reached: string[] = [];
    // An RPC that agrees with chain_id, so only the name gives the mismatch away.
    const signers: Signer[] = [
      viemLocalSigner({ generate: true, allowMainnet: true, rpc: () => evmRpc(reached, chain_id) }),
      cdpSigner({ account: { address: key.address, async sendTransaction() { reached.push("send"); return { transactionHash: TX_HASH }; }, signTypedData: key.signTypedData } }),
      owsSigner({ wallet: key, rpc: () => evmRpc(reached, chain_id) }),
    ];
    for (const s of signers) {
      const e = await thrown(s.sendTransaction(evmTx(null, { chain, chain_id })));
      assert.equal(isProvenNotSent(e), true, s.kind);
      assert.match(e.message, new RegExp(`names ${chain}, whose chain id is ${real}, and has chain_id ${chain_id}`), s.kind);
    }
    assert.deepEqual(reached, []);
  }
});

// ── a signer written against 0.1.1 ──────────────────────────────────────────────

/** Written as 0.1.1 asked: a class with the three EVM methods, and no description. Its own `description` field is its business. */
class OldSigner implements Signer {
  readonly kind = "cdp" as const;
  readonly testOnly = true;
  description = "my wallet";
  sent: UnsignedEvmTx[] = [];
  async address(): Promise<`0x${string}`> { return ADDR; }
  async sendTransaction(tx: UnsignedEvmTx) { this.sent.push(tx); return { tx_hash: TX_HASH }; }
  async signTypedData(): Promise<`0x${string}`> { return TYPED_SIG; }
}
/** The same with the optional Solana method. Its `address` answers for the EVM side. */
class OldSignerWithSolana extends OldSigner {
  async sendSolanaTransaction() { return { signature: SOL_SIG }; }
}

test("a 0.1.1 signer with no description compiles, runs as before, and its facts read as not stated", () => inTemp(async (dir) => {
  const signer = new OldSignerWithSolana();
  assert.deepEqual(describeSigner(signer), {
    kind: "cdp",
    families: {
      evm: { operations: { send_transaction: "not stated", sign_typed_data: "not stated" }, account: "not stated" },
      solana: { operations: { send_transaction: "not stated" }, account: "not stated" },
    },
    enforces: "not stated", checks: "not stated", approval: "not stated",
  });
  // The stub signatures verify against nothing. The kit cannot tell that a 0.1.1 signer's account is its key, so only their shape is read.
  const { signer: solana } = await solanaLocal();
  for (const u of [evmTx(null), evmTx(ADDR), note(ADDR), solanaTx(await (solana as ReturnType<typeof solanaLocalSigner>).publicKey())]) {
    const kit = kitWith(join(dir, `${u.kind}-${"from" in u ? u.from : ""}`), signer, u);
    assert.equal((await kit.execute({ intent_id: (await kit.prepare("test.conform", {})).intent_id })).status, "executed", u.kind);
  }
}));

test("a 0.1.1 signer whose address() fails is not refused for it on a transaction", () => inTemp(async (dir) => {
  for (const [i, address] of [async () => { throw new Error("offline"); }, async () => "me"].entries()) {
    const signer = Object.assign(new OldSigner(), { address }) as unknown as Signer;
    const kit = kitWith(join(dir, String(i)), signer, evmTx(ADDR));
    assert.equal((await kit.execute({ intent_id: (await kit.prepare("test.conform", {})).intent_id })).status, "executed");
  }
}));

test("a 0.1.1 signer: a transaction for another account, or a malformed return, is caught too", () => inTemp(async (dir) => {
  const signer = new OldSigner();
  await refusedReleased(kitWith(join(dir, "account"), signer, evmTx(OTHER_EVM)), signer.sent as never, /is for account/);
  await uncertain(kitWith(join(dir, "hash"), tamper(signer, { sendTransaction: async () => ({}) }), evmTx(null)), "no hash");
}));

test("a changed copy of a built-in signer is another signer: it states nothing until it says so", async () => {
  const { signer } = await cdp();
  const copy = { ...signer, async sendTransaction() { return { tx_hash: TX_HASH }; } } as Signer;
  const s = describeSigner(copy);
  assert.equal(s.enforces, "not stated");
  assert.equal(s.families.evm?.account, "not stated");
  // And approval over a signer that states nothing states only the approval.
  const approving = describeSigner(humanApprove(copy, async () => true));
  assert.deepEqual([approving.approval, approving.enforces, approving.checks], ["each_action", "not stated", "not stated"]);
});

test("a description of the wrong shape reads as not stated, never as a control", () => {
  for (const signerDescription of [null, 7, "enforced", {}, { enforces: "all" }, { families: 1 }, { approval: "yes" }, { checks: {} }]) {
    const s = describeSigner(Object.assign(new OldSigner(), { signerDescription }) as never);
    assert.deepEqual([s.enforces, s.checks, s.approval], ["not stated", "not stated", "not stated"]);
    assert.deepEqual(s.families.evm?.operations, { send_transaction: "not stated", sign_typed_data: "not stated" });
  }
});

test("a stated family or operation list is the whole list", () => inTemp(async (dir) => {
  const states = (signerDescription: Signer["signerDescription"]) => Object.assign(new OldSignerWithSolana(), { signerDescription });
  const evmOnly = states({ families: { evm: { operations: { sign_typed_data: "kit" } } } });
  await refusedUnused(kitWith(join(dir, "send"), evmOnly, evmTx(null)), evmOnly.sent as never, /supports: EVM \(sign typed data\)/);
  await refusedUnused(kitWith(join(dir, "solana"), evmOnly, solanaTx(OTHER_SOL)), [], /supports: EVM \(sign typed data\)/);
  assert.equal(evmSigner(states({ families: { solana: {} } })), null);
}));

test("a contract account that states no key check is held to the shape of its signature only", () => inTemp(async (dir) => {
  const signer = Object.assign(new OldSigner(), { signerDescription: { families: { evm: { account: async () => ADDR } } } }) as AnySigner;
  const kit = kitWith(dir, signer, note(ADDR));
  assert.equal((await kit.execute({ intent_id: (await kit.prepare("test.conform", {})).intent_id })).status, "executed");
  assert.equal(await counted(kit), true);
}));
