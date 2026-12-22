// The network fact each prepare action records, through the real prepare path.
// The pre-flight refuses a mainnet intent unless the policy's network is
// mainnet, and it can only do that if the fact names the network of the CHAIN.
// A fact copied from the policy compares the policy with itself.
// Offline: recorded venue answers, a fake RPC, stub signers with no key.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { ActionProvider } from "@coinbase/agentkit";
import type { Action, WalletProvider } from "@coinbase/agentkit";
import { z as z3 } from "zod/v3";
import { coreActions } from "../src/index.js";
import { createKit } from "../src/kit.js";
import { fromAgentKitProvider } from "../src/adapters/agentkit.js";
import { fromGoatPlugin } from "../src/adapters/goat.js";
import type { GoatPlugin } from "../src/adapters/goat.js";
import { SAFE_TX_SERVICE_SHORT_NAMES, safeProposeAction } from "../src/safe/actions.js";
import { parsePolicyFile } from "../src/spec/index.js";
import type { PolicyNetwork, PreparedIntent, SatoPolicy } from "../src/spec/index.js";
import type { AnyAction, Signer } from "../src/types.js";
import { FIXED_NOW, PKG_ROOT, fakeClient, fakeFetch, fixture } from "./fixtures/actions-harness.js";
import type { Route } from "./fixtures/actions-harness.js";

const RULE = "network_mainnet_not_enabled";
const ME = "0x1111111111111111111111111111111111111111";
const DEST = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x4444444444444444444444444444444444444444";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_ARB = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
const WETH = "0x4200000000000000000000000000000000000006";
const SAFE_REC = fixture("safe-info.base-sepolia.json");
const X402_V2 = fixture("x402-v2-payment-required.json");

const NET: string[] = [];
const ORIG_FETCH = globalThis.fetch;
before(() => { globalThis.fetch = (async (u: unknown) => { NET.push(String(u)); throw new Error("no network in this test"); }) as typeof fetch; });
after(() => { globalThis.fetch = ORIG_FETCH; assert.deepEqual(NET, []); });

function policyOn(network: PolicyNetwork): SatoPolicy {
  const p = parsePolicyFile({ schema: "sato.policy/v1", version: 1, network });
  if (!p.ok) throw new Error(p.error);
  return p.policy;
}

/** One AgentKit action that sends one native transfer, on whatever chain it is consumed for. */
class OneSend extends ActionProvider<WalletProvider> {
  constructor() { super("one", []); }
  supportsNetwork = () => true;
  override getActions(w: WalletProvider): Action[] {
    const schema = z3.object({ to: z3.string().regex(/^0x[0-9a-fA-F]{40}$/) });
    return [{ name: "OneSend_pay", description: "Sends one wei.", schema: schema as any, invoke: async (a: any) => { await (w as any).sendTransaction({ to: a.to, value: 1n }); return "done"; } }];
  }
}

const goatOneSend = (): GoatPlugin => ({
  name: "one",
  supportsChain: (c) => c.type === "evm",
  getTools: (w: any) => [{
    name: "pay", description: "Sends one wei.", parameters: z3.object({ to: z3.string().regex(/^0x[0-9a-fA-F]{40}$/) }),
    execute: async (a: any) => { await w.sendTransaction({ to: a.to, value: 1n }); return "done"; },
  }],
});

type Case = {
  /** The file that records the fact. */
  caller: string;
  action: string;
  actions: (chain: string) => Promise<readonly AnyAction[]> | readonly AnyAction[];
  input: (chain: string) => Record<string, unknown>;
  routes?: (chain: string) => Route[];
  mainnet: string;
  /** null: the action's own input check admits mainnets only. */
  testnet: string | null;
  /** true: the payload goes to a real party whatever the policy says, so `fork` is judged like `testnet`. */
  noForkMode?: true;
};

const core = () => coreActions();
const lifi = (name: string): Route[] => [{ match: (u) => u.startsWith("https://li.quest/"), body: fixture(name) }];

const CASES: Case[] = [
  {
    caller: "actions/swap_prepare.ts", action: "swap.prepare", actions: core, mainnet: "base", testnet: null,
    input: (chain) => ({ chain, sell_token: USDC_BASE, buy_token: WETH, sell_amount: "10000000", slippage_bps: 50, taker: ME, venue: "lifi" }),
    routes: () => lifi("lifi-quote.base.json"),
  },
  {
    caller: "actions/bridge_prepare.ts", action: "bridge.prepare", actions: core, mainnet: "base", testnet: null,
    input: (chain) => ({ from_chain: chain, to_chain: "arbitrum", from_token: USDC_BASE, to_token: USDC_ARB, from_amount: "10000000", slippage_bps: 50, from_address: ME, venue: "lifi" }),
    routes: () => lifi("lifi-quote.bridge.base-arbitrum.json"),
  },
  {
    caller: "actions/erc8004_register.ts", action: "erc8004.register", actions: core, mainnet: "base", testnet: null,
    input: (chain) => ({ chain, owner: ME, agent_uri: "https://example.com/agent.json" }),
  },
  {
    caller: "actions/token_approvals_revoke.ts", action: "token.approvals.revoke", actions: core, mainnet: "base", testnet: "base-sepolia",
    input: (chain) => ({ chain, owner: ME, token: TOKEN, spender: DEST }),
  },
  {
    caller: "actions/x402_prepare.ts", action: "x402.prepare", actions: core, mainnet: "base", testnet: "base-sepolia", noForkMode: true,
    input: () => ({ url: "https://api.example.com/paid", max_amount_base_units: "50000" }),
    routes: (chain) => [chain === "base"
      ? { match: () => true, status: 402, body: fixture("x402-v1-body.json") }
      : { match: () => true, status: 402, body: {}, headers: { "PAYMENT-REQUIRED": X402_V2.header } }],
  },
  {
    caller: "adapters/agentkit-consume.ts", action: "agentkit.one.pay", mainnet: "base", testnet: "base-sepolia",
    actions: (chain) => fromAgentKitProvider(new OneSend(), { chain: chain as never }).actions,
    input: () => ({ to: DEST }),
  },
  {
    caller: "adapters/goat-consume.ts", action: "goat.one.pay", mainnet: "base", testnet: "base-sepolia",
    actions: async (chain) => (await fromGoatPlugin(goatOneSend(), { chain: chain as never })).actions,
    input: () => ({ to: DEST }),
  },
  {
    caller: "safe/actions.ts", action: "safe.propose", actions: () => [safeProposeAction()], mainnet: "base", testnet: "base-sepolia",
    input: (chain) => ({ chain, safe_address: SAFE_REC.body.address, signer: SAFE_REC.body.owners[1], call: { to: DEST, value: "0" } }),
    routes: (chain) => [{ match: (u) => u.includes(`/tx-service/${(SAFE_TX_SERVICE_SHORT_NAMES as Record<string, string>)[chain]}/`), body: SAFE_REC.body }],
  },
];

async function setup(c: Case, network: PolicyNetwork, chain: string) {
  const reached: unknown[] = [];
  const signer: Signer = {
    kind: "viem-local",
    testOnly: true, // a stub with no key: may run with the in-memory stores
    async address() { return ME; },
    async sendTransaction(t) { reached.push(t); return { tx_hash: `0x${"1".repeat(64)}` as `0x${string}` }; },
    async signTypedData(t) { reached.push(t); return `0x${"2".repeat(130)}` as `0x${string}`; },
  };
  const { client } = fakeClient({
    readContract: async () => 10n ** 30n, getBlockNumber: async () => 1n, call: async () => ({ data: "0x" }),
    estimateGas: async () => 21000n, getBalance: async () => 10n ** 20n,
  });
  const f = fakeFetch(c.routes?.(chain) ?? []);
  const kit = createKit({
    policy: policyOn(network), rpc: () => client, fetch: f.fetch, secret: new Uint8Array(32).fill(7),
    clock: () => FIXED_NOW, signer, actions: await c.actions(chain),
  });
  return { kit, reached, calls: f.calls };
}

const rules = (p: PreparedIntent) => p.policy.refusals.map((r) => r.rule).sort();

for (const c of CASES) {
  const refusing: PolicyNetwork[] = c.noForkMode ? ["testnet", "fork"] : ["testnet"];
  for (const network of refusing) {
    test(`${c.caller}: a ${network} policy refuses ${c.mainnet}, naming the network rule, and execute sends nothing`, async () => {
      const { kit, reached } = await setup(c, network, c.mainnet);
      const p = await kit.prepare(c.action, c.input(c.mainnet));
      assert.equal(p.policy.ok, false);
      const r = p.policy.refusals.find((x) => x.rule === RULE);
      assert.ok(r, `refusals: ${JSON.stringify(p.policy.refusals)}`);
      assert.equal(r.limit, network);
      assert.equal(r.observed, "mainnet");
      assert.deepEqual(rules(p), [RULE]);
      await assert.rejects(kit.execute({ intent_id: p.intent_id }));
      assert.equal(reached.length, 0);
    });
  }

  if (c.testnet) {
    const testnet = c.testnet;
    for (const network of refusing) {
      test(`${c.caller}: a ${network} policy does not meet the network rule on ${testnet}`, async () => {
        const { kit } = await setup(c, network, testnet);
        const p = await kit.prepare(c.action, c.input(testnet));
        assert.deepEqual(rules(p), []);
        assert.equal(p.policy.ok, true);
      });
    }
    test(`${c.caller}: a mainnet policy does not meet the network rule on ${testnet}`, async () => {
      const { kit } = await setup(c, "mainnet", testnet);
      assert.deepEqual(rules(await kit.prepare(c.action, c.input(testnet))), []);
    });
  } else {
    test(`${c.caller}: a testnet chain is an input error before any request, not a network refusal`, async () => {
      const { kit, calls } = await setup(c, "testnet", "base-sepolia");
      await assert.rejects(kit.prepare(c.action, c.input("base-sepolia")), (e: Error) => {
        assert.equal(e.name, "ActionInputError");
        assert.doesNotMatch(e.message, new RegExp(RULE));
        return true;
      });
      assert.equal(calls.length, 0);
    });
  }

  for (const network of c.noForkMode ? (["mainnet"] as const) : (["mainnet", "fork"] as const)) {
    test(`${c.caller}: a ${network} policy prepares on ${c.mainnet} as before`, async () => {
      const { kit } = await setup(c, network, c.mainnet);
      const p = await kit.prepare(c.action, c.input(c.mainnet));
      assert.deepEqual(rules(p), []);
      assert.equal(p.policy.ok, true);
    });
  }
}

test("bridge.prepare: a testnet on either side is an input error, so a mixed pair cannot be prepared", async () => {
  const c = CASES.find((x) => x.action === "bridge.prepare")!;
  const { kit, calls } = await setup(c, "testnet", "base");
  for (const pair of [{ from_chain: "base-sepolia", to_chain: "base" }, { from_chain: "base", to_chain: "base-sepolia" }]) {
    await assert.rejects(kit.prepare(c.action, { ...c.input("base"), ...pair }), { name: "ActionInputError" });
  }
  assert.equal(calls.length, 0);
});

test("no source file records the policy's own network as a fact", () => {
  const src = join(PKG_ROOT, "src");
  const hits: string[] = [];
  let read = 0;
  for (const e of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith(".ts")) continue;
    read++;
    const path = join(e.parentPath, e.name);
    readFileSync(path, "utf8").split("\n").forEach((line, i) => {
      if (/\bnetwork\s*:\s*(?:\w+\??\.)*policy\??\.network\b/.test(line)) hits.push(`${relative(src, path)}:${i + 1}`);
    });
  }
  assert.ok(read > 40, `read ${read} files`);
  assert.deepEqual(hits, [], "use networkFact(ctx.policy.network, chain) from src/policy/chain-network.ts");
});
