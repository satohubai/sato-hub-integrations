// The bridge to an installed sato-agent, against a fake kit: a script that
// records what it was run with and answers from fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ACTION_TOOLS, KIT_COMMANDS, KIT_INSTALL_COMMAND, READ_TOOLS, createKitBridge } from "../src/bridge/index.js";
import type { BridgeTool, KitBridgeOptions } from "../src/bridge/index.js";

const PKG = fileURLToPath(new URL("../../", import.meta.url));
const FAKE = join(PKG, "test", "fixtures", "bridge", "fake-sato-agent.mjs");
const HELP = JSON.parse(readFileSync(join(PKG, "test", "fixtures", "bridge", "help.json"), "utf8")) as {
  text: string;
  commands: Array<{ command: string; kind: string }>;
};

type Seen = { args: string[]; home: string | null };

function fake(mode: string, extra: Record<string, string> = {}, opts: KitBridgeOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-test-"));
  const log = join(dir, "argv.jsonl");
  const bridge = createKitBridge({ cli: [process.execPath, FAKE], env: { FAKE_KIT_LOG: log, FAKE_KIT_MODE: mode, ...extra }, ...opts });
  const all = (): Seen[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Seen) : []);
  /** The runs that were not `help` or `doctor`. */
  const runs = () => all().filter((r) => !["help", "doctor"].includes(r.args[0]!));
  const tool = (name: string): BridgeTool => bridge.tools({ actions: true }).find((t) => t.name === `sato_agent_${name}`)!;
  return { bridge, tool, all, runs, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const SEND = { chain: "base", to: "0x000000000000000000000000000000000000dEaD", amount: "1" };

for (const [mode, exit, status] of [
  ["ok_send", 0, "ok"], ["error", 1, "error"], ["usage_error", 2, "usage"],
  ["refused_no_limits", 3, "refused"], ["unconfirmed", 4, "unconfirmed"], ["needs_approval", 5, "needs_owner"],
] as const) {
  test(`exit ${exit} is "${status}", and the kit's answer is passed on unchanged`, async () => {
    const f = fake(mode);
    const r = await f.tool("send").execute({ ...SEND, job_id: "job-1" });
    assert.equal(r.status, status);
    assert.equal(r.exit_code, exit);
    assert.equal(r.ok, status === "ok");
    assert.equal(r.ran, true);
    const wrote = (JSON.parse(readFileSync(join(PKG, "test", "fixtures", "bridge", "envelopes.json"), "utf8")) as Record<string, Record<string, unknown>>)[mode]!;
    assert.deepEqual(r.envelope, wrote.job_id ? { ...wrote, job_id: "job-1" } : wrote);
    // One run of the command, never a second.
    assert.equal(f.runs().length, 1);
    f.done();
  });
}

test("outcomes: sent or maybe sent never allows a plain repeat", async () => {
  const run = async (mode: string, input: Record<string, unknown> = SEND) => {
    const f = fake(mode);
    const r = await f.tool("send").execute(input);
    f.done();
    return r;
  };
  const ok = await run("ok_send");
  assert.deepEqual([ok.outcome?.signed.state, ok.outcome?.sent.state, ok.outcome?.confirmed.state, ok.outcome?.may_repeat], ["yes", "yes", "unknown", false]);
  const unsure = await run("unconfirmed");
  assert.deepEqual([unsure.outcome?.signed.state, unsure.outcome?.sent.state, unsure.outcome?.may_repeat, unsure.outcome?.error], ["unknown", "unknown", false, "uncertain_send"]);
  const refused = await run("refused_no_limits");
  assert.deepEqual([refused.outcome?.sent.state, refused.outcome?.may_repeat, refused.outcome?.error], ["no", false, "policy_refused"]);
  const usage = await run("usage_error");
  assert.deepEqual([usage.outcome?.signed.state, usage.outcome?.error], ["no", "invalid_input"]);
  const dry = await run("dry_run_send", { ...SEND, dry_run: true });
  assert.deepEqual([dry.outcome?.signed.state, dry.outcome?.sent.state, dry.outcome?.may_repeat], ["no", "no", true]);
});

test("needs owner: the request and the owner's command are returned, and nothing is retried", async () => {
  const f = fake("needs_approval");
  const r = await f.tool("send").execute({ ...SEND, job_id: "job-9" });
  assert.equal(r.status, "needs_owner");
  assert.equal((r.approval?.request as { code: unknown }).code, null);
  assert.deepEqual(r.approval?.owner_args, ["send", `--chain=base`, `--to=${SEND.to}`, "--amount=1", "--job-id=job-9"]);
  assert.equal(r.outcome?.error, "approval_required");
  assert.equal(f.runs().length, 1);
  f.done();
});

test("a stopped run is unconfirmed and is not run again", async () => {
  const f = fake("timeout", {}, { timeoutMs: 1_500 });
  const r = await f.tool("send").execute(SEND);
  assert.equal(r.status, "unconfirmed");
  assert.equal(r.code, "timeout");
  assert.equal(r.envelope, null);
  assert.equal(r.outcome?.may_repeat, false);
  assert.match(r.message!, /not known/);
  assert.equal(f.runs().length, 1);
  // The same request without a job id is not turned into a second one.
  const again = await f.tool("send").execute(SEND);
  assert.equal(again.ran, false);
  assert.equal(again.code, "repeat_of_unconfirmed");
  assert.deepEqual([again.outcome?.sent.state, again.outcome?.may_repeat, again.outcome?.error], ["unknown", false, "uncertain_send"]);
  assert.equal(again.job?.id, r.job?.id);
  assert.equal(f.runs().length, 1);
  // With its job id it goes to the kit, which decides.
  await f.tool("send").execute({ ...SEND, job_id: r.job!.id! });
  assert.equal(f.runs().length, 2);
  assert.ok(f.runs()[1]!.args.includes(`--job-id=${r.job!.id}`));
  f.done();
});

for (const [label, mode, extra] of [
  ["output that is not JSON", "garbage", {}],
  ["no output with exit 0", "silent", {}],
  ["no output with exit 1", "silent", { FAKE_KIT_EXIT: "1" }],
  ["a document that says unknown with exit 0", "ok_but_unknown", {}],
  ["an exit code the bridge does not know", "silent", { FAKE_KIT_EXIT: "139" }],
] as const) {
  test(`${label} is unconfirmed`, async () => {
    const f = fake(mode, extra);
    const r = await f.tool("send").execute(SEND);
    assert.equal(r.status, "unconfirmed");
    assert.equal(r.ok, false);
    assert.equal(f.runs().length, 1);
    assert.doesNotMatch(JSON.stringify(r), /Segmentation/);
    f.done();
  });
}

test("shell metacharacters reach the kit as they were written", async () => {
  const f = fake("ok_read");
  const nasty = [`$(touch /tmp/never)`, "; rm -rf x", "`id`", "a b|c>d&e", "--approve=123456", 'quote "\' \\ *'];
  for (const value of nasty) await f.tool("search").execute({ query: value, category: value });
  const runs = f.runs();
  assert.equal(runs.length, nasty.length);
  runs.forEach((run, i) => {
    // Option values travel as --name=value, the free word after `--`: neither can become an option.
    assert.deepEqual(run.args, ["search", "--json", `--category=${nasty[i]}`, "--", nasty[i]]);
  });
  const zero = await f.tool("search").execute({ query: "a\0b" });
  assert.equal(zero.status, "usage");
  assert.equal(f.runs().length, nasty.length);
  f.done();
});

test("input that does not fit the schema runs nothing", async () => {
  const f = fake("ok_send");
  for (const input of [{ ...SEND, amount: "1e3" }, { ...SEND, approve: "123456" }, { chain: "base" }, { ...SEND, job_id: "ledger:1" }, "send"]) {
    const r = await f.tool("send").execute(input);
    assert.equal(r.status, "usage");
    assert.equal(r.ran, false);
    assert.equal(r.outcome?.signed.state, "no");
  }
  assert.equal((await f.tool("checkout").execute({ to: "x" })).status, "usage");
  assert.equal(f.all().length, 0);
  f.done();
});

test("read tools only, unless actions are asked for", () => {
  const bridge = createKitBridge();
  const read = bridge.tools();
  assert.deepEqual(read.map((t) => t.name), READ_TOOLS.map((t) => t.name));
  assert.ok(read.every((t) => t.group === "read"));
  assert.ok(!read.some((t) => /_(send|swap|bridge|pay|buy|checkout|giftcard_buy|perps_open|perps_close)$/.test(t.name)));
  assert.deepEqual(bridge.tools({ actions: false }).map((t) => t.name), read.map((t) => t.name));
  const all = bridge.tools({ actions: true });
  assert.equal(all.length, READ_TOOLS.length + ACTION_TOOLS.length);
  for (const t of all) {
    assert.match(t.name, /^sato_agent_[a-z_]{1,50}$/);
    const props = (t.jsonSchema.properties ?? {}) as Record<string, unknown>;
    assert.equal("job_id" in props, t.group === "action", t.name);
    assert.ok(!("approve" in props) && !("skip_check" in props), t.name);
  }
});

test("job ids: passed through when given, made and returned when not", async () => {
  const f = fake("ok_send");
  const given = await f.tool("send").execute({ ...SEND, job_id: "my-job.1" });
  assert.equal(given.job?.id, "my-job.1");
  assert.equal(given.job?.supported, true);
  assert.deepEqual(f.runs()[0]!.args, ["send", "--json", "--chain=base", `--to=${SEND.to}`, "--amount=1", "--job-id=my-job.1"]);
  const made = await f.tool("send").execute(SEND);
  assert.match(made.job!.id!, /^job_[0-9a-f]{16}$/);
  assert.ok(f.runs()[1]!.args.includes(`--job-id=${made.job!.id}`));
  // A dry run starts no job.
  await f.tool("send").execute({ ...SEND, dry_run: true, job_id: "my-job.2" });
  assert.ok(!f.runs()[2]!.args.some((a) => a.startsWith("--job-id")));
  f.done();
});

test("a replay returns the stored job", async () => {
  const f = fake("existing_settled");
  const r = await f.tool("send").execute({ ...SEND, job_id: "job-replay-1" });
  assert.equal(r.status, "ok");
  assert.equal(r.job?.existing, true);
  assert.equal((r.job?.record as { state: string }).state, "settled");
  assert.equal(r.outcome?.sent.state, "yes");
  assert.equal(r.outcome?.may_repeat, false);
  f.done();
});

test("a kit without job ids: none is passed, and it is said", async () => {
  const f = fake("unconfirmed", { FAKE_KIT_NO_JOBS: "1" });
  const r = await f.tool("send").execute({ ...SEND, job_id: "x1" });
  assert.equal(r.job?.supported, false);
  assert.ok(!f.runs()[0]!.args.some((a) => a.startsWith("--job-id")));
  for (const input of [{ ...SEND, job_id: "x1" }, SEND, { ...SEND, job_id: "x2" }]) {
    const again = await f.tool("send").execute(input);
    assert.equal(again.ran, false, JSON.stringify(input));
    assert.equal(again.status, "refused");
  }
  assert.equal(f.runs().length, 1);
  f.done();
});

test("a command the installed kit does not list is not run", async () => {
  const f = fake("ok_read", { FAKE_KIT_MODULES: "1" });
  const r = await f.tool("perps_open").execute({ market: "BTC", side: "buy", size: "0.001", leverage: 2 });
  assert.equal(r.ran, false);
  assert.equal(r.code, "not_in_kit");
  assert.equal(f.runs().length, 0);
  const check = await f.bridge.check();
  assert.deepEqual(check.features.modules, ["payments"]);
  assert.ok(check.missing_commands.includes("perps open"));
  f.done();
});

test("every action tool builds the command the kit writes down", async () => {
  const f = fake("ok_send");
  const inputs: Record<string, Record<string, unknown>> = {
    send: SEND,
    swap: { chain: "base", from: "ETH", to: "USDC", amount: "all", slippage_bps: 50 },
    bridge: { chain: "base", to_chain: "solana", asset: "USDC", amount: "5" },
    pay: { url: "https://example.invalid/x", method: "POST", data: "{}", headers: ["a: 1", "b: 2"] },
    buy: { request: "B000000000" },
    checkout: { to: "addr", amount_usdc: "2.50", chain: "solana" },
    giftcard_buy: { product_id: "p-1", value: 10 },
    perps_open: { market: "BTC", side: "buy", size: "0.001", leverage: 2 },
    perps_close: { market: "BTC" },
  };
  for (const spec of ACTION_TOOLS) {
    const name = spec.name.slice("sato_agent_".length);
    const r = await f.tool(name).execute({ ...inputs[name], job_id: "j1" });
    assert.equal(r.ran, true, name);
  }
  const argv = f.runs().map((r) => r.args);
  assert.deepEqual(argv[3], ["pay", "--json", "--method=POST", "--data={}", "--header=a: 1", "--header=b: 2", "--job-id=j1", "--", "https://example.invalid/x"]);
  assert.deepEqual(argv[5], ["checkout", "--json", "--to=addr", "--amount=2.50", "--chain=solana", "--job-id=j1"]);
  assert.deepEqual(argv[6], ["giftcard", "buy", "--json", "--value=10", "--job-id=j1", "--", "p-1"]);
  f.done();
});

test("home is handed to the kit as SATO_AGENT_HOME; the bridge does not create it", async () => {
  const home = join(tmpdir(), `bridge-no-such-home-${process.pid}`);
  const f = fake("ok_read", {}, { home });
  await f.tool("status").execute();
  assert.equal(f.runs()[0]!.home, home);
  assert.equal(existsSync(home), false);
  f.done();
});

test("check: what was found, or how to install it", async () => {
  const f = fake("ok_read");
  const found = await f.bridge.check();
  assert.equal(found.found, true);
  assert.equal(found.version, "0.6.7");
  assert.deepEqual(found.features, { job_ids: true, authority_mode: "on", modules: null });
  assert.match(found.addresses.evm!, /^0x[0-9a-fA-F]{40}$/);
  assert.ok(found.addresses.solana);
  f.done();
  const none = createKitBridge({ cli: join(tmpdir(), "no-such-sato-agent") });
  const missing = await none.check();
  assert.equal(missing.found, false);
  assert.ok(missing.message.includes(KIT_INSTALL_COMMAND));
  const r = await none.tools({ actions: true }).find((t) => t.name === "sato_agent_send")!.execute(SEND);
  assert.equal(r.ran, false);
  assert.equal(r.code, "not_configured");
  assert.equal(r.outcome?.signed.state, "no");
});

test("a program that does not answer as the kit does runs no command, and it is said", async () => {
  // Node itself: it starts, and prints no document for `help --json`.
  const old = createKitBridge({ cli: [process.execPath, "-e", "console.log('{}')"] });
  const check = await old.check();
  assert.equal(check.found, true);
  assert.match(check.message, /newer than 0\.6\.7/);
  const r = await old.tools({ actions: true }).find((t) => t.name === "sato_agent_send")!.execute(SEND);
  assert.equal(r.ran, false);
  assert.equal(r.outcome?.signed.state, "no");
});

test("run(): option and command names are checked", async () => {
  const f = fake("ok_read");
  assert.equal((await f.bridge.run("policy show")).status, "ok");
  assert.equal((await f.bridge.run("--help")).status, "usage");
  assert.equal((await f.bridge.run("status", { options: { json: true } })).status, "usage");
  assert.equal((await f.bridge.run("status", { options: { "a=b": "c" } })).status, "usage");
  assert.equal(f.runs().length, 1);
  f.done();
});

test("the command snapshot matches the help it was made from", () => {
  execFileSync(process.execPath, [join(PKG, "scripts", "gen-bridge-commands.mjs"), "--check"], { stdio: "pipe" });
  assert.deepEqual(KIT_COMMANDS.map((c) => ({ ...c })), HELP.commands.map((c) => ({ command: c.command, kind: c.kind })));
});

test("every tool is a command of that kind, with flags the kit's help names", () => {
  const kinds = new Map(HELP.commands.map((c) => [c.command, c.kind]));
  for (const spec of READ_TOOLS) assert.equal(kinds.get(spec.command), "read", spec.command);
  for (const spec of ACTION_TOOLS) assert.equal(kinds.get(spec.command), "spend", spec.command);
  for (const spec of [...READ_TOOLS, ...ACTION_TOOLS]) {
    for (const flag of spec.uses) assert.match(HELP.text, new RegExp(`--${flag}(?![a-z-])`), `${spec.command} --${flag}`);
  }
  assert.match(HELP.text, /--job-id/);
});

test("against a real kit: the snapshot is current", { skip: process.env.SATO_AGENT_BIN ? false : "set SATO_AGENT_BIN to a kit's bin/sato-agent.js" }, () => {
  execFileSync(process.execPath, [join(PKG, "scripts", "gen-bridge-commands.mjs"), "--check", "--kit", process.env.SATO_AGENT_BIN!], { stdio: "pipe" });
});
