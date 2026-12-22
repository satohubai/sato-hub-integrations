// Execute re-reads the network from the payload itself: under a fork or testnet
// policy, a payload for a mainnet is refused before the intent is consumed,
// unless the signer declares `testOnly`. Offline: signer stubs and fake wallet
// accounts, no key material, temp directories, a fixed clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createKit } from "../src/kit.js";
import { loadKitFromEnv } from "../src/config/index.js";
import { fileIntentStore } from "../src/intent/index.js";
import { payloadNetwork } from "../src/policy/payload-network.js";
import { fileReceiptLog } from "../src/receipts/index.js";
import { cdpSigner, humanApprove, owsSigner, viemLocalSigner } from "../src/signers/index.js";
import type { PolicyNetwork, Refusal, UnsignedEvmTx, UnsignedPayload, UnsignedSolanaTx, UnsignedTypedData } from "../src/spec/index.js";
import type { PrepareAction, Signer } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, policy, rpc, tx } from "./kit-fixtures.js";
import { ADDR, TX_HASH, TYPED_SIG, inTemp, stubSigner, thrown } from "./spend-fixtures.js";

const evm = (chain: string, chain_id: number): UnsignedEvmTx => ({ ...tx, chain, chain_id });

const sol = (chain: "solana" | "solana-devnet"): UnsignedSolanaTx => ({
  kind: "solana_tx", chain, fee_payer: "11111111111111111111111111111111",
  transaction_base64: "AA==", recent_blockhash: "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn", last_valid_block_height: 100,
});

const typed = (chain: string, chain_id: number, domain: Record<string, unknown>, over: Partial<UnsignedTypedData> = {}): UnsignedTypedData => ({
  kind: "typed_data", chain, chain_id, signer: ADDR, domain,
  types: { Note: [{ name: "n", type: "uint256" }] }, primaryType: "Note", message: { n: "1" }, submit: null, ...over,
});

const SAFE = "0x1111111111111111111111111111111111111111";
const ZERO = "0x0000000000000000000000000000000000000000";
/** A Safe proposal. `domain.chainId` is absent for a Safe older than 1.3.0. */
const safe = (chain: string, chain_id: number, domain: Record<string, unknown>): UnsignedTypedData =>
  typed(chain, chain_id, { ...domain, verifyingContract: SAFE }, {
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
    submit: { kind: "safe_tx_service", url: `https://safe.example/${chain}`, safe_address: SAFE },
  });

/**
 * An action whose facts carry `factNetwork`, whatever the payload is for. The
 * default (the policy's own network) is what the kit recorded before the fix.
 * The chain is the payload's own: another one is refused at prepare (payload-chain.test.ts).
 */
function action(unsigned: UnsignedPayload, factNetwork: PolicyNetwork): PrepareAction<object> {
  const chain = (unsigned as { chain: string }).chain as never;
  return {
    descriptor: descriptor("test.act", ["sign", "broadcast"], "Act"),
    async build() {
      return {
        params: {}, unsigned,
        facts: { action: "test.act", chain, network: factNetwork, usd_value: 1, usd_spent_today: 0 },
        summary: "Act once", fee_disclosure: null,
      };
    },
  };
}

function kitFor(dir: string, network: PolicyNetwork, unsigned: UnsignedPayload, signer: Signer, o: { factNetwork?: PolicyNetwork; fetch?: typeof fetch; onBnb?: boolean } = {}) {
  return createKit({
    policy: { ...policy, network, ...(o.onBnb ? { allow_chains: ["bnb"] } : {}) }, rpc, secret: SECRET, clock: () => T0, signer,
    actions: [action(unsigned, o.factNetwork ?? network)],
    intents: fileIntentStore(join(dir, "intents")), receipts: fileReceiptLog(join(dir, "receipts.jsonl")),
    simulate: async () => okSim, simulateSolana: async () => okSim,
    fetch: o.fetch ?? ((async () => { throw new Error("no network in tests"); }) as typeof fetch),
  });
}

/** A signer that can move real funds: it does not declare testOnly. */
const realSigner = (log: string[]) => stubSigner(log, { testOnly: undefined });

/** Accepts the Safe Transaction Service POST. */
const safeService = (async () => new Response("{}", { status: 201 })) as typeof fetch;

function assertNetworkRefusal(e: Error & { refusals?: Refusal[] }, network: PolicyNetwork): void {
  assert.match(e.message, /was refused by the current policy at execute: network_mainnet_not_enabled/);
  assert.equal(e.refusals?.length, 1);
  const r = e.refusals![0]!;
  assert.equal(r.rule, "network_mainnet_not_enabled");
  assert.equal(r.limit, network);
  assert.equal(r.observed, "mainnet");
}

const BNB_LISTED = "EVM: bnb / 56, with bnb in allow_chains";
const MAINNET: Record<string, UnsignedPayload> = {
  "EVM: base / 8453": evm("base", 8453),
  [BNB_LISTED]: evm("bnb", 56), // under a policy that lists bnb; without that it stops at prepare (bnb-chain.test.ts)
  "EVM: a chain id the kit does not know": evm("gnosis", 100),
  "EVM: mainnet name, local id": evm("base", 31337),
  "Solana: mainnet cluster": sol("solana"),
  "typed data: mainnet domain": typed("base", 8453, { chainId: 8453 }),
  "typed data: no domain.chainId": typed("base-sepolia", 84532, {}),
  "typed data: string chainId left out of the signed domain": typed("base-sepolia", 84532, { chainId: "84532" }),
  "typed data: EIP712Domain type without chainId": typed("base-sepolia", 84532, { name: "x", chainId: 84532 }, {
    types: { EIP712Domain: [{ name: "name", type: "string" }], Note: [{ name: "n", type: "uint256" }] },
  }),
  "Safe: mainnet": safe("base", 8453, { chainId: 8453 }),
  "Safe: older than 1.3.0, on a testnet": safe("base-sepolia", 84532, {}),
};

/** Each names two chains, so prepare refuses it and it never reaches the check above. */
const TWO_CHAINS: Record<string, UnsignedPayload> = {
  "EVM: testnet name, mainnet id": evm("base-sepolia", 8453),
  "EVM: mainnet name, testnet id": evm("base", 84532),
  "typed data: mainnet domain, testnet label": typed("base-sepolia", 84532, { chainId: 8453 }),
  "typed data: testnet domain, mainnet label": typed("base", 8453, { chainId: 84532 }),
};

const TEST_CHAINS: Record<string, UnsignedPayload> = {
  "EVM: base-sepolia": evm("base-sepolia", 84532),
  "EVM: a local node, 31337": evm("base-sepolia", 31337),
  "Solana: devnet": sol("solana-devnet"),
  "typed data: base-sepolia domain": typed("base-sepolia", 84532, { chainId: 84532 }),
  "typed data: 31337 domain": typed("base-sepolia", 31337, { chainId: 31337 }),
  "Safe: base-sepolia, 1.3.0 or later": safe("base-sepolia", 84532, { chainId: 84532 }),
};

for (const network of ["fork", "testnet"] as const) {
  for (const [name, unsigned] of Object.entries(MAINNET)) {
    test(`${network} policy: ${name} is refused at execute, unsigned and unconsumed`, () => inTemp(async (dir) => {
      const log: string[] = [];
      // The bound fact says `fork`/`testnet`, as an intent prepared before the fix does.
      const o = { fetch: safeService, onBnb: name === BNB_LISTED };
      const kit = kitFor(dir, network, unsigned, realSigner(log), o);
      const p = await kit.prepare("test.act", {});
      assert.equal(p.policy.ok, true, "the hand-written fact must reach execute");
      assertNetworkRefusal(await thrown(kit.execute({ intent_id: p.intent_id })), network);
      assert.deepEqual(log, [], "the signer was reached");
      assert.deepEqual((await kit.receipts.read()).map((r) => r.status), ["prepared"]);

      // Still unconsumed: the same intent runs once the policy says mainnet.
      const main = kitFor(dir, "mainnet", unsigned, realSigner(log), o);
      const r = await main.execute({ intent_id: p.intent_id });
      assert.equal(r.status, "executed");
      assert.deepEqual(log, [unsigned.kind]);
    }));
  }

  for (const [name, unsigned] of Object.entries(TWO_CHAINS)) {
    test(`${network} policy: ${name} names two chains and is refused from prepare on`, () => inTemp(async (dir) => {
      const log: string[] = [];
      const kit = kitFor(dir, network, unsigned, realSigner(log), { fetch: safeService });
      const p = await kit.prepare("test.act", {});
      assert.deepEqual(p.policy.refusals.map((r) => r.rule), ["chain_allowlist"]);
      assert.match((await thrown(kit.execute({ intent_id: p.intent_id }))).message, /refused by the policy pre-flight: chain_allowlist/);
      assert.deepEqual(log, []);
    }));
  }

  for (const [name, unsigned] of Object.entries(TEST_CHAINS)) {
    test(`${network} policy: ${name} executes with a signer that does not declare testOnly`, () => inTemp(async (dir) => {
      const log: string[] = [];
      const kit = kitFor(dir, network, unsigned, realSigner(log), { fetch: safeService });
      const p = await kit.prepare("test.act", {});
      assert.equal((await kit.execute({ intent_id: p.intent_id })).status, "executed");
      assert.deepEqual(log, [unsigned.kind]);
    }));
  }
}

for (const network of ["fork", "testnet"] as const) {
  test(`${network} policy: a network_mainnet_not_enabled refusal at execute leaves the daily total unchanged`, () => inTemp(async (dir) => {
    // Each intent is worth 1 USD and the day's cap is 2.5, so a prepare is refused with the total it read.
    let next: UnsignedPayload = evm("base-sepolia", 84532);
    const start = (log: string[]) => createKit({
      policy: { ...policy, network, max_usd_per_day: 2.5 }, rpc, secret: SECRET, clock: () => T0, signer: realSigner(log),
      actions: [{ ...action(next, network), async build(i, ctx) { return action(next, network).build(i, ctx); } } as PrepareAction<object>],
      intents: fileIntentStore(join(dir, "intents")), receipts: fileReceiptLog(join(dir, "receipts.jsonl")), simulate: async () => okSim,
    });
    const log: string[] = [];
    const kit = start(log);
    const send = async (k: typeof kit) => (await k.execute({ intent_id: (await k.prepare("test.act", {})).intent_id })).status;
    assert.equal(await send(kit), "executed"); // the total is 1

    next = evm("base", 8453);
    const refused = await kit.prepare("test.act", {});
    assertNetworkRefusal(await thrown(kit.execute({ intent_id: refused.intent_id })), network);
    assert.deepEqual(log, ["evm_tx"]);

    // Still 1: another send fits. Had the refused one counted, this prepare would read 3 and be refused.
    next = evm("base-sepolia", 84532);
    assert.equal(await send(kit), "executed"); // the total is 2
    // The same kit and one started from the files both read 2, so 3 with this trade.
    for (const k of [kit, start([])]) {
      const over = await k.prepare("test.act", {});
      assert.deepEqual(over.policy.refusals.map((r) => [r.rule, r.observed]), [["max_usd_per_day", "3"]]);
    }
  }));
}

test("a testOnly signer is left to its own checks: a fork intent with a mainnet chain name reaches it", () => inTemp(async (dir) => {
  const log: string[] = [];
  const kit = kitFor(dir, "fork", evm("base", 8453), stubSigner(log));
  const p = await kit.prepare("test.act", {});
  assert.equal((await kit.execute({ intent_id: p.intent_id })).status, "executed");
  assert.deepEqual(log, ["evm_tx"]);
}));

test("testOnly must be exactly true", () => inTemp(async (dir) => {
  const log: string[] = [];
  const kit = kitFor(dir, "fork", evm("base", 8453), stubSigner(log, { testOnly: "yes" as never }));
  const p = await kit.prepare("test.act", {});
  assertNetworkRefusal(await thrown(kit.execute({ intent_id: p.intent_id })), "fork");
  assert.deepEqual(log, []);
}));

/** The wallets the kit ships that can reach a mainnet, over fake accounts that record a call. */
const WALLETS: Record<string, (log: string[]) => Signer> = {
  cdp: (log) => cdpSigner({ account: {
    address: ADDR,
    async sendTransaction(a: { network: string }) { log.push(`cdp:${a.network}`); return { transactionHash: TX_HASH }; },
    async signTypedData() { log.push("cdp:typed"); return TYPED_SIG; },
  } }),
  ows: (log) => owsSigner({
    rpc: () => { log.push("ows:rpc"); throw new Error("no rpc in tests"); },
    wallet: {
      address: ADDR, type: "local",
      async signTransaction() { log.push("ows:tx"); return "0x"; },
      async signTypedData() { log.push("ows:typed"); return TYPED_SIG; },
      async signMessage() { return "0x"; },
    },
  }),
  "viem-local with allowMainnet": (log) => ({ ...viemLocalSigner({ generate: true, allowMainnet: true, rpc: () => { log.push("viem:rpc"); throw new Error("no rpc in tests"); } }) }),
  "human-approve over cdp": (log) => humanApprove(WALLETS.cdp!(log), async () => { log.push("asked"); return true; }),
};

for (const [name, make] of Object.entries(WALLETS)) {
  test(`${name}: a base intent under the default fork policy never reaches the wallet`, () => inTemp(async (dir) => {
    for (const u of [evm("base", 8453), typed("base", 8453, { chainId: 8453 })]) {
      const log: string[] = [];
      const kit = kitFor(join(dir, u.kind), "fork", u, make(log));
      const p = await kit.prepare("test.act", {});
      assertNetworkRefusal(await thrown(kit.execute({ intent_id: p.intent_id })), "fork");
      assert.deepEqual(log, []);
    }
  }));
}

test("SATO_SIGNER=viem-local-fork still executes a fork intent that carries a mainnet chain name", () => inTemp(async (dir) => {
  // The key is generated in process; typed data needs no RPC, so nothing is faked but the action.
  let signerAddress = ZERO;
  const act = action(typed("base", 8453, { chainId: 31337 }), "fork");
  const l = await loadKitFromEnv({
    cwd: dir, env: { SATO_SIGNER: "viem-local-fork" }, clock: () => T0,
    actions: [{ ...act, async build(i, ctx) {
      const b = await act.build(i, ctx);
      return { ...b, unsigned: { ...(b.unsigned as UnsignedTypedData), signer: signerAddress } };
    } } as PrepareAction<object>],
  });
  assert.equal(l.signer?.testOnly, true);
  assert.equal(l.policy.network, "fork");
  signerAddress = await l.signer!.address("base");
  const p = await l.kit.prepare("test.act", {});
  assert.equal(payloadNetwork(p.unsigned), "mainnet");
  const r = await l.kit.execute({ intent_id: p.intent_id });
  assert.equal(r.status, "executed");
  assert.match(r.typed_data_signature ?? "", /^0x[0-9a-f]{130}$/);
}));

test("payloadNetwork: anything missing, unknown or in disagreement is a mainnet", () => {
  for (const [name, u] of Object.entries({ ...MAINNET, ...TWO_CHAINS })) assert.equal(payloadNetwork(u), "mainnet", name);
  for (const [name, u] of Object.entries(TEST_CHAINS)) assert.equal(payloadNetwork(u), "testnet", name);
  assert.equal(payloadNetwork({ kind: "something_new", chain: "base-sepolia", chain_id: 84532 } as never), "mainnet");
  assert.equal(payloadNetwork({ ...evm("base-sepolia", 84532), chain_id: "84532" } as never), "mainnet");
  assert.equal(payloadNetwork({ ...evm("base-sepolia", 84532), chain_id: undefined } as never), "mainnet");
  const x402 = (network: string) => payloadNetwork({ kind: "x402_payment", network, resource: "https://api.example", pay_to: ADDR, asset: ADDR, amount: "1" });
  for (const n of ["base", "eip155:8453", "solana", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "eip155:56", "constructor", ""]) assert.equal(x402(n), "mainnet", n);
  for (const n of ["base-sepolia", "eip155:84532", "sepolia", "solana-devnet", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]) assert.equal(x402(n), "testnet", n);
});
