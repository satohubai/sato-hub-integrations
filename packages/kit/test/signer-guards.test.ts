// Review findings 3 and 4: what a fork/testnet signer refuses, and when it can prove "not sent".
// The key below is anvil's public test key; every RPC is a mock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, custom, keccak256 } from "viem";
import type { PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { SignerNotSentError, cdpSigner, isProvenNotSent, owsSigner, solanaLocalSigner, viemLocalSigner } from "../src/signers/index.js";
import type { UnsignedEvmTx, UnsignedSolanaTx } from "../src/spec/index.js";
import type { RpcProvider, SolanaRpc, TypedDataInput } from "../src/types.js";
import { SOL_SIG, STORE_KINDS, TYPED_SIG, inTemp, spendKit, spentToday, thrown } from "./spend-fixtures.js";

const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

function mockRpc(chainId: number, o: { failOn?: string } = {}) {
  const sent: string[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
    if (method === o.failOn) throw new Error(`mock rpc: ${method} is down`);
    switch (method) {
      case "eth_chainId": return "0x" + chainId.toString(16);
      case "eth_getTransactionCount": return "0x0";
      case "eth_estimateGas": return "0x5208";
      case "eth_gasPrice": return "0x3b9aca00";
      case "eth_maxPriorityFeePerGas": return "0x3b9aca00";
      case "eth_getBlockByNumber": return { baseFeePerGas: "0x3b9aca00", number: "0x1", hash: "0x" + "11".repeat(32), timestamp: "0x1", transactions: [] };
      case "eth_sendRawTransaction": sent.push(params![0] as string); return keccak256(params![0] as `0x${string}`);
      default: throw Object.assign(new Error("mock rpc: method not found " + method), { code: -32601 });
    }
  };
  const client = createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }) as PublicClient;
  return { rpc: (() => client) as RpcProvider, sent };
}
const evm = (chain_id: number, over: Partial<UnsignedEvmTx> = {}): UnsignedEvmTx =>
  ({ kind: "evm_tx", chain: "base-sepolia", chain_id, from: null, to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", data: "0x", value: "1000", ...over });
const td = (domain: Record<string, unknown>, extra: TypedDataInput["types"] = {}): TypedDataInput =>
  ({ domain, types: { M: [{ name: "a", type: "uint256" }], ...extra }, primaryType: "M", message: { a: 1n } });

// ── finding 3 ───────────────────────────────────────────────────────────────

test("finding 3: without allowMainnet, viemLocalSigner refuses typed data that is not bound to a test chain id", async () => {
  const s = viemLocalSigner({ privateKey: TEST_KEY, rpc: mockRpc(31337).rpc });
  const cases: Array<[string, TypedDataInput]> = [
    ["no chainId (a Safe below 1.3.0)", td({ verifyingContract: "0x1111111111111111111111111111111111111111" })],
    ["null chainId", td({ name: "x", chainId: null })],
    ["not a number", td({ name: "x", chainId: "mainnet" })],
    ["BNB Chain, not in the old denylist", td({ name: "x", chainId: 56 })],
    ["mainnet as bigint", td({ name: "x", chainId: 8453n })],
    // viem leaves a string chainId out of the domain it hashes, so the signature would not be bound to any chain.
    ["a chainId viem does not hash", td({ name: "x", chainId: "84532" })],
    ["an EIP712Domain type without chainId", td({ name: "x", chainId: 84532 }, { EIP712Domain: [{ name: "name", type: "string" }] })],
  ];
  for (const [what, input] of cases) {
    const e = await s.signTypedData(input).then(() => null, (x: unknown) => x as Error);
    assert.ok(e, `${what}: signed instead of refused`);
    assert.match(e.message, /refusing/, what);
  }
  for (const id of [31337, 11155111, 84532, 421614, 11155420]) {
    assert.match(await s.signTypedData(td({ name: "x", chainId: id })), /^0x[0-9a-f]+$/, String(id));
  }
  const explicit = td({ name: "x", chainId: "84532" }, { EIP712Domain: [{ name: "name", type: "string" }, { name: "chainId", type: "uint256" }] });
  assert.match(await s.signTypedData(explicit), /^0x/, "an explicit domain type that hashes chainId is bound");
});

test("finding 3: allowMainnet still signs typed data with no chainId", async () => {
  const s = viemLocalSigner({ privateKey: TEST_KEY, rpc: mockRpc(1).rpc, allowMainnet: true });
  assert.match(await s.signTypedData(td({ verifyingContract: "0x1111111111111111111111111111111111111111" })), /^0x/);
});

test("finding 3: without allowMainnet, only listed test chain ids can be sent to", async () => {
  for (const id of [56, 43114, 100, 59144, 1337]) {
    const { rpc, sent } = mockRpc(id);
    const e = await viemLocalSigner({ privateKey: TEST_KEY, rpc }).sendTransaction(evm(id)).then(() => null, (x: unknown) => x as Error);
    assert.ok(e, `chain id ${id} was sent to`);
    assert.match(e.message, /refusing chain id/);
    assert.deepEqual(sent, []);
  }
  for (const [id, chain] of [[31337, "base-sepolia"], [11155111, "sepolia"], [84532, "base-sepolia"], [421614, "arbitrum-sepolia"], [11155420, "optimism-sepolia"]] as const) {
    const { rpc, sent } = mockRpc(id);
    await viemLocalSigner({ privateKey: TEST_KEY, rpc }).sendTransaction(evm(id, { chain }));
    assert.equal(sent.length, 1, String(id));
  }
});

test("finding 3: a local fork that reports a mainnet chain id is refused, and the message says how to run it", async () => {
  const { rpc, sent } = mockRpc(8453);
  const e = await thrown(viemLocalSigner({ privateKey: TEST_KEY, rpc, fork: true }).sendTransaction(evm(8453, { chain: "base" })));
  assert.match(e.message, /refusing chain id 8453/);
  assert.match(e.message, /--chain-id 31337/);
  assert.deepEqual(sent, []);
});

/** An unsigned transfer paid by `payer`, in real wire bytes. */
async function unsignedSolana(payer: string): Promise<UnsignedSolanaTx> {
  const k = await import("@solana/kit");
  const msg = k.pipe(
    k.createTransactionMessage({ version: 0 }),
    (m) => k.setTransactionMessageFeePayer(k.address(payer), m),
    (m) => k.setTransactionMessageLifetimeUsingBlockhash({ blockhash: k.blockhash("4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn"), lastValidBlockHeight: 100n }, m),
  );
  const compiled = k.compileTransaction(msg);
  return {
    kind: "solana_tx", chain: "solana-devnet", fee_payer: payer,
    transaction_base64: k.getBase64EncodedWireTransaction(compiled), recent_blockhash: "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn", last_valid_block_height: 100,
  };
}
function solRpc(genesis: unknown, o: { sendFails?: boolean; genesisFails?: boolean } = {}): { rpc: SolanaRpc; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    rpc: {
      async request(method) {
        calls.push(method);
        if (method === "getGenesisHash") {
          if (o.genesisFails) throw new Error("solana rpc is down");
          return genesis;
        }
        if (o.sendFails) throw new Error("connection reset after sending");
        return SOL_SIG;
      },
    },
  };
}

test("finding 3: solanaLocalSigner sends only to the devnet genesis", async () => {
  for (const genesis of ["4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY", "someLocalValidatorGenesis", null, undefined]) {
    const f = solRpc(genesis);
    const s = solanaLocalSigner({ generate: true, rpc: () => f.rpc });
    const e = await s.sendSolanaTransaction(await unsignedSolana(await s.publicKey())).then(() => null, (x: unknown) => x as Error);
    assert.ok(e, `sent to genesis ${String(genesis)}`);
    assert.match(e.message, /devnet genesis/);
    assert.deepEqual(f.calls, ["getGenesisHash"]);
  }
  const f = solRpc(DEVNET_GENESIS);
  const s = solanaLocalSigner({ generate: true, rpc: () => f.rpc });
  assert.equal((await s.sendSolanaTransaction(await unsignedSolana(await s.publicKey()))).signature, SOL_SIG);
});

// ── finding 4 ───────────────────────────────────────────────────────────────

async function notSent(what: string, p: Promise<unknown>, expected: RegExp): Promise<void> {
  const e = await thrown(p);
  assert.match(e.message, expected, what);
  assert.ok(e instanceof SignerNotSentError, `${what}: ${e.name} is not a SignerNotSentError`);
  assert.equal(isProvenNotSent(e), true, what);
}

test("finding 4: every shipped signer proves 'not sent' for a check that fails before it signs", async () => {
  const acct = privateKeyToAccount(TEST_KEY);
  const other = "0x0000000000000000000000000000000000000002";
  const local = (rpc: RpcProvider) => viemLocalSigner({ privateKey: TEST_KEY, rpc });
  await notSent("viem-local: rpc down", local(mockRpc(84532, { failOn: "eth_chainId" }).rpc).sendTransaction(evm(84532)), /unknown RPC error|eth_chainId is down/i);
  await notSent("viem-local: rpc provider throws", local(() => { throw new Error("no RPC URL"); }).sendTransaction(evm(84532)), /no RPC URL/);
  await notSent("viem-local: from", local(mockRpc(84532).rpc).sendTransaction(evm(84532, { from: other })), /not this signer's address/);
  await notSent("viem-local: chain", local(mockRpc(8453).rpc).sendTransaction(evm(8453)), /refusing chain id/);
  await notSent("viem-local: rpc chain", local(mockRpc(31337).rpc).sendTransaction(evm(84532)), /does not match/);
  await notSent("viem-local: typed data", local(mockRpc(1).rpc).signTypedData(td({ name: "x", chainId: 1 })), /refusing/);

  await notSent("ows: from", owsSigner({ wallet: acct, rpc: mockRpc(84532).rpc }).sendTransaction(evm(84532, { from: other })), /not this signer's address/);
  await notSent("ows: no rpc", owsSigner({ wallet: acct }).sendTransaction(evm(84532)), /`rpc` is required/);

  const account = { address: acct.address, async sendTransaction() { throw new Error("must not be called"); }, async signTypedData() { return TYPED_SIG; } };
  await notSent("cdp: from", cdpSigner({ account }).sendTransaction(evm(84532, { from: other })), /not this signer's address/);
  await notSent("cdp: chain", cdpSigner({ account }).sendTransaction(evm(84532, { chain: "no-such-chain" })), /cannot send on no-such-chain through this kit\. Chains that work: ethereum/);

  const down = solRpc(DEVNET_GENESIS, { genesisFails: true });
  const sol = solanaLocalSigner({ generate: true, rpc: () => down.rpc });
  const mine = await unsignedSolana(await sol.publicKey());
  await notSent("solana-local: rpc down", sol.sendSolanaTransaction(mine), /solana rpc is down/);
  await notSent("solana-local: chain", sol.signSolanaTransaction({ ...mine, chain: "solana" }), /devnet-only/);
  await notSent("solana-local: fee payer", sol.signSolanaTransaction({ ...mine, fee_payer: "11111111111111111111111111111111" }), /not this signer's key/);
  await notSent("solana-local: bytes", sol.signSolanaTransaction({ ...mine, transaction_base64: "AA==" }), /./);
  assert.equal("sendTransaction" in sol, false, "solana-local has no EVM method to refuse with");
});

test("finding 4: at or after the signing call no shipped signer claims 'not sent'", async () => {
  const acct = privateKeyToAccount(TEST_KEY);
  const { rpc } = mockRpc(84532, { failOn: "eth_sendRawTransaction" });
  const cdp = { address: acct.address, async sendTransaction() { throw new Error("cdp timeout"); }, async signTypedData() { throw new Error("cdp timeout"); } };
  const f = solRpc(DEVNET_GENESIS, { sendFails: true });
  const sol = solanaLocalSigner({ generate: true, rpc: () => f.rpc });
  const solTx = await unsignedSolana(await sol.publicKey());
  const attempts: Array<[string, () => Promise<unknown>]> = [
    ["viem-local", () => viemLocalSigner({ privateKey: TEST_KEY, rpc }).sendTransaction(evm(84532))],
    ["ows", () => owsSigner({ wallet: acct, rpc }).sendTransaction(evm(84532))],
    ["cdp", () => cdpSigner({ account: cdp }).sendTransaction(evm(84532))],
    ["cdp typed data", () => cdpSigner({ account: cdp }).signTypedData(td({ chainId: 84532 }))],
    ["solana-local", () => sol.sendSolanaTransaction(solTx)],
  ];
  for (const [what, run] of attempts) assert.equal(isProvenNotSent(await thrown(run())), false, what);
});

test("finding 4: an RPC outage before signing does not use up the day's budget", async () => {
  await inTemp(async (dir) => {
    const signer = viemLocalSigner({ privateKey: TEST_KEY, rpc: mockRpc(84532, { failOn: "eth_chainId" }).rpc });
    const kit = spendKit(STORE_KINDS["file store"]!(dir), signer);
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    await thrown(kit.execute({ intent_id }));
    assert.equal((await kit.receipts.read()).filter((r) => r.intent_id === intent_id).at(-1)?.status, "refused");
    assert.equal(await spentToday(kit), 0);
  });
});
