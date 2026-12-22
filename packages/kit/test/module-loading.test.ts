// What a process really loads and opens when the owner chose a set of modules.
// Each case is a child process on the test build. Node's own coverage output
// lists every script it evaluated, and a preload records every path given to
// node:fs and every signer or key variable read. No network but a stub RPC on
// this machine, no real keys: the key and wallet files are decoys.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = new URL("../src/", import.meta.url).href;
const MAIN = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "sato-kit-loading-")));
const PRELOAD = join(TMP, "record.mjs");

// Wraps every function of node:fs and node:fs/promises, whoever imports it, and process.env.
writeFileSync(PRELOAD, `
import { createRequire, syncBuiltinESMExports } from "node:module";
const fs = createRequire(import.meta.url)("node:fs");
const write = fs.writeFileSync;
const log = process.env.W72_LOG;
const paths = new Set(), env = new Set();
const note = (p) => { if (typeof p === "string") paths.add(p); else if (p instanceof URL) paths.add(p.href); };
for (const o of [fs, fs.promises]) for (const k of Object.keys(o)) {
  const f = o[k];
  if (typeof f !== "function" || /^[A-Z_]/.test(k)) continue;
  const wrapped = function (...a) { note(a[0]); if (/^(rename|link|symlink|copyFile|cp)/.test(k)) note(a[1]); return f.apply(this, a); };
  o[k] = Object.assign(wrapped, f);
}
syncBuiltinESMExports();
process.env = new Proxy({ ...process.env }, { get: (t, k) => { env.add(String(k)); return t[k]; } });
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith("http://127.0.0.1:")) throw new TypeError("offline test");
  return real(input, init);
};
process.on("exit", () => write(log, JSON.stringify({ paths: [...paths], env: [...env] })));
`);

let rpc: Server;
let RPC_URL = "";
before(async () => {
  rpc = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const { id } = JSON.parse(body) as { id: number };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x1234" }));
    });
  });
  await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));
  RPC_URL = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
});
after(() => { rpc.closeAllConnections(); rpc.close(); rmSync(TMP, { recursive: true, force: true }); });

type Ran = { code: number | null; stdout: string; stderr: string; files: string[]; packages: string[]; paths: string[]; env: string[]; cwd: string; decoys: () => string };

/** A project folder with files research must not open. */
function project(): string {
  const cwd = mkdtempSync(join(TMP, "w-"));
  mkdirSync(join(cwd, ".sato", "intents"), { recursive: true });
  for (const f of [".sato/intent.key", ".sato/receipts.jsonl", "wallet.json"]) writeFileSync(join(cwd, f), "decoy");
  writeFileSync(join(cwd, "policy.json"), JSON.stringify({ schema: "sato.policy/v1", network: "fork" }));
  return cwd;
}

async function run(args: string[], env: Record<string, string>, input = "", cwd = project()): Promise<Ran> {
  const coverage = mkdtempSync(join(TMP, "v8-"));
  const log = join(coverage, "..", `${coverage.slice(-6)}.json`);
  const child = spawn(process.execPath, ["--import", pathToFileURL(PRELOAD).href, MAIN, ...args], {
    cwd, env: { PATH: process.env.PATH ?? "", HOME: cwd, NODE_V8_COVERAGE: coverage, W72_LOG: log, SATO_RPC_URL_BASE: RPC_URL, ...env },
  });
  let [stdout, stderr] = ["", ""];
  // A session ends when its last request is answered: closing stdin before that drops the answers in flight.
  const asked = [...input.matchAll(/"id":(\d+)/g)].length;
  child.stdout.on("data", (d) => { stdout += d; if (asked && stdout.split("\n").length > asked) child.stdin.end(); });
  child.stderr.on("data", (d) => { stderr += d; });
  if (asked) child.stdin.write(input);
  else child.stdin.end();
  const code = await new Promise<number | null>((r) => child.on("close", r));
  const files = new Set<string>();
  const packages = new Set<string>();
  for (const f of readdirSync(coverage)) {
    for (const s of (JSON.parse(readFileSync(join(coverage, f), "utf8")) as { result: { url: string }[] }).result) {
      if (s.url.startsWith(SRC)) files.add(s.url.slice(SRC.length));
      else if (s.url.includes("/node_modules/")) packages.add(s.url.slice(s.url.lastIndexOf("/node_modules/") + 14));
    }
  }
  const seen = JSON.parse(readFileSync(log, "utf8")) as { paths: string[]; env: string[] };
  const decoys = () => [".sato/intent.key", ".sato/receipts.jsonl", "wallet.json"].map((f) => readFileSync(join(cwd, f), "utf8")).join();
  return { code, stdout, stderr, files: [...files].sort(), packages: [...packages].sort(),
    // Node's loader opens package files through node:fs too; those are `packages`.
    paths: seen.paths.filter((p) => !p.includes("/node_modules/")), env: seen.env, cwd, decoys };
}

const say = (m: object) => JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n";
const call = (id: number, name: string, args: object = {}) => say({ id, method: "tools/call", params: { name, arguments: args } });
const ID = `si_${"a".repeat(43)}`;
const BLOCK = { chain: "base", kind: "block_number" };
const SESSION = say({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } })
  + say({ method: "notifications/initialized" }) + say({ id: 2, method: "tools/list" })
  + call(3, "chain_read", BLOCK) + call(4, "status") + call(5, "actions_search") + call(6, "actions_describe", { action: "chain_read" })
  + call(7, "swap_prepare") + call(8, "execute", { intent_id: ID }) + call(9, "actions_describe", { action: "swap.prepare" });
const answers = (r: Ran) => new Map(r.stdout.trim().split("\n").map((l) => JSON.parse(l) as { id: number; result: any }).map((m) => [m.id, m.result]));

/** Files that hold or reach a signer, a key, the Safe service, an intent store or a receipt file. */
const GRANTED = /^(kit\.js|signers\/|safe\/|intent\/|receipts\/|config\/grant|actions\/modules\/(trading|payments|identity)|actions\/(swap_prepare|solana_swap_prepare|token_approvals_revoke|bridge_prepare|x402_prepare|solana_transfer|erc8004_register|registry|index)\.js|index\.js)/;
/** The packages that turn a key into an account, or reach a wallet provider. */
const KEY_PACKAGES = /^viem\/_esm\/accounts\/(privateKeyTo|mnemonicTo|hdKeyTo|generate|toAccount)|^@open-wallet-standard\/|^@coinbase\//;
/** The settings that name a signer or hold a key. */
const KEY_SETTINGS = /SIGNER|KEY|SECRET|MNEMONIC/;

function assertResearchOnly(r: Ran, allow: RegExp | null = null) {
  assert.ok(r.files.length > 0, "the coverage output lists the files");
  assert.deepEqual(r.files.filter((f) => GRANTED.test(f) && !allow?.test(f)), []);
  assert.deepEqual(r.packages.filter((f) => KEY_PACKAGES.test(f)), []);
  assert.deepEqual(r.env.filter((k) => KEY_SETTINGS.test(k)), []);
  const own = r.paths.filter((p) => p.includes(r.cwd)).map((p) => p.slice(p.indexOf(r.cwd) + r.cwd.length + 1));
  // The last two are doctor's: the template pins it compares, no key in either.
  assert.deepEqual(own.filter((p) => !["policy.json", "sato-agent.json", "sato.create.json"].includes(p)), []);
  assert.deepEqual(r.paths.filter((p) => /\.sato|wallet|intent\.key|receipts\.jsonl/.test(p)), []);
  assert.equal(r.decoys(), "decoy,decoy,decoy");
}

const SECRETS = { SATO_SIGNER: "viem-local-fork", SATO_FORK_PRIVATE_KEY: "0xnot-a-key" };

test("research only, on the command line: every command loads no signer, key, Safe or intent code and opens only policy.json", async () => {
  const set = { SATO_MODULES: "research", ...SECRETS };
  const read = await run(["read", "chain.read", "--input", JSON.stringify(BLOCK), "--json"], set);
  assert.equal(read.code, 0, read.stdout + read.stderr);
  assertResearchOnly(read);
  assert.ok(read.paths.some((p) => p.endsWith("policy.json")), "the recorder sees what is opened");
  for (const args of [["prepare", "swap.prepare", "--input", "{}"], ["prepare", "x402_prepare", "--input", "{}"], ["execute", "--intent", ID]]) {
    const r = await run([...args, "--json"], set);
    assert.equal(r.code, 1, args.join(" "));
    assert.equal((JSON.parse(r.stdout) as any).error.code, "module_not_enabled", r.stdout);
    assertResearchOnly(r);
  }
  const doctor = await run(["doctor", "--json"], set);
  assert.equal(doctor.code, 0, doctor.stdout + doctor.stderr);
  assertResearchOnly(doctor);
});

test("research only, MCP server: a whole session loads no signer, key, Safe or intent code and opens only policy.json", async () => {
  for (const [args, env] of [[["mcp"], { SATO_MODULES: "research", ...SECRETS }], [["mcp", "--modules", "research", "--toolsets", "all"], SECRETS]] as [string[], Record<string, string>][]) {
    const r = await run(args, env, SESSION);
    assert.equal(r.code, 0, r.stderr);
    const a = answers(r);
    assert.equal(a.get(3).structuredContent.result, "4660", JSON.stringify(a.get(3)));
    for (const id of [7, 8, 9]) assert.equal(a.get(id).isError, true, String(id));
    assertResearchOnly(r);
  }
});

test("--mode research with no module list loads no signer, key or intent code either; its Safe lookup is there as before", async () => {
  const r = await run(["mcp", "--mode", "research", "--toolsets", "all"], SECRETS, SESSION);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(answers(r).get(2).tools.some((t: { name: string }) => t.name === "safe_info"));
  assertResearchOnly(r, /^safe\/(actions|service)\.js$/);
});

/** What payments must not load: nothing that builds a trade, a revoke, a bridge, an identity or a Safe proposal. */
const NOT_PAYMENTS = /^(actions\/modules\/(trading|identity)|actions\/(swap_prepare|solana_swap_prepare|token_approvals_revoke|bridge_prepare|erc8004_register|registry|index)\.js|safe\/actions|signers\/(viem|ows|cdp|solana|index)|index\.js)/;

test("payments only: no trading, identity or Safe action is loaded, and no signer when none is configured", async () => {
  const set = { SATO_MODULES: "payments" };
  const cli = await run(["prepare", "swap.prepare", "--input", "{}", "--json"], set, "", mkdtempSync(join(TMP, "w-")));
  assert.equal((JSON.parse(cli.stdout) as any).error.code, "module_not_enabled", cli.stdout);
  assert.deepEqual(cli.files.filter((f) => NOT_PAYMENTS.test(f)), []);

  const cwd = mkdtempSync(join(TMP, "w-"));
  const mcp = await run(["mcp"], set, SESSION, cwd);
  assert.equal(mcp.code, 0, mcp.stderr);
  const a = answers(mcp);
  const names = a.get(2).tools.map((t: { name: string }) => t.name);
  assert.ok(names.includes("x402_prepare") && names.includes("solana_transfer") && names.includes("execute"), names.join());
  assert.ok(!names.some((n: string) => /swap_prepare|bridge_prepare|revoke|safe|register/.test(n)), names.join());
  assert.deepEqual(mcp.files.filter((f) => NOT_PAYMENTS.test(f)), []);
  assert.ok(mcp.files.includes("actions/x402_prepare.js"));
  assert.ok(existsSync(join(cwd, ".sato", "intent.key")), "payments keeps intents, so it has a store");
});

test("the checks above can fail: with a signer configured, or trading on, the same recorders and patterns see it", async () => {
  // A key made here for this run: it holds nothing, and the file system never sees it.
  const key = `0x${randomBytes(32).toString("hex")}`;
  const signer = await run(["doctor", "--json"], { SATO_MODULES: "payments", SATO_SIGNER: "viem-local-fork", SATO_FORK_PRIVATE_KEY: key }, "", mkdtempSync(join(TMP, "w-")));
  assert.equal(signer.code, 0, signer.stdout + signer.stderr);
  assert.deepEqual(signer.env.filter((k) => KEY_SETTINGS.test(k)).sort(), ["SATO_FORK_PRIVATE_KEY", "SATO_SIGNER"]);
  assert.ok(signer.packages.some((f) => KEY_PACKAGES.test(f) && f.includes("privateKeyTo")), signer.packages.filter((f) => f.includes("accounts")).join());
  assert.ok(signer.files.some((f) => f.startsWith("signers/") && GRANTED.test(f)), signer.files.join());

  const trading = await run(["doctor", "--json"], { SATO_MODULES: "trading" }, "", mkdtempSync(join(TMP, "w-")));
  assert.equal(trading.code, 0, trading.stdout + trading.stderr);
  for (const f of ["actions/solana_swap_prepare.js", "actions/token_approvals_revoke.js"]) {
    assert.ok(trading.files.includes(f) && GRANTED.test(f) && NOT_PAYMENTS.test(f), f);
  }
});
