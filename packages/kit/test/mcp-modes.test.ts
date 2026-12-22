// The local MCP server's modes. Research offers no way to spend, and what a
// host can list, find, describe and call is one and the same set. No network,
// no keys, no real .sato/ folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  DEFAULT_TOOL_NAMES, KIT_MODES, KitConfigError, RESEARCH_INSTRUCTIONS, RESEARCH_TOOL_NAMES, SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS_MAX,
  coreActions, createKit, lintDescription, lintPortableSchema, loadKitFromEnv, toolDefinitions,
} from "../src/index.js";
import type { KitMode, ToolDef } from "../src/index.js";
import { createKitMcpServer } from "../src/mcp/server.js";
import type { KitMcpServerOptions } from "../src/mcp/server.js";
import { ODA_CHAINS } from "../src/spec/index.js";
import type { AnyAction, Kit, PrepareAction } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, policy, rpc, sendAction } from "./kit-fixtures.js";
import { STORE_KINDS, stubSigner } from "./spend-fixtures.js";

const core = coreActions();
const swapDesc = core.find((a) => a.descriptor.id === "swap.prepare")!.descriptor;
const fakeSwap: PrepareAction = { descriptor: swapDesc, build: ((_input: unknown, ctx) => sendAction.build({ amount: "1" }, ctx)) as PrepareAction["build"] };
const actions: AnyAction[] = core.map((a) => (a.descriptor.id === "swap.prepare" ? fakeSwap : a));
const SWAP = { chain: "base", sell_token: "USDC", buy_token: "WETH", sell_amount: "1000", taker: "0x0000000000000000000000000000000000000001" };

/** The research set with toolsets "all": the profile, then every other read, in registry order. */
const RESEARCH_ALL = [...RESEARCH_TOOL_NAMES, "erc8004_lookup", "tx_simulate", "token_approvals_list", "bridge_quote", "safe_info", "solana_read", "solana_swap_quote"];
const refusal = (name: string) =>
  `this server does not offer "${name}". It was started in research mode: it offers read, quote, preview, search, describe and status tools, and none that prepares, signs or sends a transaction. The mode is set when the server starts, by whoever starts it.`;

const textOf = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join("\n");
const bodyOf = <T>(r: unknown) => (r as { structuredContent: T }).structuredContent;

async function connect(opts: KitMcpServerOptions = {}, kit?: Kit) {
  const calls: string[] = [];
  const real = kit ?? createKit({ policy, actions, rpc, secret: SECRET, clock: () => T0, simulate: async () => okSim });
  const spied: Kit = {
    ...real,
    read: (id, i) => { calls.push(`read ${id}`); return real.read(id, i); },
    prepare: ((...a: Parameters<Kit["prepare"]>) => { calls.push(`prepare ${a[0]}`); return real.prepare(...a); }) as Kit["prepare"],
    execute: (i) => { calls.push("execute"); return real.execute(i); },
  };
  const fetch = (async () => { throw new Error("offline"); }) as unknown as typeof globalThis.fetch;
  const server = createKitMcpServer(spied, { actions, policy, fetch, ...opts });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  const listed = async () => (await client.listTools()).tools.map((t) => t.name);
  const found = async (query?: string) => bodyOf<{ results: { id: string; name: string }[] }>(await call("actions_search", query === undefined ? {} : { query })).results;
  return { client, calls, call, listed, found, close: async () => { await client.close(); await server.close(); } };
}

test("research offers reads, quotes, preview, search, describe and status; nothing that prepares or executes", async () => {
  assert.deepEqual([...RESEARCH_TOOL_NAMES], ["chain_read", "swap_quote", "swap_preview", "status", "actions_search", "actions_describe"]);
  for (const [toolsets, names] of [["default", [...RESEARCH_TOOL_NAMES]], ["all", RESEARCH_ALL]] as const) {
    const c = await connect({ mode: "research", toolsets });
    assert.deepEqual(await c.listed(), names);
    for (const t of (await c.client.listTools()).tools) {
      assert.equal(t.annotations?.readOnlyHint, true, t.name);
      assert.equal(t._meta?.["anthropic/requiresUserInteraction"], undefined, t.name);
      assert.doesNotMatch(t.description ?? "", /swap[._]prepare|before a first prepare|every registered action/, t.name);
    }
    await c.close();
  }
});

test("research tools pass the same lints as the rest, and the README lists exactly the research profile", () => {
  for (const t of toolDefinitions({ actions, toolsets: "all", mode: "research" })) {
    assert.deepEqual(lintPortableSchema(t.inputSchema, `${t.name}.input`), []);
    assert.deepEqual(lintPortableSchema(t.outputSchema, `${t.name}.output`), []);
    assert.deepEqual(lintDescription(t.description, t.name), []);
  }
  const readme = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");
  assert.ok(readme.includes(`| \`research\` | ${RESEARCH_TOOL_NAMES.map((n) => `\`${n}\``).join(", ")} |`));
});

test("the trade mode is today's set, and a server built in code without a mode is in it", async () => {
  assert.deepEqual([...KIT_MODES], ["research", "trade"]);
  for (const toolsets of ["default", "all"] as const) {
    const [none, trade] = [await connect({ toolsets }), await connect({ toolsets, mode: "trade" })];
    assert.deepEqual(await trade.client.listTools(), await none.client.listTools());
    assert.equal(trade.client.getInstructions(), SERVER_INSTRUCTIONS);
    assert.equal(none.client.getInstructions(), SERVER_INSTRUCTIONS);
    if (toolsets === "default") assert.deepEqual(await trade.listed(), [...DEFAULT_TOOL_NAMES]);
    await none.close(); await trade.close();
  }
});

// ── Trade mode against the version before the modes ──────────────────────────
// trade-surface.ec7e615.json is what an MCP client got from a server built from commit ec7e615: names and
// order per toolset, instructions, and per tool its description and the first 16 hex digits of a sha256
// over the JSON of its input schema, output schema and everything else (title, annotations, _meta).
// A tool's definition was the same in both toolsets. Do not regenerate it from newer code.

type Listed = { name: string; description?: string; inputSchema: unknown; outputSchema?: any };
type Pinned = { description: string; input: string; output: string; rest: string };
const BEFORE = JSON.parse(readFileSync(new URL("../../test/fixtures/trade-surface.ec7e615.json", import.meta.url), "utf8")) as
  { instructions: string[]; order: Record<"default" | "all", string[]>; tools: Record<string, Pinned> };
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
const pin = ({ name: _n, description, inputSchema, outputSchema, ...rest }: Listed): Pinned =>
  ({ description: description ?? "", input: hash(inputSchema), output: hash(outputSchema), rest: hash(rest) });
/** Puts `was` back where `now` stands, and fails unless `now` is there exactly once. */
const undo = (text: string, now: string, was: string) => {
  assert.equal(text.split(now).length, 2, `expected once: ${now}`);
  return text.replace(now, () => was);
};

/** Every change to the trade surface since ec7e615. Each one is undone, then nothing may differ. All but the two output schemas named first are from the preview merge b4133dd. */
const SINCE = {
  "execute: the output schema takes every receipt (a null tx_hash, any chain) and names the other signatures": (t: Listed) => {
    const { description, properties, ...rest } = t.outputSchema;
    // The undo below writes the root and these fields anew, so anything else in them must fail here first.
    assert.deepEqual(Object.keys(t.outputSchema).sort(), ["description", "properties", "required", "type"]);
    assert.deepEqual(Object.keys(properties.simulation), ["description"]);
    assert.match(description, /^The sato\.receipt\/v1 receipt\. It also has chain:/);
    assert.equal("chain" in properties, false);
    for (const k of ["tx_hash", "signature", "safe_tx_hash", "typed_data_signature"]) assert.deepEqual(Object.keys(properties[k]), ["description"], k);
    const was: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(properties)) {
      if (k === "signature" || k === "safe_tx_hash" || k === "typed_data_signature") continue;
      if (k === "params_digest") was.chain = { type: "string", enum: [...ODA_CHAINS] };
      was[k] = v;
    }
    was.simulation = { description: undo(properties.simulation.description, ", or null when there was none, as for a message to sign", "") };
    was.tx_hash = { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" };
    t.outputSchema = { type: rest.type, properties: was, required: rest.required };
  },
  "chain_read: the output schema says when result is null": (t: Listed) => {
    const result = t.outputSchema.properties.result;
    result.description = undo(result.description, " Null when the function returns nothing.", "");
  },
  "instructions: the Quotes line says who a direct quote asks": (text: string) => undo(text,
    "to skip Sato Hub: the EVM swap tools then ask LI.FI, the Solana ones Jupiter. Either may charge its own fees.",
    "to skip Sato Swap and quote other venues directly; those venues may charge their own fees."),
  "swap_quote: the description names the source of the second quote": (t: Listed) => {
    t.description = undo(t.description ?? "",
      "That second quote is a direct one: the kit asks LI.FI itself, so it does not come from Sato Hub. Set venue to direct or lifi for it alone (Sato is not contacted), or to 0x with an API key to ask 0x directly. Each quote names its source.",
      "Set venue to direct or lifi for the no-Sato-fee quote alone (Sato is not contacted), or 0x with an API key.");
  },
  "swap_quote: each quote has from_sato_hub and source, and an unknown Sato fee is null": (t: Listed) => {
    const quote = t.outputSchema.properties.quotes.items;
    assert.deepEqual(quote.properties.from_sato_hub, { type: "boolean", description: "false: the venue was asked directly, without Sato Hub." });
    assert.deepEqual(quote.properties.source, { type: "string", description: "Who was asked for this quote, and whether a Sato Hub fee is in it." });
    delete quote.properties.from_sato_hub;
    delete quote.properties.source;
    assert.deepEqual(quote.required.filter((k: string) => k === "from_sato_hub" || k === "source"), ["from_sato_hub", "source"]);
    quote.required = quote.required.filter((k: string) => k !== "from_sato_hub" && k !== "source");
    quote.properties.sato_fee_bps.description = undo(quote.properties.sato_fee_bps.description, "; null when Sato's answer did not state it, which means unknown, not zero.", ".");
  },
  "instructions: where to look when an x402 answer was lost": (text: string) => undo(text,
    " If an x402 answer was lost, call status with its intent_id; do not pay again.", ""),
  "execute: it pays an x402 intent and returns the payment with the receipt": (t: Listed) => {
    t.description = undo(t.description ?? "",
      " For an x402 payment it asks the seller for the resource with the signed payment, and returns both in the field payment.", "");
    const { properties } = t.outputSchema;
    assert.deepEqual(Object.keys(properties.payment).sort(), ["description", "type"]);
    delete properties.payment;
  },
  "x402_prepare: the description says when execute pays": (t: Listed) => {
    t.description = undo(t.description ?? "", " execute then asks for the terms again, and pays only when they have not changed.", "");
  },
  "status: an x402 payment's intent_id gives where that payment stands": (t: Listed) => {
    t.description = undo(t.description ?? "",
      " With the intent_id of an executed x402 payment it also says where that payment stands: signed, sent, settled and delivered, each on its own. Look there instead of paying again when an answer was lost.", "");
    const input = t.inputSchema as { properties: Record<string, unknown> };
    assert.deepEqual(Object.keys(input.properties), ["intent_id", "ask_again"]);
    input.properties = {};
    assert.ok(t.outputSchema.properties.payment && !t.outputSchema.required.includes("payment"));
    delete t.outputSchema.properties.payment;
  },
  "swap_preview: new, in `all` only, after safe_propose": (names: string[]) => {
    assert.equal(names[names.indexOf("swap_preview") - 1], "safe_propose");
    return names.filter((n) => n !== "swap_preview");
  },
  "bnb: added to the chain lists of the tools that work on BNB Chain, and to no other list": (tools: Listed[]) => {
    const changed: string[] = [];
    const strip = (v: unknown, at: string): unknown => {
      if (Array.isArray(v)) {
        if (!v.includes("bnb")) return v.map((x, i) => strip(x, `${at}.${i}`));
        changed.push(at);
        return v.filter((x) => x !== "bnb");
      }
      if (v === null || typeof v !== "object") return v;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, strip(x, at ? `${at}.${k}` : k)]));
    };
    for (const t of tools) {
      t.inputSchema = strip(t.inputSchema, `${t.name} in`);
      t.outputSchema = strip(t.outputSchema, `${t.name} out`);
    }
    return changed;
  },
};
const BNB_DEFAULT = ["chain_read in", "chain_read out", "execute out"];
const BNB_LISTS: Record<"default" | "all", string[]> = {
  default: BNB_DEFAULT.map((t) => `${t}.properties.chain.enum`),
  all: [...BNB_DEFAULT, "tx_simulate in", "token_approvals_list in", "token_approvals_list out", "token_approvals_revoke in"].map((t) => `${t}.properties.chain.enum`),
};

for (const toolsets of ["default", "all"] as const) {
  test(`trade (${toolsets}) is what ec7e615 offered, apart from the changes named here`, async () => {
    const c = await connect({ toolsets, mode: "trade" });
    const tools = structuredClone((await c.client.listTools()).tools) as Listed[];
    const names = tools.map((t) => t.name);
    assert.deepEqual(toolsets === "all" ? SINCE["swap_preview: new, in `all` only, after safe_propose"](names) : names, BEFORE.order[toolsets]);
    const said = SINCE["instructions: where to look when an x402 answer was lost"](c.client.getInstructions() ?? "");
    assert.equal(SINCE["instructions: the Quotes line says who a direct quote asks"](said), BEFORE.instructions.join("\n"));
    SINCE["execute: it pays an x402 intent and returns the payment with the receipt"](tools.find((t) => t.name === "execute")!);
    SINCE["x402_prepare: the description says when execute pays"](tools.find((t) => t.name === "x402_prepare")!);
    SINCE["status: an x402 payment's intent_id gives where that payment stands"](tools.find((t) => t.name === "status")!);
    SINCE["execute: the output schema takes every receipt (a null tx_hash, any chain) and names the other signatures"](tools.find((t) => t.name === "execute")!);
    SINCE["chain_read: the output schema says when result is null"](tools.find((t) => t.name === "chain_read")!);
    const quote = tools.find((t) => t.name === "swap_quote")!;
    SINCE["swap_quote: the description names the source of the second quote"](quote);
    SINCE["swap_quote: each quote has from_sato_hub and source, and an unknown Sato fee is null"](quote);
    assert.deepEqual(SINCE["bnb: added to the chain lists of the tools that work on BNB Chain, and to no other list"](tools), BNB_LISTS[toolsets]);
    for (const t of tools.filter((x) => x.name !== "swap_preview")) assert.deepEqual(pin(t), BEFORE.tools[t.name], t.name);
    await c.close();
  });
}

for (const toolsets of ["default", "all"] as const) {
  test(`research (${toolsets}): list, search, describe and call agree on every tool`, async () => {
    const c = await connect({ mode: "research", toolsets });
    const listed = new Set(await c.listed());
    const everything: ToolDef[] = toolDefinitions({ actions, toolsets: "all" });
    assert.deepEqual((await c.found()).map((r) => r.name).sort(), everything.filter((d) => d.oda_id && listed.has(d.name)).map((d) => d.name).sort());
    let outside = 0;
    for (const d of everything) {
      const names = [d.name, ...(d.oda_id ? [d.oda_id] : [])];
      if (listed.has(d.name)) {
        if (d.oda_id) for (const n of names) assert.equal(bodyOf<{ descriptor: { id: string } }>(await c.call("actions_describe", { action: n })).descriptor.id, d.oda_id);
        continue;
      }
      outside++;
      for (const n of names) {
        assert.ok(!(await c.found(n)).some((r) => r.id === d.oda_id), n);
        const described = await c.call("actions_describe", { action: n });
        assert.equal(described.isError, true, n);
        assert.equal(described.structuredContent, undefined);
        assert.ok(textOf(described).includes(refusal(n)), textOf(described));
      }
      for (const n of [...names, ` ${d.name} `, d.name.toUpperCase()]) {
        const called = await c.call(n, d.name === "execute" ? { intent_id: `si_${"a".repeat(43)}` } : SWAP);
        assert.equal(called.isError, true, n);
        assert.ok(textOf(called).includes(refusal(n)), textOf(called));
      }
    }
    assert.ok(outside >= 8, String(outside));
    assert.deepEqual(c.calls, []); // the kit was never reached
    await c.close();
  });
}

test("research refuses execute for an intent that a trade server can still run, and the signer is not reached", async () => {
  const sent: string[] = [];
  const stores = STORE_KINDS["memory store"]!("");
  const kit = createKit({ policy, actions, rpc, secret: SECRET, clock: () => T0, simulate: async () => okSim, signer: stubSigner(sent), ...stores });
  const trade = await connect({ mode: "trade" }, kit);
  const { intent_id } = bodyOf<{ intent_id: string }>(await trade.call("swap_prepare", SWAP));
  const research = await connect({ mode: "research" }, kit);
  for (const n of ["execute", "swap_prepare", "swap.prepare"]) {
    const r = await research.call(n, { intent_id });
    assert.equal(r.isError, true);
    assert.ok(textOf(r).includes(refusal(n)));
  }
  assert.deepEqual([sent.length, research.calls], [0, []]);
  assert.notEqual((await trade.call("execute", { intent_id })).isError, true); // it was live all along
  assert.equal(sent.length, 1);
  await research.close(); await trade.close();
});

test("research goes by effects as well as by kind: a `run` action that signs, or declares nothing, is not offered", async () => {
  const run = async () => ({ ok: true });
  const odd: AnyAction[] = [
    { descriptor: descriptor("odd.signer", ["read", "sign"]), run },
    { descriptor: descriptor("odd.payer", ["pay"]), run },
    { descriptor: descriptor("odd.silent", []), run },
    { descriptor: descriptor("odd.both", ["read"]), run, build: sendAction.build } as unknown as AnyAction,
    { descriptor: descriptor("odd.reader", ["read", "simulate"]), run },
  ];
  // approvalHints refuses a descriptor without effects, so the trade mode is asked without that one.
  assert.equal(toolDefinitions({ actions: odd.filter((a) => a.descriptor.id !== "odd.silent"), toolsets: "all" }).filter((d) => d.oda_id).length, 4);
  assert.deepEqual(toolDefinitions({ actions: odd, toolsets: "all", mode: "research" }).filter((d) => d.oda_id).map((d) => d.name), ["odd_reader"]);
});

test("an explicit tool list is exactly what is offered, and cannot add what the mode excludes", async () => {
  const c = await connect({ mode: "research", tools: ["swap.quote", "actions_search", "actions_describe", "bridge_quote"] });
  assert.deepEqual(await c.listed(), ["swap_quote", "actions_search", "actions_describe", "bridge_quote"]);
  assert.deepEqual((await c.found()).map((r) => r.name).sort(), ["bridge_quote", "swap_quote"]);
  assert.equal((await c.call("actions_describe", { action: "chain.read" })).isError, true);
  assert.equal((await c.call("chain_read", {})).isError, true);
  await c.close();

  for (const name of ["swap_prepare", "swap.prepare", "execute", "x402.prepare", "nonsense"]) {
    assert.throws(() => createKitMcpServer({} as Kit, { actions, mode: "research", tools: ["chain_read", name] }), (e: Error) => {
      assert.ok(e.message.startsWith(`tools: "${name}" cannot be offered in research mode, which has no tool that prepares, signs or sends a transaction. This mode can offer: chain_read, swap_quote, swap_preview, `), e.message);
      return true;
    });
  }
  assert.throws(() => toolDefinitions({ actions, tools: ["nonsense"] }), /tools: unknown tool "nonsense"/);
  assert.throws(() => toolDefinitions({ actions, tools: ["chain_read", "chain.read"] }), /tools: "chain\.read" is listed twice/);

  const t = await connect({ mode: "trade", tools: ["swap_prepare", "actions_search", "actions_describe"] });
  assert.deepEqual(await t.listed(), ["swap_prepare", "actions_search", "actions_describe"]);
  assert.deepEqual((await t.found()).map((r) => r.name), ["swap_prepare"]);
  assert.match(textOf(await t.call("actions_describe", { action: "swap_quote" })), /no action "swap_quote"/);
  await t.close();
});

test("the mode is fixed: a wrong name is an error, and nothing a caller sends or a later change of the options moves it", async () => {
  for (const mode of ["Research", "reserach", "", "all"] as unknown as KitMode[]) {
    assert.throws(() => createKitMcpServer({} as Kit, { actions, mode }), /mode must be research or trade/);
    assert.throws(() => toolDefinitions({ actions, mode }), /mode must be research or trade/);
    await assert.rejects(loadKitFromEnv({ cwd: "/nonexistent", env: {}, mode }), KitConfigError);
  }
  const opts: KitMcpServerOptions = { mode: "research" };
  const kit = createKit({ policy, actions, rpc, secret: SECRET, clock: () => T0, simulate: async () => okSim });
  const server = createKitMcpServer(kit, Object.assign(opts, { actions, policy }));
  opts.mode = "trade";
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  for (const name of ["status", "actions_search", "actions_describe"]) {
    const r = await client.callTool({ name, arguments: { action: "chain.read", mode: "trade" } });
    assert.match(textOf(r), /invalid arguments/, name);
  }
  assert.match(textOf(await client.callTool({ name: "execute", arguments: {} })), /research mode/);
  for (const t of (await client.listTools()).tools) assert.ok(!("mode" in (t.inputSchema.properties ?? {})), t.name);
  await client.close(); await server.close();
});

test("research says its mode in status and in its instructions; the trade answers do not change", async () => {
  const c = await connect({ mode: "research" });
  const s = await c.call("status");
  const body = bodyOf<{ mode: string; signer: string; tools: { name: string }[] }>(s);
  assert.deepEqual([body.mode, body.signer], ["research", "none"]);
  assert.deepEqual(body.tools.map((t) => t.name), [...RESEARCH_TOOL_NAMES]);
  assert.match(textOf(s), /mode research/);
  assert.equal(c.client.getInstructions(), RESEARCH_INSTRUCTIONS);
  assert.ok(RESEARCH_INSTRUCTIONS.length <= SERVER_INSTRUCTIONS_MAX);
  assert.doesNotMatch(RESEARCH_INSTRUCTIONS, /\b(safe|secure|best|guaranteed?|fee-free)\b/i);
  assert.doesNotMatch(RESEARCH_INSTRUCTIONS, /swap_prepare|x402_prepare|intent_id|\bexecute\b/);
  await c.close();
  const t = await connect({ mode: "trade" });
  assert.equal("mode" in bodyOf<object>(await t.call("status")), false);
  await t.close();
});

// ── What a research process loads ────────────────────────────────────────────

const inDir = async (fn: (cwd: string) => Promise<void> | void) => {
  const cwd = mkdtempSync(join(tmpdir(), "sato-kit-modes-"));
  try { await fn(cwd); } finally { rmSync(cwd, { recursive: true, force: true }); }
};

test("loadKitFromEnv in research reads no signer setting and no key, never touches .sato, and its kit cannot prepare", () => inDir(async (cwd) => {
  writeFileSync(join(cwd, ".sato"), "not a folder"); // any use of .sato/ fails on this
  await assert.rejects(loadKitFromEnv({ cwd, env: {} }), /ENOTDIR|EEXIST/);
  const read: string[] = [];
  const env = new Proxy({ SATO_SIGNER: "anything", SATO_FORK_PRIVATE_KEY: "0xnot-a-key" } as Record<string, string | undefined>, {
    get: (t, k) => { read.push(String(k)); return t[String(k)]; },
  });
  const l = await loadKitFromEnv({ cwd, env, mode: "research", rpc: "http://127.0.0.1:1" });
  assert.deepEqual([l.mode, l.signer], ["research", null]);
  assert.deepEqual(read.filter((k) => /SIGNER|KEY/.test(k)), []);
  assert.equal(readFileSync(join(cwd, ".sato"), "utf8"), "not a folder");
  assert.ok(l.actions.every((a) => !("build" in a)));
  assert.deepEqual(l.kit.search("prepare").filter((d) => d.effects.includes("sign")), []);
  await assert.rejects(l.kit.prepare("swap.prepare", SWAP), /unknown action/);
  await assert.rejects(l.kit.execute({ intent_id: `si_${"a".repeat(43)}` }), /unknown intent_id/);
}));

test("the research instructions say where answers come from, and the kit does that: a node for chain_read, live services for prices", () => inDir(async (cwd) => {
  assert.match(RESEARCH_INSTRUCTIONS, /chain_read answers only from a node: the RPC configured for that chain or, on the fork network, a local fork that is running\. With neither, it fails\./);
  assert.match(RESEARCH_INSTRUCTIONS, /quotes and previews do not use the fork\. On every network they ask live services over the internet/);
  const [asked, nodes]: [string[], string[]] = [[], []];
  const fetch = (async (url: unknown) => { asked.push(new URL(String(url instanceof Request ? url.url : url)).hostname); throw new Error("offline"); }) as unknown as typeof globalThis.fetch;
  const makeClient = ((url: string) => { nodes.push(url); return { getBlockNumber: async () => { throw new Error("no node"); } }; }) as never;
  const block = { chain: "base", kind: "block_number" };
  const load = (o: object = {}) => loadKitFromEnv({ cwd, env: {}, mode: "research", fetch, makeClient, ...o });

  const fork = await load();
  assert.equal(fork.network, "fork");
  await assert.rejects(fork.kit.read("chain.read", block));
  assert.deepEqual([nodes, asked], [["http://127.0.0.1:8545"], []]);
  const { taker: _t, ...pair } = SWAP;
  await fork.kit.read("swap.quote", SWAP).catch(() => undefined);
  assert.deepEqual([...new Set(asked)].sort(), ["li.quest", "satohub.ai"]);
  asked.length = 0;
  await fork.kit.read("swap.preview", pair);
  assert.deepEqual([[...new Set(asked)], nodes.length], [["satohub.ai"], 1]);

  await assert.rejects((await load({ env: { SATO_RPC_URL_BASE: "http://node.test" } })).kit.read("chain.read", block));
  assert.equal(nodes.at(-1), "http://node.test");
  writeFileSync(join(cwd, "policy.json"), JSON.stringify({ schema: "sato.policy/v1", network: "mainnet" }));
  await assert.rejects((await load()).kit.read("chain.read", block), /no RPC URL for base on mainnet/);
  assert.equal(nodes.length, 2);
}));

const MAIN = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
/** One session with `sato-kit mcp …`: what it lists, and what execute answers. Offline: neither needs a chain. */
function session(cwd: string, args: string[], env: Record<string, string> = {}) {
  const say = (m: object) => JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n";
  const r = spawnSync(process.execPath, [MAIN, "mcp", ...args], {
    cwd, encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH ?? "", HOME: cwd, ...env },
    input: say({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } })
      + say({ method: "notifications/initialized" }) + say({ id: 2, method: "tools/list" })
      + say({ id: 3, method: "tools/call", params: { name: "execute", arguments: { intent_id: `si_${"a".repeat(43)}` } } }),
  });
  const msgs = r.status === 0 ? r.stdout.trim().split("\n").map((l) => JSON.parse(l) as { id: number; result: never }) : [];
  const at = <T>(id: number) => msgs.find((m) => m.id === id)?.result as T | undefined;
  return { code: r.status, stderr: r.stderr, names: at<{ tools: { name: string }[] }>(2)?.tools.map((t) => t.name), execute: at<object>(3) ? textOf(at<object>(3)) : "" };
}

test("sato-kit mcp with no signer configured offers the research set and leaves no .sato behind", () => inDir((cwd) => {
  const cases: [string[], Record<string, string>][] = [[[], {}], [[], { SATO_SIGNER: "" }], [["--mode", "research"], { SATO_SIGNER: "viem-local-fork" }], [["--mode=research"], { SATO_SIGNER: "anything" }]];
  for (const [args, env] of cases) {
    const s = session(cwd, args, env);
    assert.equal(s.code, 0, s.stderr);
    assert.deepEqual(s.names, [...RESEARCH_TOOL_NAMES]);
    assert.ok(s.execute.includes(refusal("execute")), s.execute);
    assert.equal(existsSync(join(cwd, ".sato")), false);
  }
}));

test("sato-kit mcp with a signer configured, or with --mode trade, is what it was", () => inDir((cwd) => {
  const signer = session(cwd, [], { SATO_SIGNER: "viem-local-fork" });
  assert.deepEqual(signer.names, [...DEFAULT_TOOL_NAMES], signer.stderr);
  assert.ok(existsSync(join(cwd, ".sato", "intent.key")));
  const chosen = session(cwd, ["--mode", "trade"]);
  assert.deepEqual(chosen.names, [...DEFAULT_TOOL_NAMES], chosen.stderr);
  const wrong = session(cwd, [], { SATO_SIGNER: "cdp" }); // a signer was meant: still an error, not research
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /SATO_SIGNER="cdp" is not supported/);
  for (const bad of ["Trade", "all", ""]) {
    const b = session(cwd, ["--mode", bad]);
    assert.equal(b.code, 1);
    assert.match(b.stderr, /--mode must be research or trade/);
  }
}));

test("a SATO_SIGNER made only of spaces is an error, not research mode and not a server without a signer", () => inDir(async (cwd) => {
  for (const blank of [" ", "   ", "\t"]) {
    const s = session(cwd, [], { SATO_SIGNER: blank });
    assert.equal(s.code, 1, JSON.stringify(blank));
    assert.ok(s.stderr.includes(`SATO_SIGNER="${blank}" is not supported`), s.stderr);
    assert.equal(s.names, undefined);
    await assert.rejects(loadKitFromEnv({ cwd, env: { SATO_SIGNER: blank } }), KitConfigError);
  }
  assert.equal(existsSync(join(cwd, ".sato")), false);
}));

test("the CLI's own commands are not in a mode: prepare still works without a signer", () => inDir(async (cwd) => {
  const l = await loadKitFromEnv({ cwd, env: {} });
  assert.equal(l.mode, "trade");
  assert.ok(l.actions.some((a) => a.descriptor.id === "swap.prepare"));
  const r = spawnSync(process.execPath, [MAIN, "prepare", "swap.prepare", "--input", "{}", "--mode", "trade"], { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: cwd } });
  assert.match(r.stderr, /prepare does not accept --mode/);
}));
