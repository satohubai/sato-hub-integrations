// The owner's stop at every door: the command line, a project's kit in this and
// other processes, the MCP server, the adapters and the Sato OS hand-off.
// Temp folders, anvil's public test key, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { privateKeyToAccount } from "viem/accounts";
import { loadKitFromEnv } from "../src/index.js";
import { kitSurface } from "../src/adapters/_dispatch.js";
import { runCli } from "../src/cli/run.js";
import { createKit } from "../src/kit.js";
import { fileIntentStore } from "../src/intent/index.js";
import { fileStop, setStop } from "../src/intent/stop-file.js";
import { createKitMcpServer } from "../src/mcp/server.js";
import { fileReceiptLog } from "../src/receipts/index.js";
import { proposeIntent } from "../src/sato-os/index.js";
import { humanApprove } from "../src/signers/index.js";
import type { UnsignedTypedData } from "../src/spec/index.js";
import type { AnyAction, Kit, PrepareAction } from "../src/types.js";
import { SECRET, descriptor, okSim, policy, readAction, rpc, sendAction } from "./kit-fixtures.js";
import { stubSigner, thrown } from "./spend-fixtures.js";

const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // anvil's public test key
const ME = privateKeyToAccount(TEST_KEY).address;
const SIGNING = { SATO_SIGNER: "viem-local-fork", SATO_FORK_PRIVATE_KEY: TEST_KEY };
const note: UnsignedTypedData = {
  kind: "typed_data", chain: "base-sepolia", chain_id: 84532, signer: ME,
  domain: { chainId: 84532 }, types: { Note: [{ name: "n", type: "uint256" }] }, primaryType: "Note", message: { n: "1" }, submit: null,
};
/** Signed in this process by the env signer, with no RPC and no simulation. */
const signNote: PrepareAction = {
  descriptor: descriptor("test.note", ["sign"]),
  build: async () => ({
    params: {}, unsigned: note, summary: "Sign a note", fee_disclosure: null,
    facts: { action: "test.note", chain: "base-sepolia", network: "fork", usd_value: 1, usd_spent_today: 0 },
  }),
};
const actions = [signNote, sendAction, readAction] as AnyAction[];

const inDir = async (fn: (cwd: string) => Promise<void> | void) => {
  const cwd = mkdtempSync(join(tmpdir(), "sato-kit-stop-"));
  try { await fn(cwd); } finally { rmSync(cwd, { recursive: true, force: true }); }
};
const MAIN = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
function cli(cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd, encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH ?? "", HOME: cwd, ...env } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, body: () => JSON.parse(r.stdout) as any };
}
let hubCalls = 0;
const load = (cwd: string, o: object = {}) => loadKitFromEnv({ cwd, env: SIGNING, actions, fetch: (async () => { hubCalls += 1; throw new Error("Sato Hub is unreachable"); }) as never, ...o });
const receiptsOf = (cwd: string) => readFileSync(join(cwd, ".sato", "receipts.jsonl"), "utf8");
const isStopped = (e: Error & { code?: string }) => { assert.equal(e.code, "kit_stopped", e.message); return true; };

// ── The command line, and two processes on one folder ───────────────────────

test("CLI: `stop` in another process stops an intent this one prepared; `resume` lets it run; the Hub is never asked", () => inDir(async (cwd) => {
  hubCalls = 0;
  const { kit } = await load(cwd);
  const { intent_id } = await kit.prepare("test.note", {});
  const log = receiptsOf(cwd);
  const stop = cli(cwd, ["stop", "--json"]);
  assert.equal(stop.code, 0, stop.stderr);
  const b = stop.body();
  assert.deepEqual([b.ok, b.command, b.result.stopped, b.result.was_stopped], [true, "stop", true, false]);
  assert.match(b.result.since, /^\d{4}-/);
  await assert.rejects(kit.execute({ intent_id }), isStopped);
  await assert.rejects(kit.prepare("test.note", {}), isStopped);
  assert.deepEqual(await kit.read("test.read", { x: 2 }), { y: 4 });
  assert.equal(receiptsOf(cwd), log);
  // A third process, by the CLI: the same answer, a stable code, exit 1.
  const run = cli(cwd, ["execute", "--intent", intent_id, "--json"], SIGNING);
  assert.equal(run.code, 1);
  assert.equal(run.body().error.code, "kit_stopped");
  assert.match(run.body().error.message, /still unused/);
  assert.equal(receiptsOf(cwd), log);
  const resume = cli(cwd, ["resume", "--json"]);
  assert.deepEqual([resume.code, resume.body().result.stopped, resume.body().result.was_stopped], [0, false, true]);
  const done = cli(cwd, ["execute", "--intent", intent_id, "--json"], SIGNING);
  assert.equal(done.code, 0, done.stdout);
  assert.equal(done.body().receipt.status, "executed");
  const fresh = await kit.prepare("test.note", {});
  assert.equal((await kit.execute({ intent_id: fresh.intent_id })).status, "executed");
  assert.equal(hubCalls, 0);
}));

test("two processes: a stop by the CLI while this one waits for a person is seen after their yes", () => inDir(async (cwd) => {
  const sato = join(cwd, ".sato");
  const log: string[] = [];
  const kit = createKit({
    policy, rpc, secret: SECRET, actions, simulate: async () => okSim, stop: fileStop(sato),
    intents: fileIntentStore(join(sato, "intents")), receipts: fileReceiptLog(join(sato, "receipts.jsonl")),
    signer: humanApprove(stubSigner(log), async () => { assert.equal(cli(cwd, ["stop"]).code, 0); return true; }),
  });
  const { intent_id } = await kit.prepare("test.send", { amount: "1" });
  const e = (await thrown(kit.execute({ intent_id }))) as Error & { code?: string };
  isStopped(e);
  assert.deepEqual(log, []);
  assert.deepEqual((await kit.receipts.read()).map((r) => r.status), ["prepared", "refused"]);
}));

test("two processes: once `stop` has returned, a process that keeps preparing and executing makes no further receipt", () => inDir(async (cwd) => {
  const src = new URL("../src/", import.meta.url).href;
  const WORKER = `
    import { createKit } from ${JSON.stringify(src + "kit.js")};
    import { fileIntentStore } from ${JSON.stringify(src + "intent/index.js")};
    import { fileStop } from ${JSON.stringify(src + "intent/stop-file.js")};
    import { fileReceiptLog } from ${JSON.stringify(src + "receipts/index.js")};
    import { POLICY_DEFAULTS, POLICY_SCHEMA_ID } from ${JSON.stringify(src + "spec/index.js")};
    const sato = process.argv[1];
    const note = ${JSON.stringify(note)};
    const kit = createKit({
      policy: { schema: POLICY_SCHEMA_ID, version: 1, ...POLICY_DEFAULTS }, rpc: () => { throw new Error("no rpc"); }, secret: new Uint8Array(32).fill(7), stop: fileStop(sato),
      intents: fileIntentStore(sato + "/intents"), receipts: fileReceiptLog(sato + "/receipts.jsonl"),
      signer: { kind: "viem-local", testOnly: true, address: async () => note.signer, sendTransaction: async () => { throw new Error("no"); }, signTypedData: async () => "0x" + "ab".repeat(65) },
      actions: [{ descriptor: ${JSON.stringify(signNote.descriptor)}, build: async () => ({ params: {}, unsigned: note, summary: "s", fee_disclosure: null, facts: { action: "test.note", chain: "base-sepolia", network: "fork", usd_value: 0, usd_spent_today: 0 } }) }],
    });
    let refused = 0;
    while (refused < 20) {
      try { const p = await kit.prepare("test.note", {}); await kit.execute({ intent_id: p.intent_id }); process.stdout.write("x"); }
      catch (e) { if (e.code !== "kit_stopped") throw e; refused += 1; await new Promise((r) => setTimeout(r, 5)); }
    }
  `;
  const sato = join(cwd, ".sato");
  const p = spawn(process.execPath, ["--input-type=module", "-e", WORKER, sato], { stdio: ["ignore", "pipe", "pipe"] });
  let [out, err] = ["", ""];
  p.stderr.on("data", (d) => { err += d; });
  const closed = new Promise<number | null>((r) => p.on("close", r));
  await new Promise<void>((r) => { p.stdout.on("data", (d) => { out += d; if (out.length >= 3) r(); }); void closed.then(() => r()); });
  assert.equal(cli(cwd, ["stop"]).code, 0, err);
  // What was already past the last check may still come back; after that nothing does.
  await new Promise((r) => setTimeout(r, 150));
  const after = receiptsOf(cwd);
  assert.equal(await closed, 0, err);
  assert.equal(receiptsOf(cwd), after);
  assert.ok(out.length >= 3);
}));

test("CLI: stop and resume need no kit: they work with a broken policy and wrong settings, twice, and before the kit has run", () => inDir((cwd) => {
  writeFileSync(join(cwd, "policy.json"), "{ not json");
  const wrong = { SATO_SIGNER: "nope", SATO_MODULES: "nope" };
  const first = cli(cwd, ["stop"], wrong);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /stopped/i);
  assert.match(first.stdout, /no \.sato/i, "says it when this may be the wrong folder");
  assert.ok(first.stdout.includes(cwd.split("/").at(-1)!), "names the folder");
  const again = cli(cwd, ["stop", "--json"], wrong).body();
  assert.deepEqual([again.result.stopped, again.result.was_stopped], [true, true]);
  assert.deepEqual(readdirSync(join(cwd, ".sato")), ["stop.json"]);
  assert.equal(cli(cwd, ["resume"], wrong).code, 0);
  const none = cli(cwd, ["resume"], wrong);
  assert.equal(none.code, 0);
  assert.match(none.stdout, /was not stopped/);
  assert.deepEqual(readdirSync(join(cwd, ".sato")), []);
}));

test("CLI: a stop that cannot be written says that the kit is not stopped; one that cannot be ended says that it still is", () => inDir((cwd) => {
  writeFileSync(join(cwd, ".sato"), "a file, not a folder");
  const a = cli(cwd, ["resume", "--json"]);
  assert.deepEqual([a.code, a.body().error.code], [1, "stop_not_ended"]);
  assert.match(a.body().error.message, /still stopped/);
  rmSync(join(cwd, ".sato"));
  mkdirSync(join(cwd, ".sato", "stop.json"), { recursive: true });
  const b = cli(cwd, ["resume", "--json"]);
  assert.deepEqual([b.code, b.body().error.code], [1, "stop_not_ended"]);
  // The folder under that name already counts as a stop, so a failed write here does not leave the kit running.
  const c = cli(cwd, ["stop", "--json"]);
  assert.deepEqual([c.code, c.body().result.stopped], [0, true]);
}));

test("CLI: resume that removed the stop but could not sync the folder says it has ended, and that it may come back", { skip: process.getuid?.() === 0 || process.platform === "win32" }, () => inDir(async (cwd) => {
  const sato = join(cwd, ".sato");
  for (const args of [["resume", "--json"], ["resume"]]) {
    await setStop(sato);
    chmodSync(sato, 0o300); // names can be removed, but the folder cannot be opened to sync it
    let r;
    try {
      r = cli(cwd, args);
    } finally {
      chmodSync(sato, 0o700);
    }
    assert.ok(!existsSync(join(sato, "stop.json")), "the stop is gone: the kit can sign again");
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /may come back after a power cut/);
    assert.doesNotMatch(r.stdout + r.stderr, /still stopped/);
    if (args[1]) assert.deepEqual([r.body().result.stopped, r.body().result.was_stopped], [false, true]);
  }
}));

test("CLI: a stop that failed to write is an error with exit 1",{ skip: process.getuid?.() === 0 }, () => inDir((cwd) => {
  mkdirSync(join(cwd, ".sato"), { mode: 0o500 });
  const r = cli(cwd, ["stop", "--json"]);
  assert.deepEqual([r.code, r.body().ok, r.body().error.code], [1, false, "stop_failed"]);
  assert.match(r.body().error.message, /NOT stopped/);
}));

test("CLI: in a .sato/ this user cannot look into, stop, resume and doctor claim nothing, with a stop there or without", { skip: process.getuid?.() === 0 }, () => inDir(async (cwd) => {
  const sato = join(cwd, ".sato");
  for (const there of [false, true]) {
    mkdirSync(sato, { recursive: true });
    if (there) await setStop(sato);
    chmodSync(sato, 0o000);
    try {
      const s = cli(cwd, ["stop", "--json"]);
      assert.deepEqual([s.code, s.body().ok, s.body().error.code], [1, false, "stop_failed"]);
      assert.match(s.body().error.message, /no stop was written: this user cannot look into .*may still be running/);
      const plain = cli(cwd, ["stop"]);
      assert.deepEqual([plain.code, plain.stdout], [1, ""]);
      const r = cli(cwd, ["resume", "--json"]);
      assert.deepEqual([r.code, r.body().error.code], [1, "stop_not_ended"]);
      assert.match(r.body().error.message, /ended no stop: this user cannot look into .*not known/);
      const io = { stderr: () => {}, env: {}, cwd, isTTY: false, fetch: (async () => { throw new Error("offline"); }) as never };
      let [text, json] = ["", ""];
      await runCli(["doctor"], { ...io, stdout: (x) => { text += x; } });
      await runCli(["doctor", "--json"], { ...io, stdout: (x) => { json += x; } });
      assert.match(text, /STOP NOT KNOWN: this user cannot look into .*may still be running/);
      assert.doesNotMatch(text, /STOPPED/);
      const { stopped } = JSON.parse(json).result;
      assert.equal(stopped.reason, "unreadable");
      assert.match(stopped.note, /may still be running/);
    } finally {
      chmodSync(sato, 0o700);
    }
    assert.deepEqual(readdirSync(sato), there ? ["stop.json"] : [], "nothing was written or removed");
  }
}));

test("CLI: a stop.json that is there counts as stopped, also damaged, as a folder or as a link to nowhere", () => inDir((cwd) => {
  const at = join(cwd, ".sato", "stop.json");
  const put: Record<string, () => void> = {
    damaged: () => writeFileSync(at, "{"),
    "a folder": () => mkdirSync(at),
    "a link to nowhere": () => symlinkSync(join(cwd, "gone"), at),
  };
  for (const [name, make] of Object.entries(put)) {
    mkdirSync(join(cwd, ".sato"), { recursive: true });
    make();
    const r = cli(cwd, ["stop", "--json"]);
    assert.equal(r.code, 0, name);
    const { stopped, was_stopped, reason } = r.body().result;
    assert.deepEqual([stopped, was_stopped, reason], [true, true, "unreadable"], name);
    rmSync(join(cwd, ".sato"), { recursive: true });
  }
}));

test("CLI: stop and resume take no arguments, and the help says who ends a stop", () => inDir((cwd) => {
  for (const args of [["stop", "x"], ["resume", "x"], ["resume", "--intent", "si_x"], ["stop", "--policy", "p"]]) {
    const r = cli(cwd, [...args, "--json"]);
    assert.deepEqual([r.code, r.body().error.code], [1, "usage"], args.join(" "));
  }
  assert.equal(existsSync(join(cwd, ".sato")), false);
  const help = cli(cwd, ["--help"]).stdout;
  assert.match(help, /sato-kit stop \| resume .*only its owner should resume/);
}));

test("CLI: doctor works while stopped and says so, also for a damaged stop; without one it says nothing", () => inDir(async (cwd) => {
  const doctor = async (...args: string[]) => {
    let out = "";
    const code = await runCli(["doctor", ...args], { stdout: (s) => { out += s; }, stderr: () => {}, env: {}, cwd, isTTY: false, fetch: (async () => { throw new Error("offline"); }) as never });
    return { code, out };
  };
  const before = await doctor("--json");
  assert.equal("stopped" in JSON.parse(before.out).result, false);
  assert.doesNotMatch((await doctor()).out, /stopped/i);
  await setStop(join(cwd, ".sato"));
  const on = await doctor("--json");
  assert.equal(on.code, 0);
  assert.equal(JSON.parse(on.out).result.stopped.reason, "owner");
  assert.equal(JSON.parse(on.out).result.policy.valid, true);
  assert.match((await doctor()).out, /STOPPED since \d{4}-/);
  writeFileSync(join(cwd, ".sato", "stop.json"), "{");
  assert.deepEqual(JSON.parse((await doctor("--json")).out).result.stopped, { reason: "unreadable" });
  // Also when the rest of the configuration does not load.
  writeFileSync(join(cwd, "policy.json"), "{");
  const broken = JSON.parse((await doctor("--json")).out).result;
  assert.deepEqual([broken.policy.valid, broken.stopped], [false, { reason: "unreadable" }]);
}));

// ── Research ────────────────────────────────────────────────────────────────

test("a research kit reads while stopped, has no stop of its own and prepares nothing either way", () => inDir(async (cwd) => {
  await setStop(join(cwd, ".sato"));
  for (const o of [{ mode: "research" }, { modules: ["research"], actions: undefined }]) {
    const { kit } = await load(cwd, o);
    assert.ok(!("stopState" in kit));
    if (o.mode) assert.deepEqual(await kit.read("test.read", { x: 1 }), { y: 2 });
    assert.ok(kit.search("").length > 0);
    const e = (await thrown(kit.execute({ intent_id: `si_${"a".repeat(43)}` }))) as Error & { code?: string };
    assert.notEqual(e.code, "kit_stopped");
  }
  const doctor = cli(cwd, ["doctor", "--modules", "research", "--json"], { SATO_RPC_URL_BASE: "http://127.0.0.1:9" });
  assert.equal("stopped" in doctor.body().result, false, "a research process does not read .sato/");
}));

// ── The MCP server and the adapters ─────────────────────────────────────────

const metaOf = (r: unknown) => (r as { _meta: Record<string, any> })._meta["ai.satohub/error"];
async function connect(kit: Kit) {
  const fetch = (async () => { throw new Error("offline"); }) as unknown as typeof globalThis.fetch;
  const server = createKitMcpServer(kit, { policy, fetch, actions, toolsets: "all" });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<any>;
  return { client, call, close: async () => { await client.close(); await server.close(); } };
}

test("MCP: while stopped it lists the same tools, reads and reports the stop, refuses with a code, and no call ends it", () => inDir(async (cwd) => {
  const { kit } = await load(cwd);
  const c = await connect(kit);
  const tools = (await c.client.listTools()).tools;
  const { structuredContent: p } = await c.call("test_note");
  const open = await c.call("status");
  assert.equal("stopped" in open.structuredContent, false);
  await setStop(join(cwd, ".sato"));
  assert.deepEqual((await c.client.listTools()).tools, tools);
  for (const r of [await c.call("execute", { intent_id: p.intent_id }), await c.call("test_note")]) {
    assert.equal(r.isError, true);
    assert.equal(metaOf(r).code, "kit_stopped");
    assert.match(metaOf(r).error, /owner/);
  }
  assert.equal((await c.call("test_read", { x: 3 })).structuredContent.y, 6);
  const s = await c.call("status");
  assert.equal(s.structuredContent.stopped.reason, "owner");
  assert.match(s.content[0].text, /STOPPED/);
  for (const t of tools) {
    assert.doesNotMatch(t.name, /stop|resume|pause|start/i);
    assert.ok(!Object.keys(t.inputSchema.properties ?? {}).some((k) => /stop|resume|pause/i.test(k)), t.name);
  }
  // Every tool, called: the stop is still on.
  for (const t of tools) await c.call(t.name, t.name === "execute" ? { intent_id: p.intent_id } : t.name === "test_read" ? { x: 1 } : {}).catch(() => {});
  for (const name of ["resume", "stop", "kit_resume"]) assert.equal((await c.call(name)).isError, true);
  await assert.rejects(kit.prepare("test.note", {}), isStopped);
  await c.close();
}));

test("adapters: the same code and status", () => inDir(async (cwd) => {
  const { kit } = await load(cwd);
  const s = kitSurface(kit, { actions, policy, toolsets: "all", fetch: (async () => { throw new Error("offline"); }) as never });
  const p = await s.call("test_note", {});
  await setStop(join(cwd, ".sato"));
  const r = await s.call("execute", { intent_id: p.ok && (p.result as { intent_id: string }).intent_id });
  assert.equal(!r.ok && r.error.code, "kit_stopped");
  const st = await s.call("status", {});
  assert.equal(st.ok && (st.result as { stopped?: { reason: string } }).stopped?.reason, "owner");
}));

// ── The Sato OS hand-off ────────────────────────────────────────────────────

test("Sato OS: with the kit's stop, nothing is filed and the intent is not marked; without it a stop does not hold a proposal back", () => inDir(async (cwd) => {
  const sato = join(cwd, ".sato");
  const intents = fileIntentStore(join(sato, "intents"));
  const kit = createKit({ policy, rpc, secret: SECRET, actions, simulate: async () => okSim, intents, receipts: fileReceiptLog(join(sato, "receipts.jsonl")) });
  const p = await kit.prepare("test.send", { amount: "1" });
  await setStop(sato);
  let filed = 0;
  const fetch = (async () => { filed += 1; return new Response(JSON.stringify({ result: { structuredContent: { intentId: "int-1", status: "pending" } } }), { status: 200 }); }) as typeof globalThis.fetch;
  const opts = { baseUrl: "http://127.0.0.1:9", token: "t", fetch, intents, receipts: kit.receipts };
  await assert.rejects(proposeIntent(p, { ...opts, stop: fileStop(sato) }), isStopped);
  assert.deepEqual([filed, await intents.consumed!(p.intent_id)], [0, false]);
  assert.equal((await proposeIntent(p, opts)).proposal_id, "int-1");
}));

test("Sato OS: a stop set while the store is read is seen before the intent is marked", () => inDir(async (cwd) => {
  const sato = join(cwd, ".sato");
  const intents = fileIntentStore(join(sato, "intents"));
  const kit = createKit({ policy, rpc, secret: SECRET, actions, simulate: async () => okSim, intents, receipts: fileReceiptLog(join(sato, "receipts.jsonl")) });
  const p = await kit.prepare("test.send", { amount: "1" });
  const slow = { ...intents, get: async (id: string) => { const r = await intents.get(id); await setStop(sato); return r; } };
  let filed = 0;
  const fetch = (async () => { filed += 1; return new Response("{}", { status: 200 }); }) as typeof globalThis.fetch;
  await assert.rejects(proposeIntent(p, { baseUrl: "http://127.0.0.1:9", token: "t", fetch, intents: slow, stop: fileStop(sato) }), isStopped);
  assert.deepEqual([filed, await intents.consumed!(p.intent_id)], [0, false]);
}));
