// Review finding 11: the adapters, the MCP server and the CLI pass an uncertain send on as what it is.
// No network: the CLI test replaces globalThis.fetch, and its key is generated in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { kitSurface } from "../src/adapters/_dispatch.js";
import { runCli } from "../src/cli/index.js";
import { createKit } from "../src/kit.js";
import { fileIntentStore, loadOrCreateIntentSecret } from "../src/intent/index.js";
import { createKitMcpServer, ERROR_META_KEY } from "../src/mcp/server.js";
import { fileReceiptLog } from "../src/receipts/index.js";
import type { ReceiptLog, Signer } from "../src/types.js";
import { okSim, rpc } from "./kit-fixtures.js";
import { ACTIONS, STORE_KINDS, TX_HASH, capped, inTemp, spendKit, stubSigner } from "./spend-fixtures.js";

type SendBody = { code: string; message: string; send_state: string; counted: boolean; intent_id: string; receipt: { status: string; intent_id: string } | null; tx_hash?: string };

/** "input" and "must be" are the words the old text test read as bad input. */
const LOOKS_LIKE_BAD_INPUT = "gateway timeout: input must be resubmitted";
const throwsAfterSend: Partial<Signer> = { async sendTransaction() { throw new Error(LOOKS_LIKE_BAD_INPUT); } };
const outcomeFails = (inner: ReceiptLog): ReceiptLog => ({
  ...inner,
  append: (d) => (d.mandate.approval === "none" ? inner.append(d) : Promise.reject(new Error("ENOSPC: no space left on device"))),
});

function assertUncertain(e: SendBody, intent_id: string): void {
  assert.equal(e.code, "uncertain_send");
  assert.equal(e.send_state, "uncertain");
  assert.equal(e.counted, true);
  assert.equal(e.intent_id, intent_id);
  assert.equal(e.receipt?.status, "failed");
  assert.equal(e.receipt?.intent_id, intent_id);
  assert.match(e.message, /may have been sent/);
  assert.ok(!("cause" in e), "the raw cause never travels");
}

function assertNotRecorded(e: SendBody, intent_id: string): void {
  assert.equal(e.code, "sent_not_recorded");
  assert.equal(e.send_state, "sent");
  assert.equal(e.counted, true);
  assert.equal(e.intent_id, intent_id);
  assert.equal(e.receipt, null);
  assert.equal(e.tx_hash, TX_HASH);
}

test("finding 11: every adapter's envelope gives an uncertain send, and an unrecorded one, its own code and details", async () => {
  await inTemp(async (dir) => {
    const kit = spendKit(STORE_KINDS["file store"]!(dir), stubSigner([], throwsAfterSend));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const env = await kitSurface(kit, { actions: ACTIONS }).call("execute", { intent_id });
    assert.equal(env.ok, false);
    if (!env.ok) assertUncertain(JSON.parse(JSON.stringify(env.error)) as SendBody, intent_id);
  });
  await inTemp(async (dir) => {
    const s = STORE_KINDS["file store"]!(dir);
    const kit = spendKit({ intents: s.intents, receipts: outcomeFails(s.receipts) }, stubSigner([]));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const env = await kitSurface(kit, { actions: ACTIONS }).call("execute", { intent_id });
    assert.equal(env.ok, false);
    if (!env.ok) assertNotRecorded(JSON.parse(JSON.stringify(env.error)) as SendBody, intent_id);
  });
});

test("finding 11: the MCP server puts the send details in _meta and in the text", async () => {
  await inTemp(async (dir) => {
    const kit = spendKit(STORE_KINDS["file store"]!(dir), stubSigner([], throwsAfterSend));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const server = createKitMcpServer(kit, { actions: ACTIONS, policy: capped });
    const client = new Client({ name: "test", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    const r = await client.callTool({ name: "execute", arguments: { intent_id } });
    assert.equal(r.isError, true);
    const meta = r._meta?.[ERROR_META_KEY] as SendBody & { error: string };
    assertUncertain({ ...meta, message: meta.error }, intent_id);
    const text = (r.content as Array<{ text: string }>)[0]!.text;
    assert.match(text, /"send_state": "uncertain"/);
    assert.match(text, /"status": "failed"/);
    await client.close();
    await server.close();
  });
});

test("finding 11: the CLI reports an uncertain send with its own code, the details and exit 1", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const m = JSON.parse(String(init?.body)) as { id: number; method: string };
    asked.push(m.method);
    const block = { number: "0x1", baseFeePerGas: "0x1", gasLimit: "0x1c9c380", gasUsed: "0x0", timestamp: "0x1", hash: `0x${"1".repeat(64)}`, transactions: [] };
    const answers: Record<string, unknown> = {
      eth_chainId: "0x7a69", eth_getTransactionCount: "0x0", eth_estimateGas: "0x5208", eth_gasPrice: "0x1", eth_maxPriorityFeePerGas: "0x1", eth_getBlockByNumber: block,
    };
    const body = m.method in answers ? { result: answers[m.method] } : { error: { code: -32000, message: "connection lost" } };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...body }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    for (const json of [true, false]) {
      await inTemp(async (cwd) => {
        await writeFile(join(cwd, "policy.json"), JSON.stringify(capped));
        const sato = join(cwd, ".sato");
        const kit = createKit({
          policy: capped, rpc, actions: ACTIONS, secret: await loadOrCreateIntentSecret(sato),
          intents: fileIntentStore(join(sato, "intents")), receipts: fileReceiptLog(join(sato, "receipts.jsonl")), simulate: async () => okSim,
        });
        const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
        let stdout = "";
        let stderr = "";
        const exit = await runCli(["execute", "--intent", intent_id, ...(json ? ["--json"] : [])], {
          cwd, env: { SATO_SIGNER: "viem-local-fork" }, isTTY: false, stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; },
        });
        assert.equal(exit, 1, stdout + stderr);
        assert.ok(asked.includes("eth_sendRawTransaction"), "the send must have been attempted");
        if (json) assertUncertain((JSON.parse(stdout) as { error: SendBody }).error, intent_id);
        else assert.match(stderr, /uncertain_send: send_state uncertain, counted in the daily USD total, receipt failed/);
      });
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
