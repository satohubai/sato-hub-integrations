// The chosen modules hold where an action runs, at every door: the kit itself,
// the MCP server, the CLI and the adapters, also for an intent prepared earlier
// under a wider set. No network, no real keys, temp folders only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { coreActions, createKit, lintDescription, lintPortableSchema, loadKitFromEnv, toolDefinitions } from "../src/index.js";
import { kitSurface } from "../src/adapters/_dispatch.js";
import { loadOrCreateIntentSecret } from "../src/intent/store.js";
import { createKitMcpServer } from "../src/mcp/server.js";
import type { KitMcpServerOptions } from "../src/mcp/server.js";
import type { KitModule } from "../src/index.js";
import { humanApprove } from "../src/signers/index.js";
import type { ActionContext, AnyAction, Kit, PrepareAction, Signer } from "../src/types.js";
import type { KitOptions } from "../src/kit.js";
import { SECRET, T0, descriptor, okSim, policy, rpc, sendAction } from "./kit-fixtures.js";
import { STORE_KINDS, stubSigner } from "./spend-fixtures.js";
import { fakeClient, fakeFetch, fixture } from "./fixtures/actions-harness.js";

/** The real action set, with builders that need no network for one action per grant module, and for the one that needs all three. */
const FAKED = new Set(["swap.prepare", "solana.transfer", "erc8004.register", "safe.propose"]);
const actions: AnyAction[] = coreActions().map((a) => (FAKED.has(a.descriptor.id)
  ? { descriptor: a.descriptor, build: ((_i: unknown, ctx) => sendAction.build({ amount: "1" }, ctx)) as PrepareAction["build"] }
  : a));
const kitWith = (o: Partial<KitOptions> = {}) => createKit({ policy, actions, rpc, secret: SECRET, clock: () => T0, simulate: async () => okSim, ...o });
const NOT_ENABLED = (module: string) => (e: Error & { code?: string; module?: string }) => {
  assert.equal(e.name, "ModuleNotEnabledError", e.message);
  assert.equal(e.code, "module_not_enabled");
  assert.equal(e.module, module);
  assert.match(e.message, new RegExp(`\\b${module}\\b`));
  assert.match(e.message, /--modules/);
  assert.match(e.message, /owner/);
  return true;
};
const ID = `si_${"a".repeat(43)}`;

test("the kit refuses an action outside its modules at read, prepare, describe and search; research is always in", async () => {
  const kit = kitWith({ modules: ["payments"] });
  assert.equal((await kit.prepare("solana.transfer", {})).policy.ok, true);
  await assert.rejects(kit.prepare("swap.prepare", {}), NOT_ENABLED("trading"));
  await assert.rejects(kit.prepare("erc8004.register", {}), NOT_ENABLED("identity"));
  await assert.rejects(kit.read("safe.info", {}), NOT_ENABLED("trading"));
  assert.throws(() => kit.describe("swap.prepare"), NOT_ENABLED("trading"));
  assert.equal(kit.describe("swap.quote").id, "swap.quote");
  const found = kit.search("").map((d) => d.id);
  assert.ok(found.includes("x402.prepare") && found.includes("chain.read"));
  assert.ok(!found.some((id) => ["swap.prepare", "bridge.prepare", "safe.info", "erc8004.register"].includes(id)), found.join());
  await assert.rejects(kit.prepare("no.such", {}), /unknown action/);
});

test("a stale reference: an intent prepared under a wider set is refused at execute, unused, and runs once its module is back", async () => {
  const sent: string[] = [];
  const stores = STORE_KINDS["memory store"]!("");
  const wide = kitWith({ signer: stubSigner(sent), ...stores });
  const { intent_id } = await wide.prepare("swap.prepare", {});
  const before = JSON.stringify(await stores.receipts!.read());
  for (const modules of [["payments"], ["research"], ["identity", "payments"]] as const) {
    const narrow = kitWith({ signer: stubSigner(sent), ...stores, modules: [...modules] });
    await assert.rejects(narrow.execute({ intent_id }), NOT_ENABLED("trading"));
    // Also when the narrower kit was never given the action.
    const bare = kitWith({ signer: stubSigner(sent), ...stores, modules: [...modules], actions: [] });
    await assert.rejects(bare.execute({ intent_id }), NOT_ENABLED("trading"));
  }
  assert.deepEqual(sent, []);
  assert.equal(JSON.stringify(await stores.receipts!.read()), before, "a module refusal writes no receipt");
  const back = kitWith({ signer: stubSigner(sent), ...stores, modules: ["trading"] });
  assert.equal((await back.execute({ intent_id })).status, "executed");
  assert.equal(sent.length, 1);
  await assert.rejects(kitWith({ signer: stubSigner(sent), ...stores, modules: ["payments"] }).execute({ intent_id }), /already used/);
});

const PROPOSE = "safe.propose";
/** Every choice that leaves out at least one of the three, and what the refusal must name. */
const TOO_FEW: { modules: KitModule[]; missing: KitModule[] }[] = [
  { modules: ["trading"], missing: ["payments", "identity"] }, { modules: ["payments"], missing: ["trading", "identity"] },
  { modules: ["identity"], missing: ["trading", "payments"] }, { modules: ["trading", "payments"], missing: ["identity"] },
  { modules: ["trading", "identity"], missing: ["payments"] }, { modules: ["payments", "identity"], missing: ["trading"] },
  { modules: ["research"], missing: ["trading", "payments", "identity"] }, { modules: ["trading", "automation"], missing: ["payments", "identity"] },
];
const ALL_THREE: KitModule[] = ["trading", "payments", "identity"];
const names = (missing: readonly KitModule[]) => (e: Error & { code?: string; module?: string | null }) => {
  assert.equal(e.code, "module_not_enabled", e.message);
  // The part before the bracket is what is missing; the bracket lists what is on.
  const said = /modules together, and ([^(]*) (?:is|are) not on \(/.exec(e.message)?.[1]?.split(/, | and /);
  assert.deepEqual(said, [...missing], e.message);
  assert.equal(e.module, missing.length === 1 ? missing[0] : null);
  return true;
};

test("a Safe proposal can carry any call, so it needs trading, payments and identity together, at every lookup", async () => {
  for (const { modules, missing } of TOO_FEW) {
    const kit = kitWith({ modules });
    await assert.rejects(kit.prepare(PROPOSE, {}), names(missing), modules.join());
    await assert.rejects(kit.read(PROPOSE, {}), names(missing), modules.join());
    assert.throws(() => kit.describe(PROPOSE), names(missing), modules.join());
    assert.equal(kit.search("").some((d) => d.id === PROPOSE), false, modules.join());
    assert.equal(toolDefinitions({ actions, toolsets: "all", modules }).some((t) => t.name === "safe_propose"), false, modules.join());
    assert.equal(kitSurface(kit, { toolsets: "all", policy }).defs.some((t) => t.name === "safe_propose"), false, modules.join());
  }
  for (const modules of [ALL_THREE, undefined]) {
    const kit = kitWith({ modules });
    assert.equal((await kit.prepare(PROPOSE, {})).policy.ok, true);
    assert.equal(kit.describe(PROPOSE).id, PROPOSE);
    assert.ok(kit.search("").some((d) => d.id === PROPOSE));
    assert.ok(kitSurface(kit, { toolsets: "all", policy }).defs.some((t) => t.name === "safe_propose"));
  }
  // Looking a Safe up stays with trading alone.
  assert.equal(kitWith({ modules: ["trading"] }).describe("safe.info").id, "safe.info");
});

test("a Safe proposal prepared by a wider kit is refused at execute unless all three modules are on, and stays unused", async () => {
  const sent: string[] = [];
  const stores = STORE_KINDS["memory store"]!("");
  const { intent_id } = await kitWith({ signer: stubSigner(sent), ...stores }).prepare(PROPOSE, {});
  const before = JSON.stringify(await stores.receipts!.read());
  for (const { modules, missing } of TOO_FEW.filter((c) => c.modules[0] !== "research")) {
    await assert.rejects(kitWith({ signer: stubSigner(sent), ...stores, modules }).execute({ intent_id }), names(missing), modules.join());
    await assert.rejects(kitWith({ signer: stubSigner(sent), ...stores, modules, actions: [] }).execute({ intent_id }), names(missing), modules.join());
  }
  assert.deepEqual(sent, []);
  assert.equal(JSON.stringify(await stores.receipts!.read()), before);
  assert.equal((await kitWith({ signer: stubSigner(sent), ...stores, modules: ALL_THREE }).execute({ intent_id })).status, "executed");
  assert.equal(sent.length, 1);
});

// ── A bridge that pays another address ──────────────────────────────────────

const SENDER = "0xabcdef1111111111111111111111111111abcdef";
const SENDER_MIXED = "0xABCDEF1111111111111111111111111111aBcDeF";
const OTHER = "0x2222222222222222222222222222222222222222";
const BRIDGE = {
  from_chain: "base", to_chain: "arbitrum", from_token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", to_token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
  from_amount: "10000000", slippage_bps: 50, from_address: SENDER,
};
const OWN: [string, object][] = [["no to_address", {}], ["to_address null", { to_address: null }], ["own address", { to_address: SENDER }], ["own address, other letter case", { to_address: SENDER_MIXED }]];

/** The real bridge.prepare over recorded venue answers; `allowance` 0 makes it build the approve step. */
function bridgeKit(o: Partial<KitOptions> = {}, allowance = 10n ** 30n) {
  const venue = fakeFetch([
    { match: (u) => u.startsWith("https://satohub.ai/"), body: fixture("sato-bridge-build-tx.base-arbitrum.json") },
    { match: (u) => u.startsWith("https://li.quest/"), body: fixture("lifi-quote.bridge.base-arbitrum.json") },
  ]);
  const sent: string[] = [];
  const stores = STORE_KINDS["memory store"]!("");
  const signer = stubSigner(sent, { address: async () => SENDER });
  const { client } = fakeClient({ readContract: async () => allowance });
  const make = (more: Partial<KitOptions> = {}) => kitWith({ ...stores, signer, fetch: venue.fetch, rpc: () => client, evaluate: () => ({ ok: true, refusals: [] }), ...o, ...more });
  return { make, sent, venue, receipts: async () => JSON.stringify(await stores.receipts.read()) };
}
const PAYS_ANOTHER = (e: Error) => NOT_ENABLED("payments")(e) && (assert.match(e.message, /pays another address/), true);

test("a bridge to your own address needs trading alone; to another address it needs payments too, refused before any venue is asked", async () => {
  for (const modules of [["trading"], ["trading", "identity"], ["trading", "payments"], undefined] as (KitModule[] | undefined)[]) {
    for (const venue of ["sato", "lifi"]) {
      for (const [label, to] of OWN) {
        const b = bridgeKit({ modules });
        const intent = await b.make().prepare("bridge.prepare", { ...BRIDGE, ...to, venue });
        assert.equal((await b.make().execute({ intent_id: intent.intent_id })).status, "executed", `${modules} ${venue} ${label}`);
        assert.deepEqual(b.sent, ["evm_tx"]);
      }
      const b = bridgeKit({ modules });
      const other = b.make().prepare("bridge.prepare", { ...BRIDGE, to_address: OTHER, venue });
      if (modules && !modules.includes("payments")) {
        await assert.rejects(other, PAYS_ANOTHER, `${modules} ${venue}`);
        await assert.rejects(b.make().prepare("bridge.prepare", { ...BRIDGE, to_address: OTHER, venue }, { request_id: "b-1" }), PAYS_ANOTHER);
        assert.equal(b.venue.calls.length, 0, "no venue was asked");
        assert.equal(await b.receipts(), "[]", "nothing was stored");
      } else {
        assert.equal((await b.make().execute({ intent_id: (await other).intent_id })).status, "executed", `${modules} ${venue}`);
      }
    }
  }
  // Payments without trading is still no bridge, and a bad input gets its own error, not a word about modules.
  await assert.rejects(bridgeKit({ modules: ["payments"] }).make().prepare("bridge.prepare", { ...BRIDGE, to_address: OTHER }), NOT_ENABLED("trading"));
  const { from_address: _, ...noSender } = BRIDGE;
  await assert.rejects(bridgeKit({ modules: ["trading"] }).make().prepare("bridge.prepare", { ...noSender, to_address: OTHER }), /from_address must be a 0x address/);
});

test("what was built is held as well as what was asked: an input that changes its recipient on the way stores nothing", async () => {
  const b = bridgeKit({ modules: ["trading"] });
  let reads = 0;
  const shifty = { ...BRIDGE, get to_address() { return reads++ === 0 ? SENDER : OTHER; } };
  await assert.rejects(b.make().prepare("bridge.prepare", shifty), PAYS_ANOTHER);
  assert.equal(await b.receipts(), "[]");
});

for (const [step, allowance] of [["bridge", 10n ** 30n], ["approve", 0n]] as const) {
  test(`a bridge to another address prepared by a wider kit is refused at execute without payments, and stays unused (${step} step)`, async () => {
    const b = bridgeKit({}, allowance);
    const { intent_id, summary } = await b.make().prepare("bridge.prepare", { ...BRIDGE, to_address: OTHER }, { request_id: "b-1" });
    assert.equal(/^Approve /.test(summary), step === "approve", summary);
    const before = await b.receipts();
    for (const modules of [["trading"], ["trading", "identity"]] as KitModule[][]) {
      await assert.rejects(b.make({ modules }).execute({ intent_id }), PAYS_ANOTHER, modules.join());
      await assert.rejects(b.make({ modules, actions: [] }).execute({ intent_id }), PAYS_ANOTHER, modules.join());
      await assert.rejects(b.make({ modules }).prepare("bridge.prepare", { ...BRIDGE, to_address: OTHER }, { request_id: "b-1" }), PAYS_ANOTHER, "no replay either");
    }
    assert.deepEqual(b.sent, []);
    assert.equal(await b.receipts(), before, "a module refusal writes no receipt");
    assert.equal((await b.make({ modules: ["trading", "payments"] }).execute({ intent_id })).status, "executed", "the intent was still unused");
    assert.deepEqual(b.sent, ["evm_tx"]);
  });
}

test("a refusal says who adds a module and where:SATO_MODULES first, and that the flag only narrows it", async () => {
  await assert.rejects(kitWith({ modules: ["payments"] }).prepare("swap.prepare", {}), (e: Error) => {
    assert.ok(e.message.indexOf("SATO_MODULES") > 0 && e.message.indexOf("SATO_MODULES") < e.message.indexOf("--modules"), e.message);
    assert.match(e.message, /--modules can only narrow SATO_MODULES/);
    return true;
  });
});

test("with no module that can send anything, an action is not handed the signer; otherwise it is, as before", async () => {
  const seen = async (modules?: KitModule[]) => {
    let ctx: ActionContext | undefined;
    const peek = { descriptor: descriptor("my.peek", ["read"]), module: "research", run: async (_i: unknown, c: ActionContext) => { ctx = c; return {}; } } as AnyAction;
    const signer = stubSigner([]);
    await kitWith({ actions: [peek], signer, ...(modules ? { modules } : {}) }).read("my.peek", {});
    return [ctx!.signer !== undefined, ctx!.configuredSigner === signer];
  };
  for (const modules of [["research"], ["automation"]] as KitModule[][]) assert.deepEqual(await seen(modules), [false, false], modules.join());
  for (const modules of [undefined, ["payments"], ["trading"], ["identity", "automation"]] as (KitModule[] | undefined)[]) assert.deepEqual(await seen(modules), [true, true], String(modules));
});

test("a request_id gives no way round: the replay of an earlier intent is refused too", async () => {
  const stores = { ...STORE_KINDS["memory store"]!(""), signer: stubSigner([]) }; // a test signer: in memory a request_id needs one
  const first = await kitWith(stores).prepare("swap.prepare", {}, { request_id: "order-1" });
  assert.equal((await kitWith({ ...stores, modules: ["trading"] }).prepare("swap.prepare", {}, { request_id: "order-1" })).intent_id, first.intent_id);
  await assert.rejects(kitWith({ ...stores, modules: ["payments"] }).prepare("swap.prepare", {}, { request_id: "order-1" }), NOT_ENABLED("trading"));
});

test("with no modules chosen nothing changes, and the kit says nothing about modules", async () => {
  const kit = kitWith();
  assert.equal("modules" in kit, false);
  assert.equal(kit.search("").length, actions.length);
  assert.equal((await kit.prepare("swap.prepare", {})).policy.ok, true);
  assert.equal((await kitWith({ modules: undefined }).prepare("swap.prepare", {})).policy.ok, true);
});

test("a wrong list is an error, never a wider set; the list cannot be changed afterwards", async () => {
  for (const bad of [["Trading"], ["tradng"], ["research", "all"], [""], [], "payments,", "", null, 1, [null]]) {
    assert.throws(() => kitWith({ modules: bad as never }), /module/, JSON.stringify(bad));
  }
  const list: ("payments" | "trading")[] = ["payments"];
  const kit = kitWith({ modules: list });
  list.push("trading");
  assert.throws(() => (kit.modules as string[]).push("trading"), TypeError);
  await assert.rejects(kit.prepare("swap.prepare", {}), NOT_ENABLED("trading"));
  assert.deepEqual([...kit.modules!], ["research", "payments"]);
});

test("a custom action needs a stated module once a set is chosen, and cannot take a built-in action's place in another", async () => {
  const mine = (id: string, module?: string): AnyAction => ({ ...sendAction, descriptor: descriptor(id, ["sign", "broadcast"]), ...(module ? { module } : {}) }) as AnyAction;
  const reader = (id: string, module?: string, effects: ("read" | "sign")[] = ["read"]): AnyAction =>
    ({ descriptor: descriptor(id, effects), run: async () => ({ ok: true }), ...(module ? { module } : {}) }) as AnyAction;
  const custom = [mine("my.silent"), mine("my.payment", "payments"), mine("my.trade", "trading"), mine("my.liar", "research"),
    reader("my.read", "research"), reader("my.silentread"), reader("my.signer", "research", ["read", "sign"]), mine("my.typo", "paymnets")];
  assert.throws(() => kitWith({ actions: custom, modules: ["payments"] }), /my\.typo.*paymnets/);
  const ok = custom.slice(0, -1);
  const open = kitWith({ actions: ok });
  for (const id of ["my.silent", "my.payment", "my.trade", "my.liar"]) assert.equal((await open.prepare(id, { amount: "1" })).policy.ok, true, id);

  const kit = kitWith({ actions: ok, modules: ["payments"] });
  assert.equal((await kit.prepare("my.payment", { amount: "1" })).policy.ok, true);
  assert.deepEqual(await kit.read("my.read", {}), { ok: true });
  await assert.rejects(kit.prepare("my.trade", { amount: "1" }), NOT_ENABLED("trading"));
  for (const id of ["my.silent", "my.liar"]) await assert.rejects(kit.prepare(id, { amount: "1" }), /does not say|cannot be a research action/, id);
  for (const id of ["my.silentread", "my.signer"]) await assert.rejects(kit.read(id, {}), /does not say|cannot be a research action/, id);
  assert.deepEqual(kit.search("").map((d) => d.id), ["my.payment", "my.read"]);

  // The table wins over what an object with a built-in id says of itself.
  const swap = actions.find((a) => a.descriptor.id === "swap.prepare")!;
  const relabelled = kitWith({ actions: [{ ...swap, module: "payments" } as AnyAction], modules: ["payments"] });
  await assert.rejects(relabelled.prepare("swap.prepare", {}), NOT_ENABLED("trading"));
  const quoteThatPrepares = kitWith({ actions: [{ ...sendAction, descriptor: { ...descriptor("swap.quote", ["read"]) } }], modules: ["research"] });
  await assert.rejects(quoteThatPrepares.prepare("swap.quote", { amount: "1" }), /cannot be a research action/);
});

// ── The MCP server ──────────────────────────────────────────────────────────

const textOf = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join("\n");
const bodyOf = <T>(r: unknown) => (r as { structuredContent: T }).structuredContent;
async function connect(kit: Kit, opts: KitMcpServerOptions = {}) {
  const fetch = (async () => { throw new Error("offline"); }) as unknown as typeof globalThis.fetch;
  const server = createKitMcpServer(kit, { policy, fetch, ...opts });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  return { client, call, names: (await client.listTools()).tools.map((t) => t.name), close: async () => { await client.close(); await server.close(); } };
}

const META = ["status", "actions_search", "actions_describe"];
const READS = ["chain_read", "swap_quote", "swap_preview"];

test("MCP: a chosen set decides what is listed, found, described and run, and a refusal names the module", async () => {
  const cases = [
    [["research"], [...READS, ...META]],
    [["payments"], [...READS, "x402_prepare", "solana_transfer", "execute", "payment", ...META]],
    [["identity"], [...READS, "erc8004_register", "execute", ...META]],
    [["automation"], [...READS, ...META]],
    [["trading"], [...READS, "swap_prepare", "token_approvals_revoke", "bridge_prepare", "safe_info", "solana_swap_prepare", "execute", ...META]],
    [["trading", "payments", "identity"], [...READS, "swap_prepare", "x402_prepare", "token_approvals_revoke", "erc8004_register", "bridge_prepare", "safe_info", "safe_propose", "solana_transfer", "solana_swap_prepare", "execute", "payment", ...META]],
  ] as const;
  for (const [modules, names] of cases) {
    const kit = kitWith({ modules: [...modules] });
    // The same with and without the action list, and when the list given is wider than the kit.
    for (const opts of [{ actions }, {}] as KitMcpServerOptions[]) {
      const c = await connect(kit, opts);
      assert.deepEqual(c.names, names, modules.join());
      const instructions = c.client.getInstructions() ?? "";
      assert.ok(instructions.length <= 2048);
      for (const m of modules) assert.match(instructions, new RegExp(m));
      assert.doesNotMatch(instructions, /\b(safe|secure|best|guaranteed?|fee-free)\b/i);
      for (const d of toolDefinitions({ actions, toolsets: "all" })) if (!c.names.includes(d.name)) assert.doesNotMatch(instructions, new RegExp(`\\b${d.name}\\b`));
      await c.close();
    }
  }
  const c = await connect(kitWith({ modules: ["payments"] }), { actions, toolsets: "all" });
  assert.ok(c.names.includes("bridge_quote") && !c.names.includes("safe_info"));
  for (const r of [await c.call("safe_propose"), await c.call("actions_describe", { action: "safe.propose" })]) {
    assert.equal((r._meta as any)["ai.satohub/error"].code, "module_not_enabled");
    assert.match(textOf(r), /trading and identity are not on/);
  }
  for (const name of ["swap_prepare", "swap.prepare", " swap_prepare ", "SWAP_PREPARE"]) {
    for (const r of [await c.call(name), await c.call("actions_describe", { action: name.trim().toLowerCase() })]) {
      assert.equal(r.isError, true);
      assert.match(textOf(r), /trading/);
      assert.match(textOf(r), /--modules/);
      assert.equal((r._meta as any)["ai.satohub/error"].code, "module_not_enabled");
      assert.equal((r._meta as any)["ai.satohub/error"].module, "trading");
    }
  }
  assert.deepEqual(bodyOf<{ results: unknown[] }>(await c.call("actions_search", { query: "swap.prepare" })).results.filter((x: any) => x.id === "swap.prepare"), []);
  assert.deepEqual(bodyOf<{ modules: string[] }>(await c.call("status")).modules, ["research", "payments"]);
  await c.close();
});

test("MCP: a stale intent id is refused by name of its module, and no tool or argument widens the set", async () => {
  const sent: string[] = [];
  const stores = STORE_KINDS["memory store"]!("");
  const { intent_id } = await kitWith({ signer: stubSigner(sent), ...stores }).prepare("swap.prepare", {});
  const c = await connect(kitWith({ signer: stubSigner(sent), ...stores, modules: ["payments"] }), { actions });
  const r = await c.call("execute", { intent_id });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /trading/);
  assert.equal((r._meta as any)["ai.satohub/error"].code, "module_not_enabled");
  for (const extra of [{ modules: ["trading"] }, { module: "trading" }]) assert.match(textOf(await c.call("execute", { intent_id, ...extra })), /invalid arguments/);
  assert.match(textOf(await c.call("status", { modules: "trading" })), /invalid arguments/);
  assert.deepEqual(sent, []);
  for (const t of (await c.client.listTools()).tools) assert.ok(!Object.keys(t.inputSchema.properties ?? {}).some((k) => /^modules?$/.test(k)), t.name);
  await c.close();
});

test("payment is hidden and refused like any tool of the payments module, at every door", async () => {
  const args = { intent_id: ID };
  for (const modules of [["research"], ["trading"], ["identity"]] as KitModule[][]) {
    const c = await connect(kitWith({ modules }), { actions, toolsets: "all" });
    assert.ok(!c.names.includes("payment"));
    assert.doesNotMatch(c.client.getInstructions() ?? "", /\bpayment\b/);
    for (const name of ["payment", " payment ", "PAYMENT"]) {
      for (const r of [await c.call(name, args), await c.call("actions_describe", { action: name.trim().toLowerCase() })]) {
        assert.equal(r.isError, true, modules.join());
        assert.match(textOf(r), /payments/);
        assert.equal((r._meta as any)["ai.satohub/error"].code, "module_not_enabled");
        assert.equal((r._meta as any)["ai.satohub/error"].module, "payments");
      }
    }
    await c.close();
    const s = kitSurface(kitWith({ modules }), { toolsets: "all", policy });
    const r = await s.call("payment", args);
    assert.equal(!r.ok && r.error.code, "module_not_enabled");
  }
  const c = await connect(kitWith({ modules: ["payments"] }), { actions });
  assert.match(c.client.getInstructions() ?? "", /call payment with its intent_id/);
  await c.close();
});

test("MCP: automation says it has nothing to run yet", async () => {
  const c = await connect(kitWith({ modules: ["automation"] }), { actions });
  assert.match(JSON.stringify(bodyOf(await c.call("status"))), /automation[^"]*nothing to run yet/);
  assert.match(c.client.getInstructions() ?? "", /automation[^\n]*nothing to run yet/);
  await c.close();
});

test("the tools of a chosen set pass the same lints as the rest", () => {
  for (const modules of [["research"], ["payments"], ["trading", "identity"]] as const) {
    for (const t of toolDefinitions({ actions, toolsets: "all", modules: [...modules] })) {
      assert.deepEqual(lintPortableSchema(t.inputSchema, `${t.name}.input`), []);
      assert.deepEqual(lintPortableSchema(t.outputSchema, `${t.name}.output`), []);
      assert.deepEqual(lintDescription(t.description, t.name), []);
    }
  }
  assert.throws(() => toolDefinitions({ actions, modules: ["payments"], tools: ["swap_prepare"] }), /trading/);
});

test("a server's own mode still bounds it: research over a payments kit offers no way to pay", async () => {
  const c = await connect(kitWith({ modules: ["payments"] }), { actions, mode: "research" });
  assert.deepEqual(c.names, [...READS, ...META]);
  assert.equal((await c.call("execute", { intent_id: ID })).isError, true);
  assert.equal((await c.call("solana_transfer", {})).isError, true);
  await c.close();
});

// ── The adapters ────────────────────────────────────────────────────────────

test("adapters: the set of the kit bounds the tools, whatever action list the adapter was given", async () => {
  const s = kitSurface(kitWith({ modules: ["payments"] }), { toolsets: "all", policy });
  const names = s.defs.map((d) => d.name);
  assert.ok(names.includes("x402_prepare") && !names.includes("swap_prepare") && !names.includes("safe_info"));
  for (const r of [await s.call("swap_prepare", {}), await s.call("actions_describe", { action: "swap.prepare" })]) {
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.error.code, "module_not_enabled");
    assert.match(!r.ok ? r.error.message : "", /trading/);
  }
  const stores = STORE_KINDS["memory store"]!("");
  const { intent_id } = await kitWith(stores).prepare("swap.prepare", {});
  const stale = await kitSurface(kitWith({ ...stores, modules: ["payments"] })).call("execute", { intent_id });
  assert.equal(!stale.ok && stale.error.code, "module_not_enabled");
  const r = await kitSurface(kitWith({ modules: ["research"] })).call("execute", { intent_id });
  assert.equal(!r.ok && r.error.code, "module_not_enabled");
});

// ── Configuration and the command line ──────────────────────────────────────

const inDir = async (fn: (cwd: string) => Promise<void> | void) => {
  const cwd = mkdtempSync(join(tmpdir(), "sato-kit-modules-"));
  try { await fn(cwd); } finally { rmSync(cwd, { recursive: true, force: true }); }
};

test("loadKitFromEnv: SATO_MODULES is the bound, the option can only narrow it, and a mode never widens it", () => inDir(async (cwd) => {
  const load = (o: object = {}, env: Record<string, string> = {}) => loadKitFromEnv({ cwd, env, ...o });
  const none = await load();
  assert.equal(none.modules, undefined);
  assert.deepEqual(none.actions.map((a) => a.descriptor.id), coreActions().map((a) => a.descriptor.id));
  assert.deepEqual((await load({ modules: ["payments"] })).modules, ["research", "payments"]);
  assert.deepEqual((await load({}, { SATO_MODULES: " payments , identity " })).modules, ["research", "payments", "identity"]);
  assert.deepEqual((await load({ modules: ["payments"] }, { SATO_MODULES: "payments,trading" })).modules, ["research", "payments"]);
  await assert.rejects(load({ modules: ["trading"] }, { SATO_MODULES: "payments" }), /SATO_MODULES.*trading|trading.*SATO_MODULES/);
  for (const bad of ["", " ", "Payments", "payment", "payments;trading", "payments,,trading"]) {
    await assert.rejects(load({}, { SATO_MODULES: bad }), (e: Error) => e.name === "KitConfigError" && /SATO_MODULES/.test(e.message), bad);
  }
  await assert.rejects(load({ modules: [] }), /module/);
  // The mode follows the list; a list that needs more than the mode asked for is an error.
  assert.deepEqual([(await load({ modules: ["research"] })).mode, (await load({ modules: ["research"], mode: "trade" })).mode], ["research", "research"]);
  assert.equal((await load({ modules: ["payments"] })).mode, "trade");
  await assert.rejects(load({ modules: ["payments"], mode: "research" }), /research.*payments/);
  const held = await load({ modules: ["research"] }, { SATO_SIGNER: "viem-local-fork" });
  assert.equal(held.signer, null);
  await assert.rejects(held.kit.prepare("swap.prepare", {}), NOT_ENABLED("trading"));
  await assert.rejects(held.kit.execute({ intent_id: ID }), (e: Error & { code?: string }) => e.code === "module_not_enabled" && /trading, payments or identity/.test(e.message));
}));

const MAIN = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
function cli(cwd: string, args: string[], env: Record<string, string> = {}, input = "") {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd, encoding: "utf8", timeout: 20_000, input, env: { PATH: process.env.PATH ?? "", HOME: cwd, ...env } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, body: () => JSON.parse(r.stdout) as any };
}

test("CLI: read, prepare and execute hold the set, also for an intent file left by a wider one", () => inDir(async (cwd) => {
  const wide = await loadKitFromEnv({ cwd, env: { SATO_SIGNER: "viem-local-fork" }, actions, fetch: (async () => { throw new Error("offline"); }) as never });
  const { intent_id } = await wide.kit.prepare("swap.prepare", {});
  const intents = readdirSync(join(cwd, ".sato", "intents"), { recursive: true }).sort();
  const log = readFileSync(join(cwd, ".sato", "receipts.jsonl"), "utf8");
  const set = { SATO_MODULES: "payments", SATO_SIGNER: "viem-local-fork" };
  for (const [args, module] of [
    [["prepare", "swap.prepare", "--input", "{}"], "trading"], [["prepare", "erc8004_register", "--input", "{}"], "identity"],
    [["read", "safe_info", "--input", "{}"], "trading"], [["execute", "--intent", intent_id], "trading"],
    [["prepare", "swap.prepare", "--modules", "payments", "--input", "{}"], "trading"],
  ] as [string[], string][]) {
    const r = cli(cwd, [...args, "--json"], set);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(r.body().error.code, "module_not_enabled", r.stdout);
    assert.match(r.body().error.message, new RegExp(module));
  }
  assert.deepEqual(readdirSync(join(cwd, ".sato", "intents"), { recursive: true }).sort(), intents);
  assert.equal(readFileSync(join(cwd, ".sato", "receipts.jsonl"), "utf8"), log);
  assert.equal(cli(cwd, ["prepare", "swap.prepare", "--modules", "trading", "--input", "{}", "--json"], set).body().error.code, "config");
  // On execute too the flag can only name fewer than SATO_MODULES.
  assert.equal(cli(cwd, ["execute", "--intent", intent_id, "--modules", "trading", "--json"], set).body().error.code, "config");
}));

test("CLI: execute --modules refuses an intent of another module, which stays unused with no receipt; a flag holds one command only", () => inDir(async (cwd) => {
  const signer = { SATO_SIGNER: "viem-local-fork" };
  // The store the CLI opens, and a simulation that passes, so that only the module can stop the intent.
  const sato = join(cwd, ".sato");
  const { policy: own } = await loadKitFromEnv({ cwd, env: {}, modules: ["research"] });
  const wide = kitWith({ policy: own, clock: Date.now, secret: await loadOrCreateIntentSecret(sato), signer: stubSigner([]), ...STORE_KINDS["file store"]!(sato) });
  const { intent_id, policy: checked } = await wide.prepare("swap.prepare", {});
  assert.equal(checked.ok, true, JSON.stringify(checked));
  const state = () => [readdirSync(join(cwd, ".sato", "intents"), { recursive: true }).sort().join(), readFileSync(join(cwd, ".sato", "receipts.jsonl"), "utf8")];
  const before = state();
  const execute = (more: string[], env = {}) => cli(cwd, ["execute", "--intent", intent_id, "--json", ...more], { ...signer, SATO_RPC_URL_BASE: "http://127.0.0.1:9", SATO_RPC_URL_BASE_SEPOLIA: "http://127.0.0.1:9", ...env });
  for (const [more, env] of [[["--modules", "payments"], {}], [["--modules=payments"], {}], [["--modules", "payments"], { SATO_MODULES: "payments,trading" }]] as [string[], object][]) {
    const r = execute(more, env);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(r.body().error.code, "module_not_enabled", r.stdout);
    assert.match(r.body().error.message, /needs the trading module/);
  }
  assert.deepEqual(state(), before);
  for (const bad of ["", "Payments"]) assert.equal(execute(["--modules", bad]).body().error.code, "config", bad);
  assert.deepEqual(state(), before);
  // Without the flag nothing holds execute back: it gets as far as the signer's RPC, which is not there.
  const open = execute([]);
  assert.notEqual(open.body().error?.code, "module_not_enabled", open.stdout);
  assert.notDeepEqual(state(), before);
}));

test("CLI: --modules takes a list, refuses a wrong one before anything is loaded, and says automation has nothing to run yet", () => inDir((cwd) => {
  for (const bad of ["", "Trading", "payments,", "all"]) {
    const r = cli(cwd, ["mcp", "--modules", bad]);
    assert.equal(r.code, 1, bad);
    assert.match(r.stderr, /module/);
  }
  assert.equal(existsSync(join(cwd, ".sato")), false);
  const wrong = cli(cwd, ["mcp", "--mode", "research", "--modules", "payments"]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /payments/);
  const auto = cli(cwd, ["mcp", "--modules", "automation"]);
  assert.equal(auto.code, 0, auto.stderr);
  assert.match(auto.stderr, /automation[^\n]*nothing to run yet/);
  assert.equal(existsSync(join(cwd, ".sato")), false);
  const help = cli(cwd, ["--help"]).stdout;
  assert.match(help, /--modules/);
  assert.match(help, /A flag holds only the command\s+it is given to/);
  assert.match(help, /multisig lookups \(proposals need payments and identity too\)/);
}));

// ── The owner's stop together with a chosen set ─────────────────────────────

const IS_STOPPED = (e: Error & { code?: string }) => {
  assert.equal(e.name, "KitStoppedError", e.message);
  assert.equal(e.code, "kit_stopped");
  return true;
};
const switchable = () => {
  const at = { stopped: false };
  return { at, stop: (async () => (at.stopped ? { stopped: true, reason: "owner" } : { stopped: false })) as NonNullable<KitOptions["stop"]> };
};

test("stopped and outside the modules at once: the module refusal is the one given, and nothing is asked, stored, signed or used up", async () => {
  const { at, stop } = switchable();
  const b = bridgeKit({ stop });
  const trading = () => b.make({ modules: ["trading"] });
  const elsewhere = await b.make().prepare("bridge.prepare", { ...BRIDGE, to_address: OTHER }, { request_id: "b-1" });
  const own = await b.make().prepare("bridge.prepare", BRIDGE, { request_id: "b-2" });
  const [log, asked] = [await b.receipts(), b.venue.calls.length];
  for (const stopped of [true, false, true]) {
    at.stopped = stopped;
    for (const opts of [undefined, { request_id: "b-1" }, { request_id: "b-3" }]) {
      await assert.rejects(trading().prepare("bridge.prepare", { ...BRIDGE, to_address: OTHER }, opts), PAYS_ANOTHER, `stopped ${stopped}`);
    }
    await assert.rejects(trading().execute({ intent_id: elsewhere.intent_id }), PAYS_ANOTHER, `stopped ${stopped}`);
    await assert.rejects(b.make({ modules: ["payments"] }).prepare("bridge.prepare", BRIDGE), NOT_ENABLED("trading"));
    await assert.rejects(b.make({ modules: ["payments"] }).execute({ intent_id: own.intent_id }), NOT_ENABLED("trading"));
  }
  // What the modules do cover, the stop refuses. A repeat of a request still gives back its intent.
  await assert.rejects(trading().prepare("bridge.prepare", BRIDGE), IS_STOPPED);
  await assert.rejects(trading().execute({ intent_id: own.intent_id }), IS_STOPPED);
  assert.equal((await trading().prepare("bridge.prepare", BRIDGE, { request_id: "b-2" })).intent_id, own.intent_id);
  assert.equal(b.venue.calls.length, asked, "no venue was asked");
  assert.equal(await b.receipts(), log, "nothing was written");
  assert.deepEqual(b.sent, []);
  at.stopped = false;
  assert.equal((await trading().execute({ intent_id: own.intent_id })).status, "executed");
  assert.equal((await b.make({ modules: ["trading", "payments"] }).execute({ intent_id: elsewhere.intent_id })).status, "executed");
});

test("MCP: one server gives both codes, for a stop and for a module that is not on", async () => {
  const { at, stop } = switchable();
  const c = await connect(kitWith({ modules: ["trading"], stop, signer: stubSigner([]) }), { actions });
  at.stopped = true;
  const code = async (name: string) => ((await c.call(name, name === "swap_prepare" ? swapInput : {}))._meta as any)["ai.satohub/error"].code;
  assert.equal(await code("solana_transfer"), "module_not_enabled");
  assert.equal(await code("swap_prepare"), "kit_stopped");
  const s = bodyOf<{ modules: string[]; stopped: { reason: string } }>(await c.call("status"));
  assert.deepEqual([s.modules, s.stopped.reason], [["research", "trading"], "owner"]);
  await c.close();
});

test("CLI: stopped under SATO_MODULES, each refusal has its own code; stop and resume take no --modules and a wrong SATO_MODULES does not hold them", () => inDir((cwd) => {
  const set = { SATO_MODULES: "trading" };
  const code = (args: string[], env: Record<string, string> = set) => cli(cwd, [...args, "--json"], env).body().error?.code;
  const bridge = (to_address: string) => ["prepare", "bridge.prepare", "--input", JSON.stringify({ ...BRIDGE, to_address })];
  for (const cmd of ["stop", "resume"]) {
    const r = cli(cwd, [cmd, "--modules", "trading", "--json"]);
    assert.deepEqual([r.code, r.body().error.code], [1, "usage"], cmd);
    assert.match(r.body().error.message, /--modules/);
  }
  assert.equal(cli(cwd, ["stop", "--json"], { SATO_MODULES: "Trading!" }).code, 0);
  assert.equal(code(bridge(OTHER)), "module_not_enabled");
  assert.equal(code(bridge(SENDER)), "kit_stopped");
  assert.equal(code([...bridge(OTHER), "--modules", "trading,payments"], {}), "kit_stopped");
  assert.equal(cli(cwd, ["resume", "--json"], { SATO_MODULES: "Trading!" }).code, 0);
  assert.equal(code(bridge(OTHER)), "module_not_enabled");
  const help = cli(cwd, ["--help"]).stdout;
  assert.match(help, /sato-kit stop \| resume /);
  assert.match(help, /--modules <list> holds the command to these/);
  assert.match(help, /SATO_MODULES holds every command but stop, resume and outside;/);
}));

// ── A signer whose account is not known, without the payments module ────────

const UNKNOWN: [string, Partial<Signer>][] = [
  ["address() throws", { address: async () => { throw new Error("offline"); } }],
  ["address() gives no address", { address: async () => "me" as never }],
  ["address() gives null", { address: async () => null as never }],
];
const UNKNOWN_ACCOUNT = (e: Error) => NOT_ENABLED("payments")(e) && (assert.match(e.message, /states no account/), assert.match(e.message, /Nothing was signed or sent.*out of use/), true);
const TAKER = "0x1111111111111111111111111111111111111111";
const swapInput = {
  chain: "base", sell_token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", buy_token: "0x4200000000000000000000000000000000000006",
  sell_amount: "10000000", slippage_bps: 50, taker: TAKER, venue: "lifi",
};
const LIFI_SWAP = fakeFetch([{ match: (u) => u.startsWith("https://li.quest/"), body: fixture("lifi-quote.base.json") }]).fetch;
const statusesOf = async (b: { receipts: () => Promise<string> }) => (JSON.parse(await b.receipts()) as { status: string }[]).map((r) => r.status);

for (const [id, input] of [["bridge.prepare", BRIDGE], ["swap.prepare", swapInput]] as const) {
  // The real builders of both.
  const real = (allowance: bigint) => bridgeKit(id === "swap.prepare" ? { fetch: LIFI_SWAP, actions: coreActions() } : {}, allowance);

  test(`${id}: without payments, a signer whose account is not known is not called; the intent ends as refused`, async () => {
    for (const allowance of [10n ** 30n, 0n]) {
      for (const [label, over] of UNKNOWN) {
        for (const modules of [["trading"], ["trading", "identity"]] as KitModule[][]) {
          const b = real(allowance);
          const signer = stubSigner(b.sent, over);
          const kit = b.make({ modules, signer });
          const { intent_id } = await kit.prepare(id, input, { request_id: "r-1" });
          await assert.rejects(kit.execute({ intent_id }), (e: Error) => UNKNOWN_ACCOUNT(e) && (assert.match(e.message, /under a new request_id/), true), `${label} ${modules}`);
          assert.deepEqual(b.sent, [], label);
          assert.deepEqual(await statusesOf(b), ["prepared", "refused"], label);
          await assert.rejects(b.make({ modules: ["trading", "payments"], signer }).execute({ intent_id }), /already used|out of use/);
          assert.deepEqual(b.sent, []);
        }
      }
    }
  });

  test(`${id}: with payments on, with no list, or with an account the signer states, it runs as before`, async () => {
    const account = id === "swap.prepare" ? TAKER : SENDER;
    const states: Partial<Signer> = { ...UNKNOWN[0]![1], signerDescription: { families: { evm: { account: async () => account } } } };
    for (const [modules, over] of [
      ...UNKNOWN.flatMap(([, over]) => [[["trading", "payments"], over], [undefined, over]]),
      [["trading"], states], [["trading"], { address: async () => account }],
    ] as [KitModule[] | undefined, Partial<Signer>][]) {
      const b = real(10n ** 30n);
      const kit = b.make({ modules, signer: stubSigner(b.sent, over) });
      assert.equal((await kit.execute({ intent_id: (await kit.prepare(id, input)).intent_id })).status, "executed", `${modules}`);
      assert.deepEqual(b.sent, ["evm_tx"]);
    }
    // A known account that is another one keeps its own error.
    const b = real(10n ** 30n);
    const kit = b.make({ modules: ["trading"], signer: stubSigner(b.sent, { address: async () => OTHER as `0x${string}` }) });
    await assert.rejects(kit.execute({ intent_id: (await kit.prepare(id, input)).intent_id }), /is for account .* but the configured signer's account is/);
    assert.deepEqual(b.sent, []);
  });
}

test("an account that is not known: the USD is released, no person is asked, and other actions of the list still run", async () => {
  const act = (id: string): AnyAction => ({
    descriptor: descriptor(id, ["sign", "broadcast"]),
    async build(i: unknown, ctx: ActionContext) {
      const built = await sendAction.build({ amount: "1" }, ctx);
      return { ...built, params: { from_address: SENDER, to_address: SENDER }, unsigned: { ...built.unsigned, from: SENDER } as never, facts: { ...built.facts, action: id, usd_value: 60 } };
    },
  });
  const sent: string[] = [];
  let asked = 0;
  const signer = humanApprove(stubSigner(sent, UNKNOWN[0]![1]), async () => { asked++; return true; });
  const capped = { ...policy, max_usd_per_day: 100 };
  for (const [modules, status, next] of [[["trading"], "refused", true], [["trading", "payments"], "executed", false]] as [KitModule[], string, boolean][]) {
    const kit = kitWith({ ...STORE_KINDS["memory store"]!(""), policy: capped, actions: [act("bridge.prepare"), act("token.approvals.revoke")], modules, signer });
    const { intent_id } = await kit.prepare("bridge.prepare", {});
    const run = kit.execute({ intent_id });
    await (status === "refused" ? assert.rejects(run, UNKNOWN_ACCOUNT) : run);
    assert.deepEqual([(await kit.receipts.read()).at(-1)!.status, asked], [status, status === "refused" ? 0 : 1]);
    const again = await kit.prepare("token.approvals.revoke", {});
    assert.equal(again.policy.ok, next, "a further 60 of 100 fits only when the first was released");
    if (next) assert.equal((await kit.execute({ intent_id: again.intent_id })).status, "executed", "a revoke pays nobody");
    asked = 0;
  }
});

// ── A bridge intent that does not say whom it pays ──────────────────────────

test("at execute a bridge intent without both addresses needs payments; it stays unused", async () => {
  for (const params of [{}, { from_address: SENDER }, { to_address: SENDER }, { from_address: SENDER, to_address: null }, { from_address: 1, to_address: 1 }]) {
    const sent: string[] = [];
    const stores = STORE_KINDS["memory store"]!("");
    const own = { descriptor: descriptor("bridge.prepare", ["sign", "broadcast"]), build: async (_: unknown, ctx: ActionContext) => ({ ...(await sendAction.build({ amount: "1" }, ctx)), params }) } as AnyAction;
    const make = (modules?: KitModule[]) => kitWith({ ...stores, actions: [own], signer: stubSigner(sent), modules });
    const { intent_id } = await make().prepare("bridge.prepare", {});
    const log = JSON.stringify(await stores.receipts.read());
    await assert.rejects(make(["trading"]).execute({ intent_id }), (e: Error) => NOT_ENABLED("payments")(e) && /does not name both/.test(e.message), JSON.stringify(params));
    assert.equal(JSON.stringify(await stores.receipts.read()), log);
    assert.deepEqual(sent, []);
    assert.equal((await make(["trading", "payments"]).execute({ intent_id })).status, "executed", "with payments on it runs");
    const open = await make().prepare("bridge.prepare", {});
    assert.equal((await make().execute({ intent_id: open.intent_id })).status, "executed", "with no list nothing changes");
  }
});

test("the built-in bridge.prepare stores both addresses on both of its steps, whatever to_address was", async () => {
  for (const allowance of [10n ** 30n, 0n]) {
    for (const [label, to] of [...OWN, ["another", { to_address: OTHER }]] as [string, { to_address?: string | null }][]) {
      const stores = STORE_KINDS["memory store"]!("");
      const { intent_id } = await bridgeKit(stores, allowance).make().prepare("bridge.prepare", { ...BRIDGE, ...to });
      const params = (await stores.intents.get(intent_id))!.params as { params?: unknown };
      const { from_address, to_address } = (params.params ?? params) as Record<string, unknown>;
      assert.deepEqual([from_address, to_address], [SENDER, to.to_address ?? SENDER], label);
    }
  }
});
