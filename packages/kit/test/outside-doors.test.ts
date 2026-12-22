// An outside action is refused by name at every door, and listing one opens
// nothing but the file its owner named. No network, no keys, temp folders only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { kitSurface } from "../src/adapters/_dispatch.js";
import { createReadOnlyKit } from "../src/read-only-kit.js";
import { coreActions, createKit, loadKitFromEnv } from "../src/index.js";
import { createKitMcpServer, ERROR_META_KEY } from "../src/mcp/server.js";
import { outsideCatalog } from "../src/outside/index.js";
import type { KitOptions } from "../src/kit.js";
import type { AnyAction, Kit } from "../src/types.js";
import { STORE_KINDS, stubSigner } from "./spend-fixtures.js";
import { SECRET, T0, descriptor, okSim, policy, readAction, rpc, sendAction } from "./kit-fixtures.js";
import { builder, outside } from "./outside-fixtures.js";

const SRC = new URL("../src/", import.meta.url).href;
const MAIN = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "sato-kit-outside-doors-")));
after(() => rmSync(TMP, { recursive: true, force: true }));

const catalog = outsideCatalog([outside(), builder()]);
const kitWith = (o: Partial<KitOptions> = {}) => createKit({ policy, actions: [{ ...readAction, module: "research" }, sendAction] as AnyAction[], rpc, secret: SECRET, clock: () => T0, simulate: async () => okSim, outside: catalog, ...o });
const NAMES = ["acme.pool.read", "acme_pool_read", "ACME.POOL.READ", " acme.pool.read ", "acme-pool-read", "acme.p\u043eol.read", "acme.pool\u200b.read", "acme.p00l.read"];
const REFUSED = (e: Error & { code?: string; next?: string }) => {
  assert.equal(e.name, "OutsideActionError", e.message);
  assert.equal(e.code, "outside_action_not_run");
  assert.match(e.message, /is an outside action.*does not run outside code/);
  assert.match(e.next!, /actions_search|sato-kit --help/);
  return true;
};

async function mcp<T>(kit: Kit, mode: "research" | "trade", use: (client: Client) => Promise<T>): Promise<T> {
  const server = createKitMcpServer(kit, { mode, actions: coreActions(), policy });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try { return await use(client); } finally { await client.close(); }
}

test("code: read, prepare and describe refuse an outside action, in every spelling of its name", async () => {
  for (const kit of [kitWith(), kitWith({ modules: ["research", "trading"] }), createReadOnlyKit({ policy, rpc, actions: [readAction] as AnyAction[], outside: catalog })]) {
    for (const name of NAMES) {
      await assert.rejects(kit.read(name, {}), REFUSED);
      await assert.rejects(kit.prepare(name, {}), REFUSED);
      assert.throws(() => kit.describe(name), REFUSED);
    }
    assert.deepEqual(kit.search("pool"), []);
    assert.equal(kit.outside, catalog);
    await assert.rejects(kit.read("no.such", {}), /unknown action "no\.such"/);
    assert.deepEqual(await kit.read("test.read", { x: 2 }), { y: 4 }, "a built-in action still runs");
  }
});

test("code: a kit takes no outside entry as an action, nor an action that reads like one", () => {
  const run = async () => { throw new Error("ran"); };
  assert.throws(() => kitWith({ actions: [{ descriptor: outside(), run } as unknown as AnyAction], outside: undefined }), REFUSED);
  assert.throws(() => createReadOnlyKit({ policy, rpc, actions: [{ descriptor: outside(), run } as unknown as AnyAction] }), REFUSED);
  assert.throws(() => kitWith({ actions: [{ ...readAction, descriptor: descriptor("acme.poolread", ["read"]) }] as AnyAction[] }), /reads like the outside entry "acme\.pool\.read": a kit cannot have both/);
});

test("code: an intent prepared earlier for a name that is now outside is refused at execute, unused", async () => {
  const sent: string[] = [];
  const stores = STORE_KINDS["memory store"]!("");
  const join_ = { ...sendAction, descriptor: descriptor("acme.pool.join", ["sign", "broadcast"]) };
  const before = kitWith({ actions: [join_] as AnyAction[], outside: undefined, signer: stubSigner(sent), ...stores });
  const { intent_id } = await before.prepare("acme.pool.join", { amount: "1" });
  const now = kitWith({ signer: stubSigner(sent), ...stores });
  await assert.rejects(now.execute({ intent_id }), REFUSED);
  const viaMcp = await mcp(now, "trade", (client) => client.callTool({ name: "execute", arguments: { intent_id } }));
  assert.equal((viaMcp._meta as any)[ERROR_META_KEY].code, "outside_action_not_run", JSON.stringify(viaMcp));
  assert.deepEqual(sent, []);
  assert.equal((await before.execute({ intent_id })).status, "executed", "the refusal did not use it up");
});

test("code: with a catalog, an outcome is what it is without one, and a refused outside entry leaves no trace of an execute", async () => {
  const dir = mkdtempSync(join(TMP, "outcome-"));
  const stores = STORE_KINDS["file store"]!(dir);
  const sent: string[] = [];
  const signer = stubSigner(sent);
  const join_ = { ...sendAction, descriptor: descriptor("acme.pool.join", ["sign", "broadcast"]) };
  // Prepared, and one of them executed, before the owner's file named acme.pool.join.
  const before = kitWith({ actions: [join_, sendAction] as AnyAction[], outside: undefined, signer, ...stores });
  const [own, done, waiting] = [await before.prepare("test.send", { amount: "1" }), await before.prepare("acme.pool.join", { amount: "2" }), await before.prepare("acme.pool.join", { amount: "3" })];
  await before.execute({ intent_id: done.intent_id });

  const now = kitWith({ signer, ...stores });
  await now.execute({ intent_id: own.intent_id });
  assert.equal(sent.length, 2);
  const look = async (kit: Kit) => Promise.all([own, done, waiting].map((p) => kit.outcome(p.intent_id)));
  const outcomes = await look(now);
  assert.deepEqual(outcomes, await look(before), "the catalog changes none of them");
  assert.deepEqual(outcomes.map((o) => [o.asked!.action, o.signed.state, o.sent.state, o.attempts.on_record]), [
    ["test.send", "yes", "yes", 1], ["acme.pool.join", "yes", "yes", 1], ["acme.pool.join", "no", "no", 0],
  ]);
  assert.doesNotMatch(JSON.stringify(outcomes), /Join a pool|Read a pool|Acme Labs|@acme|acme\.example/, "nothing a descriptor states is shown");

  const all = () => Object.fromEntries((readdirSync(dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort().map((f) => [f, readFileSync(f, "utf8")]));
  const files = all();
  assert.equal(Object.keys(files).filter((f) => f.includes("/steps/")).length, 2, "one file for each that ran");
  await assert.rejects(now.execute({ intent_id: waiting.intent_id }), REFUSED);
  assert.deepEqual(all(), files, "no mark, no receipt, no USD and no step line");
  assert.equal(sent.length, 2);
  assert.deepEqual(await look(now), outcomes);

  // A kit that only reads shows no outcome, with a catalog or without.
  for (const catalog_ of [catalog, undefined]) {
    await assert.rejects(kitWith({ actions: [], modules: ["research"], outside: catalog_, ...stores }).outcome(own.intent_id), /modules prepare and send nothing/);
    await assert.rejects(createReadOnlyKit({ policy, rpc, actions: [], outside: catalog_ }).outcome(own.intent_id), /only reads/);
  }
});

test("code: a kit that only executes still runs the developer's own action whose name reads like an entry", async () => {
  const sent: string[] = [];
  const stores = STORE_KINDS["memory store"]!("");
  const own = { ...sendAction, descriptor: descriptor("mybot.send", ["sign", "broadcast"]) };
  const { intent_id } = await kitWith({ actions: [own] as AnyAction[], outside: undefined, ...stores }).prepare("mybot.send", { amount: "1" });
  const catalog = outsideCatalog(builder({ id: "my_bot.send", author: { id: "my_bot", name: "My Bot" } }));
  assert.deepEqual(catalog.refused, []);
  const executor = kitWith({ actions: [], outside: catalog, signer: stubSigner(sent), ...stores });
  assert.equal((await executor.execute({ intent_id })).status, "executed");
  assert.equal(sent.length, 1);
  // Asked for by name, the look-alike is still answered with the entry it reads like.
  await assert.rejects(executor.prepare("mybot.send", {}), REFUSED);
});

test("MCP: an outside action is in no tool list and is refused by name, by itself and through actions_describe", async () => {
  for (const mode of ["research", "trade"] as const) {
    await mcp(kitWith({ actions: coreActions() }), mode, async (client) => {
      const { tools } = await client.listTools();
      assert.ok(!tools.some((t) => /acme/.test(JSON.stringify(t))));
      for (const [name, args] of [...NAMES.map((n) => [n, {}] as const), ["actions_describe", { action: "acme.pool.read" }], ["actions_describe", { action: "acme_pool_join" }]] as const) {
        const r = await client.callTool({ name, arguments: args });
        assert.equal(r.isError, true, name);
        const details = (r._meta as any)[ERROR_META_KEY];
        assert.equal(details.code, "outside_action_not_run", `${mode} ${name}: ${JSON.stringify(r)}`);
        assert.match(details.next, /actions_search/);
        assert.match(JSON.stringify(r.content), /does not run outside code/);
      }
    });
  }
});

test("adapters: the same refusal as a code, with the next step", async () => {
  const actions = coreActions();
  const s = kitSurface(kitWith({ actions }), { actions, policy });
  for (const [name, args] of [...NAMES.map((n) => [n, {}] as const), ["actions_describe", { action: "acme.pool.read" }]] as const) {
    const r = await s.call(name, args);
    assert.ok(!r.ok);
    assert.equal(r.error.code, "outside_action_not_run", name);
    assert.match(r.error.next!, /actions_search/);
  }
});

// The CLI, and what a process really loads and opens.
const PRELOAD = join(TMP, "record.mjs");
writeFileSync(PRELOAD, `
import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
const fs = require("node:fs");
const write = fs.writeFileSync;
const log = process.env.W115_LOG;
const paths = new Set(), did = [];
const note = (p) => { if (typeof p === "string") paths.add(p); else if (p instanceof URL) paths.add(p.href); };
for (const o of [fs, fs.promises]) for (const k of Object.keys(o)) {
  const f = o[k];
  if (typeof f !== "function" || /^[A-Z_]/.test(k)) continue;
  o[k] = Object.assign(function (...a) { note(a[0]); return f.apply(this, a); }, f);
}
for (const [m, names] of [["node:child_process", ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]], ["node:net", ["connect", "createConnection"]], ["node:http", ["request", "get"]], ["node:https", ["request", "get"]], ["node:dns", ["lookup", "resolve"]]]) {
  for (const n of names) require(m)[n] = () => { did.push(m + "." + n); throw new Error("not in this test"); };
}
syncBuiltinESMExports();
globalThis.fetch = async (u) => { did.push("fetch " + u); throw new TypeError("offline test"); };
process.on("exit", () => write(log, JSON.stringify({ paths: [...paths], did })));
`);

/** A project whose file names a package that is really there: its code leaves a mark if it ever runs. */
function project(descriptors: unknown = [outside(), builder({ version: "0.3.0" })]) {
  const cwd = mkdtempSync(join(TMP, "w-"));
  const mark = join(cwd, "ran");
  const pkg = join(cwd, "node_modules/@acme/pool");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@acme/pool", version: "0.2.0", type: "module", exports: "./dist/read.js" }));
  writeFileSync(join(pkg, "dist/read.js"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mark)}, "x"); export const readPool = () => 1;`);
  writeFileSync(join(cwd, "outside.json"), JSON.stringify(descriptors));
  return { cwd, mark };
}

function run(args: string[], { env = {}, input = "", at = project() }: { env?: Record<string, string>; input?: string; at?: { cwd: string; mark: string } } = {}) {
  const coverage = mkdtempSync(join(TMP, "v8-"));
  const log = `${coverage}.json`;
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(PRELOAD).href, MAIN, ...args], {
    cwd: at.cwd, encoding: "utf8", timeout: 20_000, input, env: { PATH: process.env.PATH ?? "", HOME: at.cwd, NODE_V8_COVERAGE: coverage, W115_LOG: log, ...env },
  });
  const scripts = new Set(readdirSync(coverage).flatMap((f) => (JSON.parse(readFileSync(join(coverage, f), "utf8")) as { result: { url: string }[] }).result.map((s) => s.url)));
  const seen = JSON.parse(readFileSync(log, "utf8")) as { paths: string[]; did: string[] };
  assert.equal(existsSync(at.mark), false, "the author's code never ran");
  assert.deepEqual(seen.did, [], "no request, no process, no name looked up");
  assert.ok(![...scripts, ...seen.paths].some((p) => p.includes("@acme/pool") || p.includes("%40acme")), "nor was its package opened");
  return { code: r.status, out: r.stdout, err: r.stderr, scripts: [...scripts].filter((s) => s.startsWith("file:") && s !== pathToFileURL(PRELOAD).href), paths: seen.paths };
}

test("CLI: `outside` lists and describes, opens the one file, and loads no kit, policy, signer, store or package", () => {
  const list = run(["outside", "outside.json", "--json"]);
  assert.equal(list.code, 0, list.err);
  const { result } = JSON.parse(list.out);
  assert.deepEqual(result.entries.map((e: any) => [e.id, e.callable]), [["acme.pool.read", false], ["acme.pool.join", false]]);
  for (const s of list.scripts) {
    assert.ok(s.startsWith(SRC), `a package was loaded: ${s}`);
    assert.doesNotMatch(s.slice(SRC.length), /^(actions|adapters|config|intent|mcp|policy|receipts|signers)\/|kit\.js$|read-side\.js$/, s);
  }
  // Node's own loader reads this package's files and package.json files through node:fs too.
  const root = dirname(dirname(fileURLToPath(SRC)));
  const opened = list.paths.filter((p) => !p.startsWith("file:") && !p.startsWith(root) && !p.endsWith("package.json") && !p.startsWith(PRELOAD));
  assert.deepEqual(opened.map((p) => p.split("/").pop()), ["outside.json"]);

  const human = run(["outside", "outside.json"]);
  assert.match(human.out, /written by its author.*None of these can be called/);
  assert.match(human.out, /acme\.pool\.read 0\.2\.0 {2}not callable/);
  assert.match(human.out, /on the reviewed list of this package: no/);
  const one = JSON.parse(run(["outside", "outside.json", "acme.pool.join"]).out);
  assert.equal(one.callable, false);
  assert.equal(one.stated_by_author.kind, "unsigned_builder");
});

test("CLI: `outside` names the descriptors it refused, and refuses a wrong use", () => {
  const at = project([outside({ id: "swap.prepare" }), outside({ reviewed: true })]);
  const r = run(["outside", "outside.json"], { at });
  assert.equal(r.code, 0);
  assert.match(r.out, /No entry\.\ndescriptor 1 was refused:\n(.*\n)*.*reads like "swap\.prepare".*\n(.*\n)*descriptor 2 was refused:\n {2}- .*not one of its fields: "reviewed"/);
  for (const [args, why] of [[["outside"], /takes a \.json file/], [["outside", "a.json", "b", "c"], /takes a \.json file/], [["outside", "https://acme.example/a.json"], /is an address/], [["outside", "outside.json", "acme.no"], /no outside entry has exactly the id/]] as const) {
    const bad = run([...args]);
    assert.equal(bad.code, 1);
    assert.match(bad.err + bad.out, why);
  }
});

test("CLI: read and prepare refuse an outside action with its code, and the MCP server does over stdio", () => {
  const env = { SATO_OUTSIDE_ACTIONS: "outside.json" };
  for (const cmd of ["read", "prepare"]) for (const name of ["acme.pool.read", "acme_pool_join", "ACME.pool.join"]) {
    const r = run([cmd, name, "--input", "{}", "--json"], { env });
    assert.equal(r.code, 1);
    const { error } = JSON.parse(r.out || r.err);
    assert.equal(error.code, "outside_action_not_run", r.out + r.err);
    assert.match(error.message, /sato-kit --help/);
  }
  const say = (m: object) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`;
  const input = say({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } })
    + say({ method: "notifications/initialized" }) + say({ id: 2, method: "tools/call", params: { name: "acme_pool_read", arguments: {} } });
  assert.match(run(["mcp"], { env, input }).out, /outside_action_not_run/);
});

test("CLI: one refused descriptor stops read, prepare, execute, payment --ask-again and the MCP start; the commands that do not use the file still work", () => {
  const at = project([outside(), builder({ signer: "x" })]);
  const env = { SATO_OUTSIDE_ACTIONS: "outside.json" };
  // chain.read and a prepared intent have nothing to do with the refused entry.
  for (const args of [["read", "chain.read", "--input", "{}"], ["prepare", "swap.prepare", "--input", "{}"], ["execute", "--intent", "int_none"], ["payment", "--intent", "int_none", "--ask-again", "if-settled"], ["payment", "--intent", "int_none", "--ask-again", "always"], ["mcp"]]) {
    const r = run(args, { env, at });
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.err, /SATO_OUTSIDE_ACTIONS: descriptor 2: .*"signer".*\. Correct the file or unset the variable/, args.join(" "));
    assert.equal(r.out, "", "no protocol message: status is not served either");
  }
  // These two never use the file, so they get as far as looking for the intent.
  const none = `si_${"x".repeat(43)}`;
  for (const cmd of ["payment", "outcome"]) {
    const r = run([cmd, "--intent", none], { env, at });
    assert.deepEqual([r.code, r.err], [1, `sato-kit: unknown intent_id ${none}\n`], cmd);
  }
  const say = (...args: string[]) => { const r = run([...args, "--json"], { env, at }); assert.equal(r.code, 0, r.out + r.err); return JSON.parse(r.out).result; };
  assert.equal(say("stop").stopped, true);
  assert.ok(existsSync(join(at.cwd, ".sato/stop.json")));
  assert.deepEqual([say("resume").stopped, existsSync(join(at.cwd, ".sato/stop.json"))], [false, false]);
  assert.equal(say("outside", "outside.json").refused.length, 1);
});

test("SATO_OUTSIDE_ACTIONS: a refused descriptor or an unreadable file stops the start; nothing in the file changes the kit", async () => {
  const cwd = project([outside({ signer: "x" })]).cwd;
  const load = (file: string, at = cwd) => loadKitFromEnv({ cwd: at, env: { SATO_OUTSIDE_ACTIONS: file }, mode: "research" });
  await assert.rejects(load("outside.json"), (e: Error) => e.name === "KitConfigError" && /descriptor 1: .*not one of its fields: "signer"/.test(e.message));
  await assert.rejects(load("none.json"), /SATO_OUTSIDE_ACTIONS: .*could not be read/);
  await assert.rejects(load(""), /SATO_OUTSIDE_ACTIONS: .* has no name\. Correct the file or unset the variable$/); // set but empty is an error, as for SATO_MODULES
  const good = project().cwd;
  const [plain, told] = [await loadKitFromEnv({ cwd: good, env: {}, mode: "research" }), await load("outside.json", good)];
  assert.equal(plain.kit.outside, undefined);
  assert.equal(told.kit.outside!.list().length, 2);
  assert.deepEqual(told.actions.map((a) => a.descriptor.id), plain.actions.map((a) => a.descriptor.id));
  assert.deepEqual([told.policy, told.kit.modules], [plain.policy, plain.kit.modules]);
});
