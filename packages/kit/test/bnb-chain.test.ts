// BNB Chain (chain id 56): where it works, where it is refused, and that no
// policy starts allowing it by itself. Offline: fake RPC clients, stub signers,
// a key generated in memory for two signer tests. No live run on BNB Chain.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ActionProvider } from "@coinbase/agentkit";
import type { Action, WalletProvider } from "@coinbase/agentkit";
import { createPublicClient, custom, encodeFunctionData, erc20Abi } from "viem";
import type { PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bsc } from "viem/chains";
import { z as z3 } from "zod/v3";
import { ActionInputError, ActionRefusedError, buildBridgePrepare, buildErc8004Register, buildSafePropose, buildSwapPrepare, buildX402Prepare, bridgeQuote, coreActions, erc8004Lookup, safeInfo, swapPreview, swapQuote } from "../src/actions/index.js";
import { EVM_CHAIN_IDS, NATIVE_SYMBOL, SWAP_CHAINS, baseUnitsToNumber, nativeCurrency } from "../src/actions/_util.js";
import { SOLANA_STABLECOINS } from "../src/actions/_solana.js";
import { STABLECOINS, deriveUsdValue } from "../src/actions/swap_prepare.js";
import { AGENTKIT_NETWORK_IDS, fromAgentKitProvider } from "../src/adapters/agentkit.js";
import { fromGoatPlugin } from "../src/adapters/goat.js";
import type { GoatPlugin } from "../src/adapters/goat.js";
import { factsFromTx } from "../src/adapters/_consume.js";
import { rpcEnvName } from "../src/config/index.js";
import { createKit } from "../src/kit.js";
import { createKitMcpServer } from "../src/mcp/server.js";
import { OPT_IN_CHAINS, chainNetwork, networkFact } from "../src/policy/chain-network.js";
import { CDP_NETWORKS, EVM_CHAIN_IDS as POLICY_CHAIN_IDS, compileCdpPolicy, compilePrivyPolicy, compileTurnkeyPolicy, evaluatePreflight } from "../src/policy/index.js";
import { bnbPayloadRefusal, payloadNetwork } from "../src/policy/payload-network.js";
import { memoryReceiptLog } from "../src/receipts/index.js";
import { computeIntentId, memoryIntentStore, newNonce, paramsDigest } from "../src/intent/index.js";
import { MAINNET_CHAIN_IDS, TEST_CHAIN_IDS, cdpSigner, isMainnetChainId, isProvenNotSent, owsSigner, viemLocalSigner } from "../src/signers/index.js";
import { ODA_CHAINS, parsePolicyFile } from "../src/spec/index.js";
import type { PreparedIntent, Refusal, SatoPolicy, UnsignedEvmTx, UnsignedPayload, UnsignedTypedData } from "../src/spec/index.js";
import type { AnyAction, EvaluatePreflight, IntentStore, Kit, PreflightFacts, PrepareAction, RpcProvider } from "../src/types.js";
import { FIXED_NOW, PKG_ROOT, ctxWith, fakeClient, fakeFetch } from "./fixtures/actions-harness.js";
import { SECRET, descriptor, fakeSigner, okSim } from "./kit-fixtures.js";

const ME = "0x0000000000000000000000000000000000000001" as const;
const DEST = "0x2222222222222222222222222222222222222222" as const;
/** Binance-Peg BSC-USD: a dollar token with 18 decimals. */
const USDT_BNB = "0x55d398326f99059fF775485246999027B3197955" as const;
const ONE = 10n ** 18n;

const NET: string[] = [];
const ORIG_FETCH = globalThis.fetch;
before(() => { globalThis.fetch = (async (u: unknown) => { NET.push(String(u)); throw new Error("no network in this test"); }) as typeof fetch; });
after(() => { globalThis.fetch = ORIG_FETCH; assert.deepEqual(NET, []); });

function pol(extra: Record<string, unknown> = {}): SatoPolicy {
  const p = parsePolicyFile({ schema: "sato.policy/v1", version: 1, ...extra });
  if (!p.ok) throw new Error(p.error);
  return p.policy;
}

/** Sends a native amount, or an ERC-20 transfer when a token is given. No decimals anywhere: base units only. */
const sender: GoatPlugin = {
  name: "send",
  supportsChain: (c) => c.type === "evm",
  getTools: (w: any) => [
    { name: "native", description: "Sends the native coin.", parameters: z3.object({ to: z3.string(), amount: z3.string() }),
      execute: async (a: any) => { await w.sendTransaction({ to: a.to, value: BigInt(a.amount) }); return "done"; } },
    { name: "token", description: "Sends a token.", parameters: z3.object({ to: z3.string(), amount: z3.string() }),
      execute: async (a: any) => { await w.sendTransaction({ to: USDT_BNB, abi: erc20Abi, functionName: "transfer", args: [a.to, BigInt(a.amount)] }); return "done"; } },
    { name: "get_balance", description: "Reads the native balance.", parameters: z3.object({}), execute: async () => JSON.stringify(await w.balanceOf(ME)) },
  ],
};

async function kitOn(policy: SatoPolicy, chain = "bnb") {
  const sent: UnsignedEvmTx[] = [];
  const { client } = fakeClient({ getBalance: async () => 5n * ONE / 2n, getBlockNumber: async () => 1n });
  const { actions } = await fromGoatPlugin(sender, { chain: chain as "bnb" });
  const kit = createKit({ policy, rpc: () => client, secret: SECRET, clock: () => FIXED_NOW, signer: fakeSigner(sent), actions: [...coreActions(), ...actions], simulate: async () => okSim });
  return { kit, sent };
}
const rules = (p: PreparedIntent) => p.policy.refusals.map((r) => r.rule).sort();
const MAINNET_BNB = { network: "mainnet", allow_chains: ["bnb"] };

// ── 2. chain ids and the mainnet list ───────────────────────────────────────────

test("bnb is chain id 56 in every id table and a mainnet in every mainnet check", () => {
  assert.equal(bsc.id, 56);
  assert.equal(EVM_CHAIN_IDS.bnb, 56);
  assert.equal(POLICY_CHAIN_IDS.bnb, 56);
  assert.deepEqual(EVM_CHAIN_IDS, POLICY_CHAIN_IDS, "the two id tables agree");
  assert.equal(chainNetwork("bnb"), "mainnet");
  assert.equal(networkFact("testnet", "bnb"), "mainnet");
  assert.ok(MAINNET_CHAIN_IDS.has(56) && isMainnetChainId(56));
  assert.equal(TEST_CHAIN_IDS.has(56), false);
  const tx = (chain: string, chain_id: number): UnsignedEvmTx => ({ kind: "evm_tx", chain, chain_id, from: null, to: DEST, data: "0x", value: "1" });
  for (const u of [tx("bnb", 56), tx("base-sepolia", 56), tx("bnb", 84532)]) assert.equal(payloadNetwork(u), "mainnet");
  assert.equal(rpcEnvName("bnb"), "SATO_RPC_URL_BNB");
});

test("the actions that run on BNB Chain are the ones that only need an RPC", () => {
  const on = coreActions().filter((a) => a.descriptor.chains.includes("bnb")).map((a) => a.descriptor.id).sort();
  assert.deepEqual(on, ["chain.read", "token.approvals.list", "token.approvals.revoke", "tx.simulate"]);
});

test("chain.read and an approval revoke run on bnb with chain id 56", async () => {
  const { kit } = await kitOn(pol(MAINNET_BNB));
  const r = await kit.read("chain.read", { chain: "bnb", kind: "native_balance", address: ME }) as Record<string, unknown>;
  assert.equal(r.chain, "bnb");
  const p = await kit.prepare("token.approvals.revoke", { chain: "bnb", owner: ME, token: USDT_BNB, spender: DEST });
  assert.equal(p.policy.ok, true, JSON.stringify(p.policy));
  assert.equal((p.unsigned as UnsignedEvmTx).chain_id, 56);
});

test("a signer that did not opt in to mainnets calls 56 a mainnet and refuses it", async () => {
  const s = viemLocalSigner({ generate: true, rpc: () => bscClient(56) });
  await assert.rejects(s.sendTransaction({ kind: "evm_tx", chain: "bnb", chain_id: 56, from: null, to: DEST, data: "0x", value: "1" }), /refusing chain id 56 \(a mainnet\)/);
});

// ── 3. the native coin ──────────────────────────────────────────────────────────

test("the native coin is BNB with 18 decimals, and a chain nobody named is not called ETH", () => {
  assert.deepEqual(bsc.nativeCurrency, { name: "BNB", symbol: "BNB", decimals: 18 });
  assert.equal(NATIVE_SYMBOL.bnb, "BNB");
  assert.deepEqual(nativeCurrency("bnb"), { name: "BNB", symbol: "BNB", decimals: 18 });
  assert.deepEqual(nativeCurrency("base"), { name: "Ether", symbol: "ETH", decimals: 18 });
  assert.equal(nativeCurrency("polygon").symbol, "POL");
  for (const c of ["mychain", "toString", "__proto__"]) assert.doesNotMatch(JSON.stringify(nativeCurrency(c)), /ETH/i);
});

test("a native transfer on bnb is recorded as BNB, unpriced, and an ETH cap does not touch it", async () => {
  const f = factsFromTx("bnb", { kind: "evm_tx", chain: "bnb", chain_id: 56, from: null, to: DEST, data: "0x", value: "7" });
  assert.deepEqual(f, { token: "BNB", token_amount_base_units: "7", recipient: DEST });

  // No price: with a USD cap it is refused as unknown, whatever the size.
  for (const cap of [{ max_usd_per_trade: 1_000_000 }, { max_usd_per_day: 1_000_000 }]) {
    const { kit } = await kitOn(pol({ ...MAINNET_BNB, ...cap }));
    const p = await kit.prepare("goat.send.native", { to: DEST, amount: "1" });
    assert.deepEqual(rules(p), ["unknown_price"]);
    assert.doesNotMatch(p.summary, /ETH/);
    assert.match(p.summary, /BNB/);
    assert.match(p.summary, /USD value: unknown/);
  }
  // Without a USD cap an unpriced spend is allowed, as on every other chain.
  assert.equal((await (await kitOn(pol(MAINNET_BNB))).kit.prepare("goat.send.native", { to: DEST, amount: "1" })).policy.ok, true);

  const capped = await kitOn(pol({ ...MAINNET_BNB, max_per_trade: { "bnb:BNB": "100", "bnb:ETH": "1" } }));
  assert.equal((await capped.kit.prepare("goat.send.native", { to: DEST, amount: "100" })).policy.ok, true);
  assert.deepEqual(rules(await capped.kit.prepare("goat.send.native", { to: DEST, amount: "101" })), ["max_per_trade"]);
});

test("a consumed plugin reads the native balance as BNB", async () => {
  const { kit } = await kitOn(pol(MAINNET_BNB));
  const r = await kit.read("goat.send.get_balance", {}) as { output: string };
  assert.deepEqual(JSON.parse(r.output), { decimals: 18, symbol: "BNB", name: "BNB", value: "2.5", inBaseUnits: "2500000000000000000" });
});

/** A client whose node refuses to estimate gas, so viem describes the transaction in its error. */
function bscClient(id: number): PublicClient {
  return createPublicClient({ transport: custom({ async request({ method }: { method: string }) {
    if (method === "eth_chainId") return `0x${id.toString(16)}`;
    if (method === "eth_getTransactionCount") return "0x0";
    if (method === "eth_getBlockByNumber") return { baseFeePerGas: "0x3b9aca00", number: "0x1", timestamp: "0x1", transactions: [] };
    if (method === "eth_maxPriorityFeePerGas" || method === "eth_gasPrice") return "0x3b9aca00";
    throw Object.assign(new Error("insufficient funds for gas * price + value"), { code: -32000 });
  } }) }) as unknown as PublicClient;
}

test("a failed send on bnb describes the amount in BNB, not ETH, in both local signers", async () => {
  const rpc: RpcProvider = () => bscClient(56);
  const account = privateKeyToAccount(generatePrivateKey());
  for (const s of [viemLocalSigner({ generate: true, rpc, allowMainnet: true }), owsSigner({ wallet: account, rpc })]) {
    const e = await s.sendTransaction({ kind: "evm_tx", chain: "bnb", chain_id: 56, from: null, to: DEST, data: "0x", value: ONE.toString() }).then(() => null, (x: Error) => x);
    assert.ok(e, s.kind);
    assert.match(e.message, /value:\s+1 BNB/, s.kind);
    assert.doesNotMatch(e.message, /\bETH\b/, s.kind);
  }
});

test("the compilers cap BNB as bnb's native coin and never read an ETH cap as one", () => {
  const compiled = (caps: Record<string, string>) => {
    const p = pol({ ...MAINNET_BNB, max_per_trade: caps });
    return [compilePrivyPolicy(p, { address: ME }), compileTurnkeyPolicy(p, { address: ME })];
  };
  for (const r of compiled({ "bnb:BNB": "123" })) {
    const doc = JSON.stringify(r.document);
    assert.match(doc, /56/);
    assert.match(doc, /123/);
  }
  for (const r of compiled({ "bnb:ETH": "123" })) {
    assert.doesNotMatch(JSON.stringify(r.document), /123/);
    assert.ok(r.not_compiled.some((x) => x.field === "max_per_trade" && x.reason.includes("bnb:ETH")));
  }
});

// ── 4. decimals ─────────────────────────────────────────────────────────────────

test("one unit at 18 decimals is 1, never a trillion, and a large amount stays large", () => {
  assert.equal(baseUnitsToNumber(ONE.toString(), 18), 1);
  assert.equal(baseUnitsToNumber("1000000", 6), 1);
  assert.equal(baseUnitsToNumber((10n ** 12n * ONE).toString(), 18), 1e12);
  assert.equal(baseUnitsToNumber((250n * ONE + ONE / 2n).toString(), 18), 250.5);
});

test("unknown decimals refuse instead of being guessed", () => {
  for (const d of [undefined, null, NaN, Infinity, -1, 6.5, "18", 256] as unknown[]) {
    assert.throws(() => baseUnitsToNumber("1", d as number), (e: Error) => e instanceof ActionInputError && /decimals are not known/.test(e.message), String(d));
  }
});

test("no dollar table holds a BNB Chain token, so none is priced by a 6-decimal rule or by its symbol", async () => {
  assert.equal(STABLECOINS.bnb, undefined);
  assert.equal((SOLANA_STABLECOINS as Record<string, unknown>).bnb, undefined);
  const quote = { venue: "lifi" as const, chain: "bnb", sell_token: USDT_BNB, buy_token: "USDC", sell_amount: ONE.toString(), buy_amount: ONE.toString(), sell_usd: null };
  assert.equal(deriveUsdValue(quote as Parameters<typeof deriveUsdValue>[0]).usd_value, null);
});

test("an 18-decimal stablecoin on bnb: base units are kept exactly, no USD figure is made up", async () => {
  const cap = (5n * ONE).toString();
  const { kit, sent } = await kitOn(pol({ ...MAINNET_BNB, max_per_trade: { [`bnb:${USDT_BNB}`]: cap } }));
  const one = await kit.prepare("goat.send.token", { to: DEST, amount: ONE.toString() });
  assert.equal(one.policy.ok, true, JSON.stringify(one.policy));
  const u = one.unsigned as UnsignedEvmTx;
  assert.equal(u.data, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [DEST, ONE] }));
  assert.match(one.summary, new RegExp(`moves ${ONE} base units of ${USDT_BNB}`));
  assert.match(one.summary, /USD value: unknown/);
  // 5000000 base units would be 5 units at 6 decimals; at 18 it is almost nothing, and the cap says so in base units.
  assert.deepEqual(rules(await kit.prepare("goat.send.token", { to: DEST, amount: (5n * ONE + 1n).toString() })), ["max_per_trade"]);
  await kit.execute({ intent_id: one.intent_id });
  assert.equal(sent.length, 1);

  // Under a USD cap both a dust amount and a huge one refuse: neither is priced.
  const usd = await kitOn(pol({ ...MAINNET_BNB, max_usd_per_trade: 5 }));
  for (const amount of ["1", ONE.toString(), (10n ** 12n * ONE).toString()]) {
    assert.deepEqual(rules(await usd.kit.prepare("goat.send.token", { to: DEST, amount })), ["unknown_price"], amount);
  }
});

// ── 5. what does not support BNB Chain says so ──────────────────────────────────

const names = (message: string, ...works: string[]) => {
  assert.match(message, /BNB Chain/);
  for (const w of works) assert.ok(message.includes(w), `${message} does not name ${w}`);
};
const failure = async (p: Promise<unknown> | (() => unknown)): Promise<Error> => {
  try { await (typeof p === "function" ? p() : p); } catch (e) { return e as Error; }
  throw new Error("expected a refusal");
};

test("swaps, bridges, ERC-8004 and Safe refuse bnb by name and list what works, before any call", async () => {
  assert.equal((SWAP_CHAINS as string[]).includes("bnb"), false);
  const f = fakeFetch([]);
  const ctx = ctxWith({ fetch: f.fetch });
  const swap = { chain: "bnb", sell_token: USDT_BNB, buy_token: DEST, sell_amount: "1", taker: ME };
  const bridge = { from_chain: "bnb", to_chain: "base", from_token: USDT_BNB, to_token: DEST, from_amount: "1", from_address: ME };
  const cases: [string, Promise<unknown>, string[]][] = [
    ["swap.quote", swapQuote(swap, ctx), SWAP_CHAINS],
    ["swap.prepare", buildSwapPrepare(swap, ctx), SWAP_CHAINS],
    ["swap.preview", swapPreview({ chain: "bnb", sell_token: "ETH", buy_token: "USDC", sell_amount: "1" }, ctx), ["base"]],
    ["bridge.quote from", bridgeQuote(bridge, ctx), SWAP_CHAINS],
    ["bridge.prepare from", buildBridgePrepare(bridge, ctx), SWAP_CHAINS],
    ["bridge.prepare to", buildBridgePrepare({ ...bridge, from_chain: "base", to_chain: "bnb" }, ctx), SWAP_CHAINS],
    ["erc8004.lookup", erc8004Lookup({ chain: "bnb", owner: ME }, ctx), ["ethereum", "base", "arbitrum", "optimism", "polygon"]],
    ["erc8004.register", buildErc8004Register({ chain: "bnb", owner: ME, agent_uri: "https://example.com/a.json" }, ctx), ["ethereum", "base", "arbitrum", "optimism", "polygon"]],
    ["safe.info", safeInfo({ chain: "bnb", safe_address: DEST }, ctx), ["ethereum", "base", "polygon"]],
    ["safe.propose", buildSafePropose({ chain: "bnb", safe_address: DEST, signer: ME, call: { to: DEST, value: "0" } }, ctx), ["ethereum", "base", "polygon"]],
  ];
  for (const [label, run, works] of cases) {
    const e = await failure(run);
    assert.ok(e instanceof ActionInputError, `${label}: ${e.message}`);
    names(e.message, ...works);
    // Other people run both on BNB Chain: only the kit's own support may be denied.
    assert.doesNotMatch(e.message, /deployed|does not exist|no Safe/i, label);
  }
  assert.deepEqual(f.calls, []);
});

test("x402: a payment asked on BNB Chain is refused under every network id it goes by, and another option is still taken", async () => {
  const option = (network: string, asset: string) => ({ scheme: "exact", network, maxAmountRequired: "1000", payTo: DEST, asset, resource: "https://api.example.com/x" });
  const ask = (accepts: unknown[], network?: string) => buildX402Prepare(
    { url: "https://api.example.com/x", max_amount_base_units: ONE.toString(), ...(network ? { network } : {}) },
    ctxWith({ fetch: fakeFetch([{ match: () => true, status: 402, body: { x402Version: 1, accepts } }]).fetch, policy: pol(MAINNET_BNB) }));
  for (const network of ["eip155:56", "bsc", "bnb"]) {
    const e = await failure(ask([option(network, USDT_BNB)])) as ActionRefusedError;
    assert.ok(e instanceof ActionRefusedError, e.message);
    const r = e.refusals.find((x) => x.rule === "chain_allowlist")!;
    names(r.message, network, "base", "polygon", "solana");
  }
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const policy = pol({ network: "mainnet" });
  const b = await buildX402Prepare({ url: "https://api.example.com/x", max_amount_base_units: "1000" },
    ctxWith({ fetch: fakeFetch([{ match: () => true, status: 402, body: { x402Version: 1, accepts: [option("eip155:56", USDT_BNB), option("base", BASE_USDC)] } }]).fetch, policy }));
  assert.equal(b.facts.chain, "base");
  // Asking for BNB Chain names it too, whatever the seller offers.
  const asked = await failure(ask([option("base", BASE_USDC)], "eip155:56")) as ActionRefusedError;
  assert.ok(asked.refusals.some((r) => /BNB Chain/.test(r.message) && /polygon/.test(r.message)), JSON.stringify(asked.refusals));
});

test("Coinbase wallets: the installed SDK has no bnb network for a server-wallet send, and the signer says so before signing", async () => {
  const req = createRequire(join(PKG_ROOT, "package.json"));
  const { CreatePolicyBodySchema } = req("@coinbase/cdp-sdk") as { CreatePolicyBodySchema: { safeParse(v: unknown): { success: boolean } } };
  const body = (network: string) => ({ scope: "account", rules: [{ action: "accept", operation: "sendEvmTransaction", criteria: [{ type: "evmNetwork", networks: [network], operator: "in" }] }] });
  for (const n of Object.values(CDP_NETWORKS)) assert.equal(CreatePolicyBodySchema.safeParse(body(n!)).success, true, n);
  for (const n of ["bnb", "bsc"]) assert.equal(CreatePolicyBodySchema.safeParse(body(n)).success, false, n);
  assert.equal(CDP_NETWORKS.bnb, undefined);

  let calls = 0;
  const account = { address: ME, async sendTransaction() { calls++; return { transactionHash: "0x" }; }, async signTypedData() { calls++; return "0x"; } };
  const e = await failure(cdpSigner({ account }).sendTransaction({ kind: "evm_tx", chain: "bnb", chain_id: 56, from: null, to: DEST, data: "0x", value: "1" })) as Error & { notSent?: boolean };
  names(e.message, ...Object.keys(CDP_NETWORKS));
  assert.equal(e.notSent, true);
  assert.equal(calls, 0);
});

test("the CDP compiler refuses bnb, keeps the other chains, and says which", () => {
  const only = compileCdpPolicy(pol(MAINNET_BNB), { address: ME });
  assert.deepEqual(only.document.rules.map((r) => r.action), ["reject"]);
  const both = compileCdpPolicy(pol({ network: "mainnet", allow_chains: ["base", "bnb"] }), { address: ME });
  assert.deepEqual(both.document.rules.map((r) => JSON.stringify(r.criteria)), ['[{"type":"evmNetwork","networks":["base"],"operator":"in"}]']);
  for (const r of [only, both]) {
    const note = r.not_compiled.find((x) => x.field === "allow_chains" && /BNB Chain/.test(x.reason));
    assert.ok(note, JSON.stringify(r.not_compiled));
    names(note.reason, "base", "polygon");
  }
});

class OneSend extends ActionProvider<WalletProvider> {
  constructor() { super("one", []); }
  supportsNetwork = () => true;
  override getActions(): Action[] { return []; }
}

test("AgentKit: the installed SDK has no network id for 56, so the bridge refuses bnb", async () => {
  const { CHAIN_ID_TO_NETWORK_ID } = createRequire(join(PKG_ROOT, "package.json"))("@coinbase/agentkit") as { CHAIN_ID_TO_NETWORK_ID: Record<number, string> };
  assert.equal(CHAIN_ID_TO_NETWORK_ID[56], undefined);
  assert.equal(CHAIN_ID_TO_NETWORK_ID[8453], AGENTKIT_NETWORK_IDS.base);
  const e = await failure(() => fromAgentKitProvider(new OneSend(), { chain: "bnb" as never }));
  assert.ok(e instanceof ActionInputError);
  names(e.message, ...Object.keys(AGENTKIT_NETWORK_IDS));
});

// ── 6. a policy that does not name BNB does not start allowing it ───────────────

/** Verbatim from the 0.1.1 release commit: the policy.json its Scaffold-ETH and AgentKit examples ship. */
const RELEASED = {
  "scaffold-eth": { schema: "sato.policy/v1", version: 1, network: "fork", allow_chains: ["base"], max_usd_per_trade: 25, max_usd_per_day: 100, max_slippage_bps: 100, intent_ttl_s: 300, unknown_verdict: "refuse", human_approval: true },
  agentkit: { schema: "sato.policy/v1", version: 1, network: "testnet", allow_chains: ["base-sepolia"], max_usd_per_trade: 5, max_usd_per_day: 20, max_slippage_bps: 100, intent_ttl_s: 300, unknown_verdict: "refuse", human_approval: true },
};
/** Policies that say nothing about BNB Chain, from the default to the most permissive file 0.1.1 accepted. */
const SILENT: Record<string, SatoPolicy> = {
  "the default policy": pol(),
  "0.1.1 scaffold-eth example": pol(RELEASED["scaffold-eth"]),
  "0.1.1 agentkit example": pol(RELEASED.agentkit),
  "mainnet, every chain": pol({ network: "mainnet" }),
  "mainnet, unknowns allowed": pol({ network: "mainnet", unknown_verdict: "allow" }),
  "mainnet, bnb named only in other fields": pol({ network: "mainnet", allow_recipients: [`bnb:${DEST}`], allow_contracts: [`bnb:${USDT_BNB}`], allow_tokens: ["bnb:BNB", `bnb:${USDT_BNB}`], max_per_trade: { "bnb:BNB": "100" } }),
};

for (const [name, policy] of Object.entries(SILENT)) {
  test(`${name}: every way to prepare on bnb is refused, and execute refuses too`, async () => {
    const { kit, sent } = await kitOn(policy);
    const inputs: [string, Record<string, unknown>][] = [
      ["goat.send.native", { to: DEST, amount: "1" }],
      ["goat.send.token", { to: DEST, amount: "1" }],
      ["token.approvals.revoke", { chain: "bnb", owner: ME, token: USDT_BNB, spender: DEST }],
    ];
    for (const [action, input] of inputs) {
      const p = await kit.prepare(action, input);
      assert.equal(p.policy.ok, false, action);
      const r = p.policy.refusals.find((x) => x.rule === "chain_allowlist");
      assert.ok(r, `${action}: ${JSON.stringify(p.policy.refusals)}`);
      assert.equal(r.observed, "bnb");
      await assert.rejects(kit.execute({ intent_id: p.intent_id }), action);
    }
    assert.deepEqual(sent, []);
  });

  test(`${name}: no compiled signer policy names chain id 56 or one of its addresses`, () => {
    for (const network of [undefined, "bnb"] as const) {
      const opts = { address: ME, ...(network ? { network } : {}) };
      const privy = compilePrivyPolicy(policy, opts), turnkey = compileTurnkeyPolicy(policy, opts), cdp = compileCdpPolicy(policy, opts);
      for (const r of [privy, turnkey, cdp]) {
        const doc = JSON.stringify(r.document).toLowerCase();
        assert.doesNotMatch(doc, /"56"|== 56\b/);
        assert.ok(!doc.includes(DEST) && !doc.includes(USDT_BNB.toLowerCase()), doc);
      }
      if (network) {
        assert.ok(privy.document.rules.every((r) => r.action !== "ALLOW"));
        assert.ok(turnkey.document.policies.every((p) => p.effect !== "EFFECT_ALLOW"));
        assert.ok(cdp.document.rules.every((r) => r.action !== "accept"));
      }
    }
  });
}

test("an empty allow_chains tells the owner how to allow bnb, and still means any other chain", () => {
  const facts = (chain: string): PreflightFacts => ({ action: "x", chain: chain as PreflightFacts["chain"],network: "mainnet", ttl_s: 60, simulation: okSim, usd_value: 1, usd_spent_today: 0 });
  const p = pol({ network: "mainnet" });
  const r = evaluatePreflight(p, facts("bnb")).refusals;
  assert.equal(r.length, 1);
  assert.match(r[0]!.message, /BNB Chain/);
  assert.match(r[0]!.message, /"bnb"/);
  assert.match(r[0]!.message, /every other chain you use/);
  assert.equal(evaluatePreflight(p, facts("BNB")).ok, false);
  for (const c of ODA_CHAINS) if (!OPT_IN_CHAINS.has(c)) assert.equal(evaluatePreflight(p, facts(c)).ok, true, c);
  assert.deepEqual([...OPT_IN_CHAINS], ["bnb"]);
  assert.equal(evaluatePreflight(pol(MAINNET_BNB), facts("bnb")).ok, true);
  assert.equal(evaluatePreflight(pol({ network: "mainnet", allow_chains: ["base", "bnb"] }), facts("base")).ok, true);
});

test("a compiled document with no chain condition says it admits chain id 56 too, as before", () => {
  for (const c of [compilePrivyPolicy, compileTurnkeyPolicy, compileCdpPolicy]) {
    const note = (p: SatoPolicy) => c(p, { address: ME }).not_compiled.some((x) => x.field === "allow_chains" && /BNB Chain/.test(x.reason));
    assert.equal(note(pol({ network: "mainnet" })), true);
    assert.equal(note(pol({ network: "mainnet", allow_chains: ["base"] })), false);
  }
});

test("naming bnb allows it, under mainnet only", async () => {
  const ok = await kitOn(pol(MAINNET_BNB));
  const p = await ok.kit.prepare("goat.send.native", { to: DEST, amount: "1" });
  assert.equal(p.policy.ok, true, JSON.stringify(p.policy));
  assert.equal((await ok.kit.execute({ intent_id: p.intent_id })).status, "executed");
  const test_ = await kitOn(pol({ network: "testnet", allow_chains: ["bnb"] }));
  assert.deepEqual(rules(await test_.kit.prepare("goat.send.native", { to: DEST, amount: "1" })), ["network_mainnet_not_enabled"]);
});

test("research mode offers reads on bnb and nothing that prepares or sends there", async () => {
  const { client: rpc } = fakeClient({ getBalance: async () => ONE, getBlockNumber: async () => 1n });
  const kit: Kit = createKit({ policy: pol(), rpc: () => rpc, secret: SECRET, clock: () => FIXED_NOW, actions: coreActions() as AnyAction[] });
  const server = createKitMcpServer(kit, { mode: "research", toolsets: "all", policy: pol(), actions: coreActions() });
  const c = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await c.connect(b);
  try {
    const onBnb = (await c.listTools()).tools.filter((t) => JSON.stringify(t.inputSchema).includes('"bnb"'));
    assert.deepEqual(onBnb.map((t) => t.name).sort(), ["chain_read", "token_approvals_list", "tx_simulate"]);
    for (const t of onBnb) assert.equal(t.annotations?.readOnlyHint, true, t.name);
    for (const [name, args] of [
      ["token_approvals_revoke", { chain: "bnb", owner: ME, token: USDT_BNB, spender: DEST }],
      ["execute", { intent_id: `si_${"a".repeat(43)}` }],
      ["swap_quote", { chain: "bnb", sell_token: USDT_BNB, buy_token: DEST, sell_amount: "1" }],
    ] as const) {
      assert.equal((await c.callTool({ name, arguments: args })).isError, true, name);
    }
    assert.notEqual((await c.callTool({ name: "chain_read", arguments: { chain: "bnb", kind: "native_balance", address: ME } })).isError, true);
  } finally {
    await c.close();
    await server.close();
  }
});

// ── 6b. the payload decides, not the chain an action reports ────────────────────

const evmOn = (chain: string, chain_id: number): UnsignedEvmTx => ({ kind: "evm_tx", chain, chain_id, from: null, to: DEST, data: "0x", value: "1" });
const DOMAIN_TYPE = [{ name: "name", type: "string" }, { name: "chainId", type: "uint256" }];
const typedOn = (chain: string, chain_id: number, chainId: unknown, declared = false): UnsignedTypedData => ({
  kind: "typed_data", chain, chain_id, signer: ME, domain: { name: "x", ...(chainId === undefined ? {} : { chainId }) },
  types: { Note: [{ name: "n", type: "uint256" }], ...(declared ? { EIP712Domain: DOMAIN_TYPE } : {}) }, primaryType: "Note", message: { n: "1" }, submit: null,
});
const x402On = (network: string): UnsignedPayload => ({ kind: "x402_payment", network, resource: "https://shop.example/x", pay_to: DEST, asset: USDT_BNB, amount: "1" });

/** A kit whose only action is the caller's own: it returns `unsigned` and reports `chain`, whatever the payload is for. */
function ownAction(policy: SatoPolicy, unsigned: UnsignedPayload, chain: string, o: { evaluate?: EvaluatePreflight; intents?: IntentStore } = {}) {
  const calls: string[] = [];
  const intents = o.intents ?? memoryIntentStore();
  const receipts = memoryReceiptLog();
  const act: PrepareAction<object> = {
    descriptor: descriptor("test.own", ["sign", "broadcast"]),
    async build() {
      return { params: {}, unsigned, facts: { action: "test.own", chain: chain as PreflightFacts["chain"], network: "mainnet", usd_value: 1, usd_spent_today: 0 }, summary: "Own", fee_disclosure: null };
    },
  };
  const signer = {
    ...fakeSigner([]),
    async sendTransaction() { calls.push("tx"); return { tx_hash: `0x${"1".repeat(64)}` as const }; },
    async signTypedData() { calls.push("typed"); return `0x${"1".repeat(130)}` as const; },
  };
  const { client } = fakeClient({});
  const kit = createKit({ policy, rpc: () => client, secret: SECRET, clock: () => FIXED_NOW, signer, actions: [act] as AnyAction[], intents, receipts, simulate: async () => okSim, ...(o.evaluate ? { evaluate: o.evaluate } : {}) });
  return { kit, calls, intents, receipts };
}
const chainRefusals = (list: readonly Refusal[]) => list.filter((r) => r.rule === "chain_allowlist");
const allOk: EvaluatePreflight = () => ({ ok: true, refusals: [] });

/** Prepare refuses, execute refuses, the signer is never called and the intent is not consumed. */
async function refusedBothWays(t: ReturnType<typeof ownAction>, what: string): Promise<Refusal[]> {
  const p = await t.kit.prepare("test.own", {});
  assert.equal(p.policy.ok, false, `${what}: prepare allowed it`);
  assert.ok(chainRefusals(p.policy.refusals).length > 0, `${what}: ${JSON.stringify(p.policy.refusals)}`);
  await executeRefused(t, p.intent_id, what);
  // An intent with this payload whose stored verdict says ok, as one prepared before this check would.
  await executeRefused(t, await storedAsAllowed(t.intents, p.intent_id), `${what}, allowed at prepare`);
  return p.policy.refusals;
}

async function executeRefused(t: ReturnType<typeof ownAction>, id: string, what: string): Promise<void> {
  const e = await t.kit.execute({ intent_id: id }).then(() => null, (x: unknown) => x as Error & { refusals?: Refusal[] });
  assert.ok(e, `${what}: execute allowed it`);
  // execute pays no x402 payment on this chain, and says so before it reads the policy again.
  if (!/x402 payments/.test(e.message)) assert.ok(chainRefusals(e.refusals ?? []).length > 0, `${what}: ${e.message}`);
  assert.deepEqual(t.calls, [], `${what}: the signer was called`);
  assert.equal(await t.intents.consumed!(id), false, `${what}: consumed`);
  assert.ok((await t.receipts.read()).every((r) => r.status === "refused"), `${what}: a receipt says it was sent`);
}

async function storedAsAllowed(intents: IntentStore, id: string): Promise<string> {
  const r = (await intents.get(id))!;
  const policy = { ok: true, refusals: [] };
  const params = { ...(r.params as object), verdict: policy };
  const params_digest = paramsDigest(params);
  const nonce = newNonce();
  const intent_id = computeIntentId(SECRET, { action: r.intent.action, params_digest, expires_at: r.intent.expires_at, nonce });
  await intents.put({ ...r, intent: { ...r.intent, intent_id, policy }, params, params_digest, nonce });
  return intent_id;
}

const FALSE_NAMES = ["base", "bsc", "eip155:56", "56"];
const LISTS = [[], ["base"], ["bnb"]];

test("a payload for BNB Chain is refused under another reported chain, at prepare and at execute", async () => {
  const payloads: Array<[string, UnsignedPayload]> = [
    ["bnb/56", evmOn("bnb", 56)],
    ["base/56", evmOn("base", 56)],
    ["typed data, all 56", typedOn("bnb", 56, 56)],
    ["typed data, domain 56", typedOn("base", 8453, 56)],
    ["typed data, domain \"56\"", typedOn("base", 8453, "56", true)],
    ["typed data, domain \"0x38\"", typedOn("base", 8453, "0x38", true)],
    ["typed data, domain \"56\" left out of the signature", typedOn("base", 8453, "56")],
    ["x402 eip155:56", x402On("eip155:56")],
    ["x402 bsc", x402On("bsc")],
    ["x402 BNB", x402On("BNB")],
  ];
  for (const [name, unsigned] of payloads) {
    for (const chain of FALSE_NAMES) {
      for (const allow_chains of LISTS) {
        const what = `${name}, facts ${chain}, allow_chains [${allow_chains}]`;
        const refusals = await refusedBothWays(ownAction(pol({ network: "mainnet", allow_chains }), unsigned, chain), what);
        const named = chainRefusals(refusals).filter((r) => /BNB Chain \(bnb\)/.test(r.message));
        assert.equal(named.length, 1, `${what}: ${JSON.stringify(refusals)}`);
      }
    }
  }
});

test("a fork or testnet policy that does not list bnb refuses the payload at prepare too", async () => {
  for (const network of ["fork", "testnet"]) {
    for (const u of [evmOn("bnb", 56), evmOn("base-sepolia", 56)]) await refusedBothWays(ownAction(pol({ network }), u, "base-sepolia"), `${network} ${u.chain}`);
  }
});

test("a custom evaluate cannot drop the BNB Chain rule", async () => {
  for (const chain of ["bnb", ...FALSE_NAMES]) {
    for (const allow_chains of LISTS) {
      if (chain === "bnb" && allow_chains[0] === "bnb") continue; // the honest path, below
      const r = await refusedBothWays(ownAction(pol({ network: "mainnet", allow_chains }), evmOn("bnb", 56), chain, { evaluate: allOk }), `${chain} [${allow_chains}]`);
      assert.equal(r.length, 1);
    }
  }
});

test("a custom evaluate that changes the policy it was given changes nothing for the kit's own rules", async () => {
  const mine = pol({ network: "mainnet", allow_chains: ["base"] });
  const evaluate: EvaluatePreflight = (given) => {
    given.allow_chains = ["bnb"];
    given.network = "fork";
    return { ok: true, refusals: [] };
  };
  const r = await refusedBothWays(ownAction(mine, evmOn("bnb", 56), "bnb", { evaluate }), "changed policy");
  assert.deepEqual(r.map((x) => [x.rule, x.limit]), [["chain_allowlist", "base"]]);
  assert.deepEqual([mine.network, mine.allow_chains], ["mainnet", ["base"]]);
});

test("a payload that names BNB Chain and another chain is refused also when bnb is listed and reported", async () => {
  // A signer that goes by the name sends on Base; one that goes by the id sends on BNB Chain.
  for (const u of [evmOn("base", 56), evmOn("bnb", 8453), typedOn("base", 8453, 56), typedOn("bnb", 56, 1), typedOn("bnb", 56, "x")]) {
    const r = await refusedBothWays(ownAction(pol(MAINNET_BNB), u, "bnb"), JSON.stringify(u));
    assert.equal(r.length, 1);
    assert.match(r[0]!.message, /more than one chain/);
  }
});

test("a policy tightened after prepare is applied to the payload at execute", async () => {
  for (const evaluate of [undefined, allOk]) {
    for (const allow_chains of [[], ["base"]]) {
      const a = ownAction(pol(MAINNET_BNB), evmOn("bnb", 56), "bnb");
      const p = await a.kit.prepare("test.own", {});
      assert.equal(p.policy.ok, true, JSON.stringify(p.policy));
      const b = ownAction(pol({ network: "mainnet", allow_chains }), evmOn("bnb", 56), "bnb", { intents: a.intents, ...(evaluate ? { evaluate } : {}) });
      await executeRefused(b, p.intent_id, `tightened to [${allow_chains}]`);
      // Nothing was consumed: under the first policy it still runs.
      assert.equal((await a.kit.execute({ intent_id: p.intent_id })).status, "executed");
      assert.deepEqual(a.calls, ["tx"]);
    }
  }
});

test("the same chain refusal is not listed twice, and an honest bnb payload still runs", async () => {
  for (const allow_chains of [[], ["base"]]) {
    const p = await ownAction(pol({ network: "mainnet", allow_chains }), evmOn("bnb", 56), "bnb").kit.prepare("test.own", {});
    assert.deepEqual(rules(p), ["chain_allowlist"]);
  }
  for (const [u, call] of [[evmOn("bnb", 56), "tx"], [typedOn("bnb", 56, 56), "typed"], [typedOn("bnb", 56, "56", true), "typed"]] as const) {
    for (const evaluate of [undefined, allOk]) {
      const t = ownAction(pol(MAINNET_BNB), u, "bnb", evaluate ? { evaluate } : {});
      const p = await t.kit.prepare("test.own", {});
      assert.equal(p.policy.ok, true, JSON.stringify(p.policy));
      assert.equal((await t.kit.execute({ intent_id: p.intent_id })).status, "executed");
      assert.deepEqual(t.calls, [call]);
    }
  }
  // A local fork (31337) of BNB Chain is still BNB Chain by name.
  assert.equal(bnbPayloadRefusal(pol(MAINNET_BNB), "bnb", evmOn("bnb", 31337)), null);
  assert.equal(bnbPayloadRefusal(pol(), "bnb", evmOn("bnb", 31337))?.rule, "chain_allowlist");
});

test("a bigint domain chain id is read too, and the kit stores no intent that holds one", async () => {
  assert.equal(bnbPayloadRefusal(pol({ network: "mainnet" }), "base", typedOn("base", 8453, 56n))?.rule, "chain_allowlist");
  const t = ownAction(pol({ network: "mainnet" }), typedOn("base", 8453, 56n), "base");
  await assert.rejects(t.kit.prepare("test.own", {}));
  assert.deepEqual(t.calls, []);
});

test("the rule adds nothing to a payload that does not name BNB Chain", () => {
  const p = pol({ network: "mainnet" });
  for (const u of [evmOn("base", 8453), evmOn("base", 137), evmOn("mychain", 5656), typedOn("base", 8453, 8453), typedOn("base", 8453, undefined), typedOn("base", 1, "x"), x402On("base"), x402On("eip155:5600")]) {
    for (const allow of [p, pol({ network: "mainnet", allow_chains: ["base"] }), pol(MAINNET_BNB)]) assert.equal(bnbPayloadRefusal(allow, "base", u), null, JSON.stringify(u, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
  }
});

test("owsSigner refuses a chain name and chain_id that disagree, before it signs", async () => {
  const signed: string[] = [];
  const key = privateKeyToAccount(generatePrivateKey());
  const wallet = { ...key, async signTransaction(...a: Parameters<typeof key.signTransaction>) { signed.push("tx"); return key.signTransaction(...a); } };
  const asked: string[] = [];
  const client = (id: number) => createPublicClient({ transport: custom({ async request({ method }: { method: string }) {
    asked.push(method);
    if (method === "eth_chainId") return `0x${id.toString(16)}`;
    if (method === "eth_sendRawTransaction") return `0x${"2".repeat(64)}`;
    if (method === "eth_getBlockByNumber") return { baseFeePerGas: "0x1", number: "0x1", gasLimit: "0x1c9c380", transactions: [] };
    return "0x5208";
  } }) }) as PublicClient;
  const send = (chain: string, id: number) => owsSigner({ wallet, rpc: () => client(id) }).sendTransaction(evmOn(chain, id));
  for (const [chain, id] of [["base", 56], ["bnb", 8453], ["base", 137], ["base-sepolia", 8453]] as const) {
    const e = await send(chain, id).then(() => null, (x: unknown) => x as Error);
    assert.ok(e, `${chain}/${id}`);
    assert.equal(isProvenNotSent(e), true);
    assert.match(e.message, new RegExp(`${chain}.*${EVM_CHAIN_IDS[chain]}.*${id}`));
  }
  assert.deepEqual([signed, asked], [[], []]);
  // A pair that agrees, a local fork (31337), and a chain the kit does not know go on as before.
  for (const [chain, id] of [["bnb", 56], ["base", 31337], ["mychain", 5656]] as const) await send(chain, id);
  assert.equal(signed.length, 3);
});

// ── 7. spellings ────────────────────────────────────────────────────────────────

test('"bnb" is the only spelling, as in the contract', async () => {
  assert.ok((ODA_CHAINS as readonly string[]).includes("bnb"));
  const { kit } = await kitOn(pol(MAINNET_BNB));
  for (const chain of ["bsc", "bnb-chain", "bnbchain", "binance", "BNB", "eip155:56", "56", 56]) {
    assert.ok(!(ODA_CHAINS as readonly unknown[]).includes(chain));
    await assert.rejects(kit.read("chain.read", { chain, kind: "native_balance", address: ME }), /chain must be one of .*bnb/, String(chain));
    await assert.rejects(fromGoatPlugin(sender, { chain: chain as never }), ActionInputError, String(chain));
  }
  // A policy that names another spelling has not named bnb.
  const wrong = await kitOn(pol({ network: "mainnet", allow_chains: ["bsc"] }));
  assert.deepEqual(rules(await wrong.kit.prepare("goat.send.native", { to: DEST, amount: "1" })), ["chain_allowlist"]);
});
