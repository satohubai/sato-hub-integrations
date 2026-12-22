// A failed read must not hand the caller the RPC URL, which often carries an API
// key. A real viem http client against local ports only, with made-up keys, read
// through the three doors: the MCP server, the CLI and the host adapters.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ActionProvider } from "@coinbase/agentkit";
import type { Action, WalletProvider } from "@coinbase/agentkit";
import { createPublicClient, http } from "viem";
import type { PublicClient } from "viem";
import { z as z3 } from "zod/v3";
import { classifyRpcError, errorMessage } from "../src/actions/_util.js";
import { kitSurface } from "../src/adapters/_dispatch.js";
import { fromAgentKitProvider } from "../src/adapters/agentkit.js";
import { fromGoatPlugin } from "../src/adapters/goat.js";
import { runCli } from "../src/cli/run.js";
import { loadKitFromEnv } from "../src/config/index.js";
import { withFileLock } from "../src/intent/lock.js";
import { createKitMcpServer } from "../src/mcp/index.js";
import { doorMessage, withReadable } from "../src/send-errors.js";
import { solanaJsonRpc } from "../src/solana/index.js";
import type { AnyAction, Kit } from "../src/types.js";
import { PAY, payKit, plain, prep, requestFiles } from "./request-fixtures.js";
import { STORE_KINDS, TX_HASH, inTemp, thrown } from "./spend-fixtures.js";

const MAIN = resolve(dirname(fileURLToPath(import.meta.url)), "../src/cli/main.js");
// Made up. Not hex and not long, so only taking the address out can hide them.
const PATH_KEY = "madeUpPathKey_ZzYyXxWw99";
const QUERY_KEY = "madeUpQueryKey_QqPpOoNn77";
const SECRETS = [PATH_KEY, QUERY_KEY, "/v2/"];

const ME = "0x0000000000000000000000000000000000000001";
const TOKEN = "0x4200000000000000000000000000000000000006";

const READS: Array<[string, Record<string, unknown>]> = [
  ["chain_read", { chain: "base", kind: "native_balance", address: ME }],
  ["erc8004_lookup", { chain: "base", agent_id: "1" }],
  ["erc8004_lookup", { chain: "base", owner: ME }],
  ["token_approvals_list", { chain: "base", owner: ME, token: TOKEN, spenders: [ME] }],
];

const servers: Server[] = [];
let closedPort = 0;
const byStatus = new Map<number, number>();
let silentPort = 0;
let echoPort = 0;
const echoPorts: number[] = [];

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

before(async () => {
  const gone = createServer();
  await new Promise<void>((done) => gone.listen(0, "127.0.0.1", done));
  closedPort = (gone.address() as AddressInfo).port;
  await new Promise<void>((done) => gone.close(() => done()));
  for (const status of [401, 429, 500]) {
    // The provider's own words can name the key too.
    byStatus.set(status, await listen(createServer((req, res) => { res.statusCode = status; res.end(`no access for ${req.url}`); })));
  }
  silentPort = await listen(createServer(() => { /* never answers */ }));
  // HTTP 200 with a JSON-RPC error that repeats the address and its key. viem words
  // some codes itself, and quotes the RPC's own message for others.
  for (const code of [-32000, -32603, 3, -31999]) {
    const port: number = await listen(createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code, message: `${code === 3 ? "execution reverted: " : ""}bad key${req.url!.split(/[/=]/).pop()} at http://127.0.0.1:${port}${req.url}` } }));
    }));
    echoPorts.push(port);
  }
  echoPort = echoPorts[0]!;
});

after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((done) => s.close(() => done()));
  }
});

const urls = (port: number) => [`http://127.0.0.1:${port}/v2/${PATH_KEY}`, `http://127.0.0.1:${port}/v2/rpc?apikey=${QUERY_KEY}`];
const fast = (url: string) => createPublicClient({ transport: http(url, { retryCount: 0, timeout: 300 }) }) as PublicClient;
const tmp = () => mkdtempSync(join(tmpdir(), "sato-kit-privacy-"));
const noFetch = (async () => { throw new TypeError("fetch failed"); }) as never;

function assertPrivate(what: string, value: unknown): void {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const s of SECRETS) assert.ok(!text.includes(s), `${what} holds ${s}: ${text}`);
  assert.doesNotMatch(text, /127\.0\.0\.1/, `${what} holds the RPC address: ${text}`);
}

async function load(url: string, actions?: readonly AnyAction[]) {
  return loadKitFromEnv({ cwd: tmp(), env: {}, rpc: url, makeClient: fast, fetch: noFetch, actions });
}

async function overMcp(url: string, name: string, args: Record<string, unknown>) {
  const loaded = await load(url);
  const server = createKitMcpServer(loaded.kit, { toolsets: "all", actions: loaded.actions, policy: loaded.policy, fetch: noFetch });
  const client = new Client({ name: "privacy-test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

async function overAdapters(url: string, name: string, args: Record<string, unknown>, actions?: readonly AnyAction[]) {
  const loaded = await load(url, actions);
  return kitSurface(loaded.kit, { toolsets: "all", actions: loaded.actions, fetch: noFetch }).call(name, args);
}

async function overCli(url: string, argv: string[], cwd = tmp()) {
  let out = "";
  let err = "";
  const code = await runCli(argv, { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, env: { SATO_RPC_URL_BASE: url }, cwd, isTTY: false, fetch: noFetch });
  return { code, out, err };
}

/** viem takes codes 3 and -32603 for a contract's revert, which erc8004_lookup answers as "not registered". */
const readsAsRevert = (name: string, port: number) => name === "erc8004_lookup" && (port === echoPorts[1] || port === echoPorts[2]);
const cliRead =(name: string, args: unknown, json: boolean) => ["read", name, "--input", JSON.stringify(args), ...(json ? ["--json"] : [])];

test("MCP: a failed read names no RPC address or key, whatever the RPC did", async () => {
  const ports = [closedPort, ...byStatus.values(), silentPort, ...echoPorts];
  for (const port of ports) {
    for (const url of urls(port)) {
      for (const [name, args] of READS) {
        const res = await overMcp(url, name, args);
        assertPrivate(`MCP ${name}`, res);
        if (readsAsRevert(name, port)) continue;
        assert.equal(res.isError, true, `${name} at port ${port}`);
        const meta = (res._meta as Record<string, { error: string }>)["ai.satohub/error"]!;
        assert.ok(meta.error.length > 5, "it still says something");
      }
    }
  }
});

test("adapters: a failed read names no RPC address or key, whatever the RPC did", async () => {
  const ports = [closedPort, ...byStatus.values(), silentPort, ...echoPorts];
  for (const port of ports) {
    for (const url of urls(port)) {
      for (const [name, args] of READS) {
        const env = await overAdapters(url, name, args);
        assertPrivate(`adapters ${name}`, env);
        if (!readsAsRevert(name, port)) assert.equal(env.ok, false, `${name} at port ${port}`);
      }
    }
  }
});

test("CLI: a failed read names no RPC address or key in text, in JSON or on stderr", async () => {
  // Each call waits for viem's own retries, so all of them run at once. No silent
  // port here: the CLI has no way to shorten viem's 10 s time limit.
  const runs: Array<Promise<void>> = [];
  for (const port of [closedPort, ...byStatus.values(), ...echoPorts]) {
    for (const url of urls(port)) {
      for (const [name, args] of READS) {
        for (const json of [false, true]) {
          runs.push(overCli(url, cliRead(name, args, json)).then((r) => {
            assertPrivate(`CLI ${name}`, r);
            if (readsAsRevert(name, port)) return;
            assert.equal(r.code, 1);
            assert.ok((json ? r.out : r.err).length > 20);
          }));
        }
      }
    }
  }
  await Promise.all(runs);
});

test("the HTTP status an RPC answered with is still told", async () => {
  for (const [status, port] of byStatus) {
    const env = await overAdapters(urls(port)[0]!, "chain_read", READS[0]![1]);
    assert.ok(!env.ok);
    assert.match(env.error.message, new RegExp(`HTTP request failed.*HTTP ${status}`), env.error.message);
  }
});

test("a simulation that fails is a result, and names no RPC address or key either", async () => {
  const args = { chain: "base", to: TOKEN, data: "0x", from: ME };
  for (const port of [closedPort, ...byStatus.values(), silentPort, ...echoPorts]) {
    for (const url of urls(port)) {
      assertPrivate("tx_simulate", await overAdapters(url, "tx_simulate", args));
    }
  }
  // A client that is not viem's, whose error is only a message.
  const odd = { getBlockNumber: async () => { throw new Error(`refused at ${urls(echoPort)[0]}`); }, call: async () => { throw new Error(`refused at ${urls(echoPort)[0]}`); }, estimateGas: async () => { throw new Error(`refused at ${urls(echoPort)[0]}`); } };
  const loaded = await loadKitFromEnv({ cwd: tmp(), env: {}, rpc: urls(echoPort)[0]!, makeClient: () => odd as unknown as PublicClient, fetch: noFetch });
  const env = await kitSurface(loaded.kit, { toolsets: "all", actions: loaded.actions }).call("tx_simulate", args);
  assert.ok(env.ok, JSON.stringify(env));
  assertPrivate("tx_simulate with another client", env);
  // A revert whose reason is the node's own words.
  const reverted = Object.assign(new Error("reverted"), { name: "ExecutionRevertedError", reason: `not at ${urls(echoPort)[0]}` });
  assert.deepEqual(classifyRpcError(reverted), { kind: "revert", reason: "not at [url removed]" });
  // The text a venue's failed request is reported with.
  assert.equal(errorMessage(new Error(`refused at ${urls(echoPort)[0]}`)), "refused at [url removed]");
});

test("an error is sorted by its original words, and reported without them", async () => {
  const refused = Object.assign(new Error("Details: the block must be a number"), { shortMessage: "RPC Request failed." });
  const odd = { getBlockNumber: async () => { throw refused; } };
  const loaded = await loadKitFromEnv({ cwd: tmp(), env: {}, rpc: urls(echoPort)[0]!, makeClient: () => odd as unknown as PublicClient, fetch: noFetch });
  const env = await kitSurface(loaded.kit, { toolsets: "all", actions: loaded.actions }).call("chain_read", READS[0]![1]);
  assert.ok(!env.ok);
  assert.deepEqual([env.error.code, env.error.message], ["invalid_input", "RPC Request failed."]);
});

test("status, describe, a working read, doctor and the server's instructions do not name the RPC", async () => {
  const good = await listen(createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x10" }));
  }));
  for (const url of urls(good)) {
    const read = await overAdapters(url, ...READS[0]!);
    assert.ok(read.ok, JSON.stringify(read));
    assertPrivate("chain_read", read);
    assertPrivate("status", await overMcp(url, "status", {}));
    assertPrivate("actions_describe", await overMcp(url, "actions_describe", { action: "chain.read" }));
    for (const json of [[], ["--json"]]) {
      const doctor = await overCli(url, ["doctor", ...json]);
      assert.equal(doctor.code, 0);
      assertPrivate("doctor", doctor);
    }
    const loaded = await load(url);
    const server = createKitMcpServer(loaded.kit, { toolsets: "all", actions: loaded.actions, policy: loaded.policy });
    const client = new Client({ name: "privacy-test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    assertPrivate("instructions and tool list", { i: client.getInstructions(), t: await client.listTools() });
    await client.close();
  }
});

test("the MCP server's start and stop print no RPC address, and its stderr stays empty", () => {
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  const r = spawnSync(process.execPath, [MAIN, "mcp"], { cwd: tmp(), env: { SATO_RPC_URL_BASE: urls(closedPort)[0]! }, input: `${init}\n`, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /serverInfo/);
  assert.equal(r.stderr, "");
  assertPrivate("mcp start", r.stdout);
});

test("a usage error does not repeat an RPC address typed in the wrong place", async () => {
  const url = urls(closedPort)[0]!;
  for (const argv of [["doctor", url], [url], ["execute", url], ["read", "chain_read", url, "--input", "{}"], ["read", "chain_read", "--input", url]]) {
    for (const json of [[], ["--json"]]) {
      const r = await overCli(url, [...argv, ...json]);
      assert.equal(r.code, 1);
      assertPrivate(argv.join(" "), r);
    }
  }
});

// ── providers that read through the kit's client ──────────────────────────────

const CATCHES = "returns the error as text";
/** A provider that throws its own error, with the node's words in it and no `cause`. */
async function reworded(read: () => Promise<unknown>): Promise<string> {
  try {
    return String(await read());
  } catch (e) {
    throw new Error(`the node said: ${(e as { details?: string }).details}`);
  }
}
class ProbeProvider extends ActionProvider<WalletProvider> {
  constructor() { super("probe", []); }
  supportsNetwork = () => true;
  override getActions(wallet: WalletProvider): Action[] {
    const w = wallet as unknown as { getBalance(): Promise<bigint>; getPublicClient(): PublicClient };
    const schema = z3.object({});
    return [
      { name: "ProbeProvider_get_thrown", description: "Reads.", schema, invoke: async () => String(await w.getBalance()) },
      { name: "ProbeProvider_get_caught", description: CATCHES, schema, invoke: async () => { try { return String(await w.getPublicClient().getBlockNumber()); } catch (e) { return `Error: ${String(e)}`; } } },
      { name: "ProbeProvider_send_caught", description: CATCHES, schema, invoke: async () => { try { return String(await w.getBalance()); } catch (e) { return `Error: ${String(e)}`; } } },
      { name: "ProbeProvider_get_reworded", description: "Reads.", schema, invoke: () => reworded(() => w.getBalance()) },
      { name: "ProbeProvider_send_reworded", description: "Sends.", schema, invoke: () => reworded(() => w.getBalance()) },
      { name: "ProbeProvider_get_link", description: "Reads.", schema, invoke: async () => "see https://docs.example/a-page-of-the-provider" },
    ] as unknown as Action[];
  }
}
const probePlugin = {
  name: "probe",
  supportsChain: () => true,
  getTools: (wallet: { balanceOf(a: string): Promise<unknown> }) => [
    { name: "get_thrown", description: "Reads.", parameters: z3.object({}), execute: async () => wallet.balanceOf(ME) },
    { name: "get_caught", description: CATCHES, parameters: z3.object({}), execute: async () => { try { return await wallet.balanceOf(ME); } catch (e) { return { error: String(e) }; } } },
    { name: "send_caught", description: CATCHES, parameters: z3.object({}), execute: async () => { try { return await wallet.balanceOf(ME); } catch (e) { return { error: String(e) }; } } },
    { name: "get_reworded", description: "Reads.", parameters: z3.object({}), execute: () => reworded(() => wallet.balanceOf(ME)) },
    { name: "send_reworded", description: "Sends.", parameters: z3.object({}), execute: () => reworded(() => wallet.balanceOf(ME)) },
    { name: "get_link",description: "Reads.", parameters: z3.object({}), execute: async () => "see https://docs.example/a-page-of-the-provider" },
  ],
};

test("a consumed AgentKit or GOAT tool does not pass the RPC address on, thrown or as its own text", async () => {
  const kits = [
    fromAgentKitProvider(new ProbeProvider() as never, { chain: "base", from: ME }),
    await fromGoatPlugin(probePlugin as never, { chain: "base", from: ME }),
  ];
  for (const made of kits) {
    assert.equal(made.actions.length, 6, JSON.stringify(made.not_consumable));
    for (const port of [closedPort, byStatus.get(401)!, ...echoPorts]) {
      for (const url of urls(port)) {
        for (const a of made.actions) {
          const env = await overAdapters(url, a.descriptor.name, {}, made.actions);
          assertPrivate(a.descriptor.id, env);
          // Other addresses in a provider's own output are its answer, and stay.
          if (a.descriptor.id.endsWith("link")) assert.match(JSON.stringify(env), /https:\/\/docs\.example\/a-page-of-the-provider/);
        }
      }
    }
  }
});

test("solanaJsonRpc's own errors name neither the endpoint nor its key", async () => {
  for (const port of [closedPort, ...byStatus.values(), ...echoPorts]) {
    for (const url of urls(port)) {
      await assert.rejects(solanaJsonRpc(url).request("getBalance", []), (e: Error) => { assertPrivate("solana", e.message); return true; });
    }
  }
  // An answer that is not JSON: the parser would quote its first words.
  const page = (async () => new Response(`${PATH_KEY} is not allowed`, { status: 200 })) as never;
  await assert.rejects(solanaJsonRpc(urls(closedPort)[0]!, { fetch: page }).request("getBalance", []), (e: Error) => { assertPrivate("solana", e.message); return /not JSON/.test(e.message); });
  // fetch quotes an address it cannot read, here one with no scheme.
  const bare = `rpc.example/v2/${PATH_KEY}`;
  await assert.rejects(solanaJsonRpc(bare).request("getBalance", []), (e: Error) => { assertPrivate("solana", e.message); return true; });
});

// ── what the kit's own errors must keep ───────────────────────────────────────

test("a policy file's path stays readable, also where it looks like a secret", async () => {
  const dir = join(tmp(), "a".repeat(60), "b".repeat(60), "0123456789abcdef0123456789abcdef");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "policy.json");
  writeFileSync(path, "{ not json");
  for (const argv of [["read", "chain_read", "--input", "{}"], ["doctor"]]) {
    for (const json of [[], ["--json"]]) {
      const r = await overCli(urls(closedPort)[0]!, [...argv, ...json], dir);
      assert.ok((r.out + r.err).includes(path), r.out + r.err);
    }
  }
  const missing = await overCli(urls(closedPort)[0]!, ["read", "chain_read", "--input", "{}", "--policy", "nope.json"], dir);
  assert.ok(missing.err.includes(join(dir, "nope.json")), missing.err);
});

test("a private key pasted into SATO_SIGNER is not repeated", async () => {
  const key = `0x${"ab12".repeat(16)}`;
  for (const argv of [["read", "chain_read", "--input", "{}"], ["doctor"], ["doctor", "--json"]]) {
    let said = "";
    const write = (s: string) => { said += s; };
    await runCli(argv, { stdout: write, stderr: write, env: { SATO_SIGNER: key }, cwd: tmp(), isTTY: false, fetch: noFetch });
    assert.match(said, /SATO_SIGNER=/, argv.join(" "));
    assert.ok(!said.includes(key.slice(2)), said);
  }
});

test("an x402 error still names the address the caller asked about", async () => {
  const url = "https://shop.example/paid/item?id=7";
  const fetch = (async () => new Response("hello", { status: 200 })) as never;
  const loaded = await loadKitFromEnv({ cwd: tmp(), env: {}, rpc: urls(closedPort)[0]!, makeClient: fast, fetch });
  const env = await kitSurface(loaded.kit, { toolsets: "all", actions: loaded.actions }).call("x402_prepare", { url, max_amount_base_units: "1000" });
  assert.ok(!env.ok);
  assert.match(env.error.message, /https:\/\/shop\.example\/paid\/item\?id=7 answered HTTP 200, not 402/);
});

/** execute's error as an agent sees it. */
async function executeSays(kit: Kit, intent_id: string): Promise<string> {
  const env = await kitSurface(kit, { toolsets: "all" }).call("execute", { intent_id });
  assert.ok(!env.ok);
  return env.error.message;
}

test("the hash of an earlier send stays readable, so a person can look it up", () => inTemp(async (dir) => {
  const stores = STORE_KINDS["file store"]!(dir);
  const { intent_id } = await plain(payKit(stores), PAY);
  await payKit(stores).execute({ intent_id });
  const says = await executeSays(payKit(stores, { secret: new Uint8Array(32).fill(9) }), intent_id);
  assert.ok(says.includes(TX_HASH), says);

  // The same for a request whose intent file is gone.
  const other = join(dir, "other");
  mkdirSync(other);
  const kit = payKit(STORE_KINDS["file store"]!(other));
  const b = await prep(kit, PAY);
  await kit.execute({ intent_id: b.intent_id });
  await rm(join(other, "intents", `${b.intent_id}.consumed.json`));
  const lost = doorMessage(await thrown(prep(kit, PAY)));
  assert.ok(lost.includes(TX_HASH), lost);
}));

test("a request_id stays readable, also where it looks like a secret", () => inTemp(async (dir) => {
  const id = "0123456789abcdef0123456789abcdef";
  const kit = payKit(STORE_KINDS["file store"]!(dir));
  const { intent_id } = await prep(kit, PAY, { request_id: id });
  const conflict = doorMessage(await thrown(prep(kit, { ...PAY, amount: "61" }, { request_id: id })));
  assert.ok(conflict.includes(id), conflict);
  const [file] = await requestFiles(dir);
  writeFileSync(file!, "{}");
  const damaged = doorMessage(await thrown(prep(kit, PAY, { request_id: id })));
  assert.ok(damaged.includes(id), damaged);
  assert.ok((await executeSays(kit, intent_id)).includes(id), "at execute, damaged");
  await rm(file!);
  const gone = await executeSays(kit, intent_id);
  assert.ok(gone.includes(id), gone);
}));

test("the lock file a person has to remove stays readable at the doors", () => inTemp(async (dir) => {
  const deep = join(dir, "0123456789abcdef0123456789abcdef", "project".repeat(16));
  mkdirSync(deep, { recursive: true });
  const lock = join(deep, "spend-lock");
  const s = STORE_KINDS["memory store"]!(dir);
  const kit = payKit({ ...s, intents: { ...s.intents, withLock: (fn) => withFileLock(lock, fn, { waitMs: 20 }) } });
  const { intent_id } = await plain(kit, PAY);
  writeFileSync(lock, `${process.pid} ${hostname()} live-token`);
  const says = await executeSays(kit, intent_id);
  assert.ok(says.includes(lock), says);
}));

test("what is kept readable does not open a hole in the redaction", () => {
  const secret = "0123456789abcdef".repeat(4);
  const part = secret.slice(20, 40);
  const e = withReadable(new Error(`key ${secret} at https://rpc.example/${part} and ${part}`), part);
  assert.equal(doorMessage(e), `key [hex removed] at [url removed] and ${part}`);
  // A socket's path is not a file of the kit's, and an RPC error carries no mark.
  const socket = Object.assign(new Error(`connect ${secret}`), { errno: -2, syscall: "connect", path: secret });
  assert.equal(doorMessage(socket), "connect [hex removed]");
});
