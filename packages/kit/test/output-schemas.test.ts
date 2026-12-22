// What a tool returns against the output schema it declares. The MCP SDK client checks this once it has
// listed the tools, and throws on a mismatch: an agent then sees an error for a call that worked. For
// `execute` that call sent a transaction. Offline: a real client, fake RPCs, throwaway keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { maxUint256 } from "viem";
import { resetHubKeyCache } from "../src/hub/signature.js";
import { ACTIONS_STATUS_URL, KIT_MODES, coreActions, createKit, swapPreviewAction, toolDefinitions } from "../src/index.js";
import { createKitMcpServer } from "../src/mcp/server.js";
import type { KitMcpServerOptions } from "../src/mcp/server.js";
import { memoryReceiptLog } from "../src/receipts/index.js";
import { RECEIPT_STATUSES } from "../src/spec/index.js";
import type { Receipt, SatoPolicy, UnsignedPayload } from "../src/spec/index.js";
import type { Kit, Signer, SolanaRpc } from "../src/types.js";
import { DEFAULT_POLICY, FIXED_NOW, fakeClient, fakeFetch, fixture } from "./fixtures/actions-harness.js";
import type { Route } from "./fixtures/actions-harness.js";
import { FX, PINNED, REQUEST, SIGNED_MS, captured, hub } from "./fixtures/preview-harness.js";
import { SECRET, T0, policy } from "./kit-fixtures.js";
import { evmTx, kitWith, note } from "./signer-conformance.js";
import { ACTIONS, SOL_SIG, STORE_KINDS, TTL_MS, TX_HASH, TYPED_SIG, inTemp, spendKit, stubSigner } from "./spend-fixtures.js";
import type { SpendKind } from "./spend-fixtures.js";

/** A client that has listed the tools, so that it checks every structuredContent from here on. */
async function listed(kit: Kit, opts: KitMcpServerOptions = {}) {
  const server = createKitMcpServer(kit, { policy, ...opts });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const { tools } = await client.listTools();
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  return { tools, call, close: async () => { await client.close(); await server.close(); } };
}
const memory = () => STORE_KINDS["memory store"]!("");
const posted = (async () => new Response("{}", { status: 201 })) as typeof fetch;

// ── a completed send is a result, not an error ──────────────────────────────────

for (const [kind, reference] of [
  ["evm_tx", { tx_hash: TX_HASH }],
  ["solana_tx", { tx_hash: null, signature: SOL_SIG }],
  ["typed_data", { tx_hash: null, typed_data_signature: TYPED_SIG }],
] as const) {
  test(`execute through an MCP client: a completed ${kind} send is a result, not an error`, async () => {
    const log: string[] = [];
    const kit = spendKit(memory(), stubSigner(log));
    const c = await listed(kit, { actions: ACTIONS });
    const p = await kit.prepare(`test.spend_${kind}`, { n: 1 });
    const r = await c.call("execute", { intent_id: p.intent_id });
    assert.deepEqual(log, [kind], "the signer was asked once");
    assert.notEqual(r.isError, true, JSON.stringify(r.content));
    const receipt = r.structuredContent as unknown as Receipt;
    assert.equal(receipt.status, "executed");
    for (const [k, v] of Object.entries(reference)) assert.equal((receipt as unknown as Record<string, unknown>)[k], v, k);
    await c.close();
  });
}

for (const [what, unsigned] of [
  ["a transaction", evmTx(null, { chain: "gnosis" as never, chain_id: 100 })],
  ["a message", { ...note("0x0000000000000000000000000000000000000001"), chain: "gnosis" as never, chain_id: 100, domain: { name: "x", chainId: 100 } }],
] as Array<[string, UnsignedPayload]>) {
  test(`execute through an MCP client: ${what} on a chain the kit has no name for is a result too`, () => inTemp(async (dir) => {
    const log: string[] = [];
    const kit = kitWith(dir, stubSigner(log), unsigned);
    const c = await listed(kit, { actions: [] });
    const p = await kit.prepare("test.conform", {});
    const r = await c.call("execute", { intent_id: p.intent_id });
    assert.equal(log.length, 1, JSON.stringify(r.content));
    assert.equal((r.structuredContent as unknown as Receipt).chain, "gnosis");
    await c.close();
  }));
}

// ── every tool, every shape its handler returns ─────────────────────────────────

const core = coreActions().map((a) => (a.descriptor.id === "swap.preview" ? swapPreviewAction({ timeoutMs: 40, pinned: PINNED }) : a));
const MAINNET: SatoPolicy = { ...DEFAULT_POLICY, network: "mainnet" };
/** Refuses every chain the cases below use. */
const NOWHERE: SatoPolicy = { ...MAINNET, allow_chains: ["sepolia"] };
type Rpc = Parameters<typeof fakeClient>[0];
const CHAIN: Rpc = { getBlockNumber: async () => 7n, call: async () => ({ data: "0x" }), estimateGas: async () => 21_000n, readContract: async () => 10n ** 30n, getBalance: async () => 5n };
const down = async (): Promise<never> => { throw new Error("unreachable"); };
const NO_RPC: Rpc = { getBlockNumber: down, call: down, estimateGas: down };

type Upstream = { routes?: Route[]; fetch?: typeof fetch; client?: Rpc; sol?: SolanaRpc; policy?: SatoPolicy; now?: number };
/** A kit over the real actions, with fake upstreams. `client` changes single RPC methods. */
const coreKit = (o: Upstream = {}): Kit => createKit({
  policy: o.policy ?? MAINNET, secret: SECRET, clock: () => o.now ?? FIXED_NOW, actions: core, fetch: o.fetch ?? fakeFetch(o.routes ?? []).fetch,
  rpc: () => fakeClient({ ...CHAIN, ...o.client }).client,
  solanaRpc: () => o.sol ?? { request: down },
});

/** One call: the shape it stands for, the kit behind it, its arguments, and a check that it did return that shape. */
type Case = {
  what: string; kit: () => Kit; is: (out: any) => boolean;
  args?: Record<string, unknown> | ((kit: Kit) => Promise<Record<string, unknown>>);
  /** What the nightly record answers. Unreachable by default. */
  record?: unknown;
};
const on = (what: string, args: Record<string, unknown>, o: Upstream, is: Case["is"]): Case => ({ what, args, kit: () => coreKit(o), is });

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const at = (host: string, body: unknown, status = 200): Route => ({ match: (u) => u.startsWith(`https://${host}/`), body, status });
const SATO = (name: string) => at("satohub.ai", fixture(name));
const LIFI = at("li.quest", fixture("lifi-quote.base.json"));
const LIFI_BRIDGE = at("li.quest", fixture("lifi-quote.bridge.base-arbitrum.json"));
const ALL_DOWN: Route[] = [{ match: () => true, body: { error: "down" }, status: 503 }];
const ZEROEX = at("api.0x.org", {
  liquidityAvailable: true, buyAmount: "3700000000000000", minBuyAmount: "3680000000000000",
  fees: { integratorFee: null, zeroExFee: { amount: "1500", token: USDC, type: "volume" }, gasFee: null }, route: { fills: [{ source: "Uniswap_V3" }] },
});
const JUPITER: Route[] = [
  { match: (u) => u.includes("jup.ag/swap/v1/quote") && u.includes("platformFeeBps"), body: fixture("jupiter-quote-fee.solana.json").body },
  { match: (u) => u.includes("jup.ag/swap/v1/quote"), body: fixture("jupiter-quote.solana.json").body },
  { match: (u) => u.includes("jup.ag/swap/v1/swap"), body: fixture("jupiter-swap.solana.json").body },
];
const SOL_ROUTES = [at("satohub.ai", fixture("sato-swap-recommend.solana.json").body), ...JUPITER];

/** A Solana RPC that answers what the reads, the transfer and a simulation ask. */
const solana = (over: Record<string, unknown> = {}): SolanaRpc => {
  const answers: Record<string, unknown> = {
    getBalance: fixture("solana-rpc.get-balance.json").result,
    getTokenAccountsByOwner: fixture("solana-rpc.token-accounts-by-owner.json").result,
    getAccountInfo: fixture("solana-rpc.account-info.mint.json").result,
    getLatestBlockhash: fixture("solana-rpc.latest-blockhash.devnet.json").result,
    simulateTransaction: { context: { slot: 99 }, value: { err: null, logs: [], unitsConsumed: 4321 } },
    ...over,
  };
  return { async request(method) { if (!(method in answers)) throw new Error(`${method} not stubbed`); return answers[method]; } };
};

const SWAP = { chain: "base", sell_token: USDC, buy_token: WETH, sell_amount: "10000000", slippage_bps: 50 };
const SWAP_ROUTES = [SATO("sato-swap-build-tx.base.json"), LIFI];
const BRIDGE = { from_chain: "base", to_chain: "arbitrum", from_token: USDC, to_token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", from_amount: "10000000", slippage_bps: 50 };
const BRIDGE_ROUTES = [SATO("sato-bridge-build-tx.base-arbitrum.json"), LIFI_BRIDGE];
const SOL_SWAP = { chain: "solana", input_mint: "SOL", output_mint: SOL_USDC, amount: "100000000" };
const SOL_SEND = { chain: "solana-devnet", from: WALLET, to: "GwRkq9EBWwcLNbFzYYGSKkgoBYo4grLvCV67dHoEZ4ZB", amount: "1000" };
const SAFE = fixture("safe-info.base-sepolia.json").body;
const SAFE_ARGS = { chain: "base-sepolia", safe_address: SAFE.address };
const PROPOSE = { ...SAFE_ARGS, signer: SAFE.owners[1], call: { to: A, value: "0" } };
const safeRoute = (over: object = {}): Route[] => [{ match: (u) => u.includes(`/safes/${SAFE.address}/`), body: { ...SAFE, ...over } }];
const X402: Route[] = [{ match: () => true, status: 402, body: {}, headers: { "PAYMENT-REQUIRED": fixture("x402-v2-payment-required.json").header } }];
const X402_ARGS = { url: "https://api.example.com/premium-data", max_amount_base_units: "20000" };
const VIEW = { kind: "contract_read", chain: "base", contract: A, abi: { type: "function", name: "ping", inputs: [], outputs: [], stateMutability: "view" } };

const refused: Case["is"] = (p) => p.policy.ok === false && p.policy.refusals.length > 0;
const answered: Case["is"] = (o) => o.quotes.length > 0 && o.quotes.every((q: any) => q.error === null);
const unanswered: Case["is"] = (o) => o.quotes.length > 0 && o.quotes.every((q: any) => q.error !== null);

/** The endings every EVM prepare has: simulated, reverted, no RPC for the simulation, and refused before one. */
const prepares = (args: Record<string, unknown>, routes: Route[] = []): Case[] => [
  on("simulated", args, { routes }, (p) => p.simulation.ok === true),
  on("the simulation reverted", args, { routes, client: { call: down, estimateGas: down } }, (p) => p.simulation.ok === false && p.simulation.gas_estimate === null),
  on("no RPC for the simulation", args, { routes, client: NO_RPC }, refused),
  on("refused", args, { routes, policy: NOWHERE }, refused),
];

/** A kit that spends through a stub signer, and the intent to execute. */
const spend = (what: string, kind: SpendKind, is: Case["is"], over: Partial<Signer> = {}): Case => ({
  what, is: (r) => r.status === "executed" && is(r),
  kit: () => spendKit(memory(), stubSigner([], over), { fetch: posted }),
  args: async (kit) => ({ intent_id: (await kit.prepare(`test.spend_${kind}`, { n: 1 })).intent_id }),
});
const LONG = `0x${"ab".repeat(4096)}` as const;

const preview = (what: string, answer: Parameters<typeof hub>[0], is: Case["is"], args: Record<string, unknown> = REQUEST): Case => ({
  what, args, is, kit: () => { resetHubKeyCache(); return coreKit({ fetch: hub(answer).fetch, now: SIGNED_MS + 1000 }); },
});
/** A captured Hub answer, asked for the way it was when it was captured. */
const previewed = (name: string, status: "preview" | "no_price"): Case => {
  const q = new URL(FX.answers[name]!.url).searchParams;
  const args = { chain: "base", sell_token: q.get("token_in"), buy_token: q.get("token_out") || WETH, sell_amount: q.get("amount") };
  return preview(name, captured(name), (o) => o.status === status && (o.estimated_buy_amount === null) === (status === "no_price"), args);
};

/** The nightly record, with every result it can hold. */
const RECORD = {
  schema: "sato.action-status/v1",
  actions: [
    { id: "sato-kit:chain.read", result: "green", last_green: "2026-09-25", failing_step: null, upstream_version: null },
    { id: "sato-kit:swap.quote", result: "red", last_green: null, failing_step: "build", upstream_version: "2.0.0" },
    { id: "sato-kit:swap.preview", result: "error", last_green: "not a date" },
    { id: "sato-kit:status", result: null },
  ],
};

const CASES: Record<string, Case[]> = {
  execute: [
    spend("an EVM transaction", "evm_tx", (r) => r.tx_hash === TX_HASH),
    spend("a Solana transaction", "solana_tx", (r) => r.tx_hash === null && r.signature === SOL_SIG),
    spend("a message", "typed_data", (r) => r.tx_hash === null && r.simulation === null && r.typed_data_signature === TYPED_SIG),
    spend("a contract wallet's long signature", "typed_data", (r) => r.typed_data_signature === LONG, { signTypedData: async () => LONG }),
    spend("a Safe proposal", "safe", (r) => r.tx_hash === null && /^0x[0-9a-f]{64}$/.test(r.safe_tx_hash)),
  ],
  // Every other state is in x402-pay.test.ts, over a real payment.
  payment: [
    {
      ...on("a payment not executed", {}, { routes: X402 }, (p) => p.signed === "no" && p.sent === "no" && !("resource" in p)),
      args: async (kit) => ({ intent_id: (await kit.prepare("x402.prepare", X402_ARGS)).intent_id }),
    },
  ],
  status: [
    on("the record unreachable", {}, {}, (s) => s.signer === "none" && s.status_source === "unreachable"),
    { ...on("the record reachable", {}, {}, (s) => ["green", "red", "error", "unknown", "not_listed"].every((x) => s.tools.some((t: any) => t.result === x))), record: RECORD },
  ],
  actions_search: [
    on("every action", {}, {}, (o) => o.results.length > 1),
    on("no match", { query: "no-such-action" }, {}, (o) => o.results.length === 0),
  ],
  actions_describe: [on("by id", { action: "chain.read" }, {}, (o) => o.descriptor.id === "chain.read"), on("by name", { action: "swap_quote" }, {}, (o) => o.descriptor.id === "swap.quote")],
  chain_read: [
    on("a block number", { kind: "block_number", chain: "base" }, {}, (o) => o.result === "7"),
    on("a balance", { kind: "native_balance", chain: "bnb", address: A }, {}, (o) => o.result === "5"),
    on("a token balance", { kind: "erc20_balance", chain: "base", token: USDC, owner: A }, {}, (o) => o.result === String(10n ** 30n)),
    on("an allowance", { kind: "erc20_allowance", chain: "base", token: USDC, owner: A, spender: B }, {}, (o) => o.result === String(10n ** 30n)),
    on("a struct", VIEW, { client: { readContract: async () => ({ a: 1n, b: [true, "x"] }) } }, (o) => o.result.a === "1"),
    on("false", VIEW, { client: { readContract: async () => false } }, (o) => o.result === false),
    on("a function that returns nothing", VIEW, { client: { readContract: async () => undefined } }, (o) => o.result === null),
  ],
  swap_quote: [
    on("Sato and a direct quote", SWAP, { routes: [SATO("sato-swap-recommend.base.json"), LIFI] }, answered),
    on("every venue failed", SWAP, { routes: ALL_DOWN }, unanswered),
    on("0x, asked directly", { ...SWAP, venue: "0x", zeroex_api_key: "test-key" }, { routes: [ZEROEX] }, answered),
  ],
  swap_prepare: [
    ...prepares({ ...SWAP, taker: A }, SWAP_ROUTES),
    on("the approval comes first", { ...SWAP, taker: A }, { routes: SWAP_ROUTES, client: { readContract: async () => 0n } }, (p) => p.unsigned.data.startsWith("0x095ea7b3")),
    on("LI.FI directly", { ...SWAP, taker: A, venue: "lifi" }, { routes: [LIFI] }, (p) => p.fee_disclosure.venue === "lifi"),
  ],
  swap_preview: [
    ...["preview", "preview_eth_out", "preview_unknown_token_out"].map((n) => previewed(n, "preview")),
    ...["no_quote", "no_quote_outage", "preview_failed", "rate_limited"].map((n) => previewed(n, "no_price")),
    preview("unreachable", () => { throw new TypeError("fetch failed"); }, (o) => o.reason === "unreachable"),
    preview("unreadable", { body: "<html>" }, (o) => o.reason === "unreadable_answer"),
    preview("unsigned", { body: { status: "preview", expected_out: "1" } }, (o) => o.reason === "signature_unverified"),
  ],
  bridge_quote: [
    on("Sato and a direct quote", BRIDGE, { routes: [SATO("sato-bridge-recommend.base-arbitrum.json"), LIFI_BRIDGE] }, answered),
    on("every venue failed", BRIDGE, { routes: ALL_DOWN }, unanswered),
  ],
  bridge_prepare: [
    ...prepares({ ...BRIDGE, from_address: A }, BRIDGE_ROUTES),
    on("the approval comes first", { ...BRIDGE, from_address: A }, { routes: BRIDGE_ROUTES, client: { readContract: async () => 0n } }, (p) => p.unsigned.data.startsWith("0x095ea7b3")),
  ],
  tx_simulate: [
    on("it would succeed", { chain: "base", to: A, data: "0x" }, {}, (o) => o.ok === true),
    on("it reverted", { chain: "base", to: A, data: "0x" }, { client: { call: down, estimateGas: down } }, (o) => o.ok === false && o.gas_estimate === null),
    on("no RPC", { chain: "base", to: A, data: "0x" }, { client: NO_RPC }, (o) => o.ok === false && o.error !== null),
  ],
  token_approvals_list: [
    on("erc20", { chain: "base", owner: A, token: USDC, spenders: [A, B] }, { client: { readContract: async (a: any) => (a.args[1] === A ? maxUint256 : 0n) } }, (o) => o.approvals[0].is_max_uint256 === true && o.approvals[0].approved_for_all === null),
    on("erc721", { chain: "ethereum", owner: A, token: B, kind: "erc721", spenders: [B] }, { client: { readContract: async () => true } }, (o) => o.approvals[0].allowance === null && o.approvals[0].approved_for_all === true),
  ],
  token_approvals_revoke: [
    ...prepares({ chain: "base", owner: A, token: USDC, spender: B }),
    on("the current approval unreadable", { chain: "base", owner: A, token: USDC, spender: B, kind: "erc721" }, { client: { readContract: down } }, (p) => /could not be read/.test(p.summary)),
  ],
  erc8004_lookup: [
    on("an owner with agents", { chain: "base", owner: A }, { client: { readContract: async () => 2n } }, (o) => o.registered && o.balance === "2" && o.agent_id === null),
    on("an owner with none", { chain: "base", owner: A }, { client: { readContract: async () => 0n } }, (o) => o.registered === false),
    on("an agent", { chain: "base", agent_id: "1" }, { client: { readContract: async (a: any) => (a.functionName === "ownerOf" ? A : "ipfs://x") } }, (o) => o.registered && o.owner === A && o.balance === null),
    on("no such agent", { chain: "base", agent_id: "999" }, { client: { readContract: async () => { throw new Error("execution reverted: ERC721NonexistentToken"); } } }, (o) => o.registered === false && o.owner === null && o.token_uri === null),
  ],
  erc8004_register: prepares({ chain: "base", owner: A, agent_uri: "https://example.com/agent.json" }),
  safe_info: [
    on("a Safe", SAFE_ARGS, { routes: safeRoute() }, (o) => o.owners.length > 0),
    on("no version, modules or guard stated", SAFE_ARGS, { routes: safeRoute({ version: undefined, modules: undefined, guard: undefined }) }, (o) => o.version === null && o.guard === null),
  ],
  safe_propose: [
    on("to sign", PROPOSE, { routes: safeRoute() }, (p) => p.simulation === null && p.unsigned.kind === "typed_data"),
    on("refused", PROPOSE, { routes: safeRoute(), policy: NOWHERE }, refused),
  ],
  x402_prepare: [
    on("to pay", X402_ARGS, { routes: X402 }, (p) => p.unsigned.kind === "x402_payment" && p.simulation === null && p.fee_disclosure === null),
    on("refused", X402_ARGS, { routes: X402, policy: { ...MAINNET, max_usd_per_trade: 0.001 } }, refused),
  ],
  solana_read: [
    on("a SOL balance", { chain: "solana", kind: "sol_balance", address: WALLET }, { sol: solana() }, (o) => o.decimals === 9),
    on("a token balance", { chain: "solana", kind: "token_balance", address: WALLET, mint: SOL_USDC }, { sol: solana() }, (o) => o.accounts.length === 2),
    on("no token account", { chain: "solana", kind: "token_balance", address: WALLET, mint: SOL_USDC }, { sol: solana({ getTokenAccountsByOwner: { context: { slot: 1 }, value: [] } }) }, (o) => !o.accounts?.length),
    on("an account", { chain: "solana", kind: "token_account", address: SOL_USDC }, { sol: solana() }, (o) => o.account !== null),
    on("no such account", { chain: "solana", kind: "token_account", address: WALLET }, { sol: solana({ getAccountInfo: { context: { slot: 1 }, value: null } }) }, (o) => o.amount === null),
  ],
  solana_transfer: [
    on("prepared", SOL_SEND, { sol: solana() }, (p) => p.unsigned.kind === "solana_tx" && p.fee_disclosure === null),
    on("refused", SOL_SEND, { sol: solana(), policy: NOWHERE }, refused),
  ],
  solana_swap_quote: [
    on("Sato and a direct quote", SOL_SWAP, { routes: SOL_ROUTES }, answered),
    on("every venue failed", SOL_SWAP, { routes: ALL_DOWN }, unanswered),
  ],
  solana_swap_prepare: [
    on("prepared", { ...SOL_SWAP, taker: WALLET }, { routes: SOL_ROUTES, sol: solana() }, (p) => p.unsigned.kind === "solana_tx" && p.fee_disclosure !== null),
    on("refused", { ...SOL_SWAP, taker: WALLET }, { routes: SOL_ROUTES, sol: solana(), policy: NOWHERE }, refused),
  ],
};

for (const mode of KIT_MODES) {
  test(`${mode}: every tool the server lists returns what its output schema declares`, async () => {
    const names = toolDefinitions({ actions: core, toolsets: "all", mode }).map((d) => d.name);
    // A new tool has to bring its shapes here.
    assert.deepEqual(names.filter((n) => !CASES[n]?.length), [], "tools with no case");
    const bad: string[] = [];
    for (const name of names) {
      for (const { what, kit: make, args, is, record } of CASES[name]!) {
        const kit = make();
        const c = await listed(kit, {
          mode, toolsets: "all", actions: core, actionsStatusUrl: ACTIONS_STATUS_URL,
          fetch: (async () => { if (!record) throw new Error("offline"); return new Response(JSON.stringify(record)); }) as typeof fetch,
        });
        assert.deepEqual(c.tools.map((t) => t.name), names);
        assert.ok(c.tools.every((t) => t.outputSchema), "every tool declares one");
        const input = typeof args === "function" ? await args(kit) : args ?? {};
        try {
          const r = await c.call(name, input);
          if (r.isError) bad.push(`${name}, ${what}: ${JSON.stringify(r.content)}`);
          else if (!is(r.structuredContent)) bad.push(`${name}, ${what}: not that shape: ${JSON.stringify(r.structuredContent).slice(0, 400)}`);
        } catch (e) {
          bad.push(`${name}, ${what}: ${(e as Error).message}`);
        }
        await c.close();
      }
    }
    assert.deepEqual(bad, []);
  });
}

// ── receipts, whatever their status ─────────────────────────────────────────────

test("a receipt of every status and payload matches the schema execute declares", async () => {
  const schema = toolDefinitions({ actions: core }).find((d) => d.name === "execute")!.outputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(schema as never);
  const seen: Receipt[] = [];
  const lost = async (): Promise<never> => { throw new Error("lost"); };
  for (const kind of ["evm_tx", "solana_tx", "typed_data", "safe"] as const) {
    const run = async (signer: Signer, wait = 0) => {
      let now = T0;
      const kit = spendKit(memory(), signer, { clock: () => now, fetch: posted });
      const { intent_id } = await kit.prepare(`test.spend_${kind}`, { n: 1 });
      now += wait;
      await kit.execute({ intent_id }).catch(() => undefined);
      await kit.prepare(`test.spend_${kind}`, { n: 2 }); // refused by the day's cap once the first is counted
      seen.push(...await kit.receipts.read());
    };
    await run(stubSigner([]));
    await run(stubSigner([], { sendTransaction: lost, signTypedData: lost, sendSolanaTransaction: lost }));
    await run(stubSigner([]), TTL_MS + 1);
  }
  // An x402 receipt names its network the way the seller did.
  const receipts = memoryReceiptLog();
  const kit = createKit({ policy: MAINNET, secret: SECRET, clock: () => FIXED_NOW, actions: core, fetch: fakeFetch(X402).fetch, rpc: () => fakeClient(CHAIN).client, receipts });
  await kit.prepare("x402.prepare", X402_ARGS);
  seen.push(...await receipts.read());
  assert.match(seen.at(-1)!.chain, /^eip155:/);

  assert.deepEqual([...new Set(seen.map((r) => r.status))].sort(), [...RECEIPT_STATUSES].sort());
  for (const r of seen) {
    const v = validate(JSON.parse(JSON.stringify(r)));
    assert.ok(v.valid, `${r.status} ${r.action}: ${v.errorMessage}`);
  }
});

// ── errors ──────────────────────────────────────────────────────────────────────

test("an error result carries no structuredContent, so a client reads it as the error it is", async () => {
  let now = T0;
  const lost = stubSigner([], { sendTransaction: async () => { throw new Error("lost"); } });
  const prepared = async (kit: Kit) => ({ intent_id: (await kit.prepare("test.spend_evm_tx", { n: 1 })).intent_id });
  const unknown = { intent_id: `si_${"A".repeat(43)}` };
  const cases: Array<[string, Kit, string, (kit: Kit) => Promise<Record<string, unknown>>, RegExp, KitMcpServerOptions?]> = [
    ["uncertain", spendKit(memory(), lost), "execute", prepared, /may have been sent/],
    ["expired", spendKit(memory(), stubSigner([]), { clock: () => now }), "execute", async (kit) => { const a = await prepared(kit); now += TTL_MS + 1; return a; }, /expired/],
    ["refused", spendKit(memory(), stubSigner([])), "execute", async (kit) => { await kit.execute(await prepared(kit)); return prepared(kit); }, /max_usd_per_day/],
    ["used", spendKit(memory(), stubSigner([])), "execute", async (kit) => { const a = await prepared(kit); await kit.execute(a); return a; }, /already used/],
    ["no signer", coreKit(), "execute", async (kit) => ({ intent_id: (await kit.prepare("erc8004.register", { chain: "base", owner: A, agent_uri: "https://example.com/a.json" })).intent_id }), /no signer configured/],
    ["an unknown intent", coreKit(), "execute", async () => unknown, /intent/],
    ["bad arguments", coreKit(), "execute", async () => ({}), /invalid arguments/],
    ["a read that threw", coreKit({ client: NO_RPC }), "chain_read", async () => ({ kind: "block_number", chain: "base" }), /unreachable/],
    ["refused before an intent was built", coreKit({ routes: X402, policy: NOWHERE }), "x402_prepare", async () => X402_ARGS, /chain_allowlist/],
    ["an unknown action", coreKit(), "actions_describe", async () => ({ action: "no.such" }), /no action/],
    ["not offered in research", coreKit(), "execute", async () => unknown, /does not offer/, { mode: "research" }],
  ];
  for (const [what, kit, tool, args, message, opts] of cases) {
    const c = await listed(kit, { toolsets: "all", actions: core, ...opts });
    const r = await c.call(tool, await args(kit));
    assert.equal(r.isError, true, what);
    assert.equal("structuredContent" in r, false, what);
    assert.match(JSON.stringify(r.content), message, what);
    await c.close();
  }
});
