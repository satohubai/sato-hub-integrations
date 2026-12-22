// Each framework gets callable tools from the bridge. A framework whose package
// is not installed skips with the reason.
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createKitBridge } from "../src/bridge/index.js";
import type { BridgeResult } from "../src/bridge/index.js";

const FAKE = fileURLToPath(new URL("../../test/fixtures/bridge/fake-sato-agent.mjs", import.meta.url));
const bridge = createKitBridge({ cli: [process.execPath, FAKE], env: { FAKE_KIT_MODE: "ok_read" } });
const READ = bridge.tools();
const ALL = bridge.tools({ actions: true });
const NAMES = ALL.map((t) => t.name);

async function load<T>(t: TestContext, path: () => Promise<T>): Promise<T | null> {
  try {
    return await path();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw e;
    t.skip(`peer package not installed: ${(e as Error).message.split("\n")[0]}`);
    return null;
  }
}

function ranStatus(result: unknown) {
  const r = (typeof result === "string" ? JSON.parse(result) : result) as BridgeResult;
  assert.equal(r.status, "ok");
  assert.equal(r.command, "status");
  assert.equal(r.ran, true);
}

test("AI SDK: a model's tool call runs the kit", async (t) => {
  const adapter = await load(t, () => import("../src/adapters/ai-sdk.js"));
  const ai = await load(t, () => import("ai"));
  const mock = await load(t, () => import("ai/test"));
  if (!adapter || !ai || !mock) return;
  assert.deepEqual(Object.keys(adapter.bridgeAiTools(ALL)), NAMES);
  const model = new mock.MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "sato_agent_status", input: "{}" }],
      finishReason: { unified: "tool-calls", raw: undefined },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      warnings: [],
    }),
  });
  const out = await ai.generateText({ model, tools: adapter.bridgeAiTools(READ), prompt: "status" });
  ranStatus(out.toolResults[0]?.output);
});

test("Claude Agent SDK: an MCP server that lists and calls the tools", async (t) => {
  const adapter = await load(t, () => import("../src/adapters/claude-agent-sdk.js"));
  const client = await load(t, () => import("@modelcontextprotocol/sdk/client/index.js"));
  const memory = await load(t, () => import("@modelcontextprotocol/sdk/inMemory.js"));
  if (!adapter || !client || !memory) return;
  const server = adapter.createBridgeSdkServer(ALL);
  const [a, b] = memory.InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  const mcp = new client.Client({ name: "test", version: "0" });
  await mcp.connect(b);
  const listed = await mcp.listTools();
  assert.deepEqual(listed.tools.map((x) => x.name), NAMES);
  assert.equal(listed.tools.find((x) => x.name === "sato_agent_status")!.annotations?.readOnlyHint, true);
  assert.equal(listed.tools.find((x) => x.name === "sato_agent_send")!.annotations?.destructiveHint, true);
  const called = await mcp.callTool({ name: "sato_agent_status", arguments: {} });
  ranStatus((called.content as Array<{ text: string }>)[0]!.text);
  await mcp.close();
});

test("OpenAI Agents: function tools that invoke", async (t) => {
  const adapter = await load(t, () => import("../src/adapters/openai-agents.js"));
  const agents = await load(t, () => import("@openai/agents"));
  if (!adapter || !agents) return;
  const tools = adapter.bridgeOpenAITools(ALL);
  assert.deepEqual(tools.map((x) => x.name), NAMES);
  ranStatus(await tools[0]!.invoke(new agents.RunContext({}), "{}"));
});

test("LangChain: tools that invoke", async (t) => {
  const adapter = await load(t, () => import("../src/adapters/langchain.js"));
  if (!adapter) return;
  const tools = adapter.bridgeLangChainTools(ALL);
  assert.deepEqual(tools.map((x) => x.name), NAMES);
  ranStatus(await tools[0]!.invoke({}));
});

test("Eliza: a plugin whose actions run", async (t) => {
  const adapter = await load(t, () => import("../src/adapters/eliza.js"));
  if (!adapter) return;
  const plugin = adapter.bridgeElizaPlugin(ALL);
  assert.deepEqual(plugin.actions.map((a) => a.name), NAMES.map((n) => n.toUpperCase()));
  const result = await plugin.actions[0]!.handler({} as never, { content: {} } as never, undefined, { parameters: {} }, undefined);
  assert.equal(result?.success, true);
  ranStatus(result?.text);
});

test("AgentKit: an action provider that invokes", async (t) => {
  const adapter = await load(t, () => import("../src/adapters/agentkit.js"));
  if (!adapter) return;
  const provider = adapter.bridgeActionProvider(ALL);
  assert.equal(provider.supportsNetwork({ protocolFamily: "svm" }), true);
  const actions = provider.getActions({} as never);
  assert.deepEqual(actions.map((a) => a.name), NAMES);
  ranStatus(await actions[0]!.invoke({}));
});

test("GOAT: a plugin that core's getTools takes", async (t) => {
  const adapter = await load(t, () => import("../src/adapters/goat.js"));
  if (!adapter) return;
  const plugin = adapter.bridgeGoatPlugin(ALL);
  assert.equal(plugin.supportsChain({ type: "evm", id: 8453 }), true);
  const goat = await load(t, () => import("@goat-sdk/core"));
  if (!goat) return;
  const wallet = { getChain: () => ({ type: "evm", id: 8453 }), getCoreTools: () => [] };
  const tools = await goat.getTools({ wallet: wallet as never, plugins: [plugin as never] });
  assert.deepEqual(tools.map((x) => x.name), NAMES);
  ranStatus(await tools[0]!.execute({}));
});
