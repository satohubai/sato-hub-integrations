// The one module table, held against the action registry and the loaders, the
// parser of a chosen list, and the ./research entry point.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTION_MODULES, KIT_MODULES, PASSIVE_EFFECTS, actionsInMode, coreActions, parseKitModules } from "../src/index.js";
import type { KitModule } from "../src/index.js";
import { loadModuleActions, loadResearchModeActions } from "../src/actions/modules/load.js";
import { createResearchKit } from "../src/research.js";
import { policy, rpc } from "./kit-fixtures.js";

const ids = (list: readonly { descriptor: { id: string } }[]) => list.map((a) => a.descriptor.id);

test("every built-in action has its modules in one table, and each loader brings the actions its module alone allows", async () => {
  // An action added to a module file with no row here, or a row with no action, fails.
  assert.deepEqual(ids(coreActions()), Object.keys(ACTION_MODULES));
  for (const m of KIT_MODULES) {
    assert.deepEqual(ids(await loadModuleActions([m])), Object.keys(ACTION_MODULES).filter((id) => ACTION_MODULES[id]!.every((n) => n === m)), m);
  }
  // Only a Safe proposal needs several: its inner call can be a trade, a transfer or a registration.
  assert.deepEqual(Object.entries(ACTION_MODULES).filter(([, m]) => m.length !== 1), [["safe.propose", ["trading", "payments", "identity"]]]);
  assert.deepEqual(ids(await loadModuleActions(["trading", "payments"])).includes("safe.propose"), false);
  assert.deepEqual(ids(await loadModuleActions(["trading", "payments", "identity"])).includes("safe.propose"), true);
  assert.deepEqual(ids(await loadModuleActions(KIT_MODULES)), ids(coreActions()));
  assert.ok(Object.isFrozen(ACTION_MODULES) && Object.values(ACTION_MODULES).every(Object.isFrozen));
});

test("research holds reads only, everything that prepares is elsewhere, and automation is empty", () => {
  for (const a of coreActions()) {
    const { id, effects } = a.descriptor;
    const passive = "run" in a && effects.every((e) => PASSIVE_EFFECTS.includes(e));
    if (ACTION_MODULES[id]!.includes("research")) assert.ok(passive, id);
    if (!passive) assert.equal(ACTION_MODULES[id]!.includes("research"), false, id);
  }
  assert.equal(Object.values(ACTION_MODULES).flat().includes("automation"), false);
});

test("--mode research with no module list offers the reads it always did", async () => {
  assert.deepEqual(ids(await loadResearchModeActions()), ids(actionsInMode(coreActions(), "research")));
});

test("a list of modules: research added, repeats collapsed, a fixed order; anything unknown or empty is an error", () => {
  const cases: [unknown, KitModule[]][] = [
    ["research", ["research"]], ["payments", ["research", "payments"]], [" trading , research", ["research", "trading"]],
    [["identity", "trading", "identity"], ["research", "trading", "identity"]], [["automation"], ["research", "automation"]],
  ];
  for (const [given, want] of cases) assert.deepEqual([...parseKitModules(given)], want);
  assert.ok(Object.isFrozen(parseKitModules("payments")));
  for (const bad of ["", " ", ",", "payments,", "Payments", "payment", "all", "trade", "trading payments", [], [""], null, undefined, 1, {}, [1], ["constructor"]]) {
    assert.throws(() => parseKitModules(bad), /module/, JSON.stringify(bad));
  }
});

test("./research: a kit that only reads, and importing it loads no signer, Safe, intent, receipt or prepare code", async () => {
  const kit = createResearchKit({ policy, rpc });
  assert.deepEqual([...kit.modules!], ["research"]);
  assert.equal(kit.describe("chain.read").id, "chain.read");
  await assert.rejects(kit.prepare("swap.prepare", {}), /"swap\.prepare" needs the trading module/);
  await assert.rejects(kit.prepare("chain.read", {}), /has no prepare step/);
  await assert.rejects(kit.execute({ intent_id: `si_${"a".repeat(43)}` }), /trading, payments or identity/);
  await assert.rejects(kit.execute({ intent_id: "x" }), (e: Error) => !/module/.test(e.message));
  await assert.rejects(async () => kit.receipts.append({} as never), /only reads/);
  assert.equal(kit.receipts.durable, false);

  // Node's coverage output lists every script the process evaluated.
  const src = new URL("../src/", import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), "sato-kit-research-"));
  let files: string[];
  try {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(`${src}research.js`)});`],
      { encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: dir } });
    assert.equal(r.status, 0, r.stderr);
    files = readdirSync(dir)
      .flatMap((f) => (JSON.parse(readFileSync(join(dir, f), "utf8")) as { result: { url: string }[] }).result)
      .filter((s) => s.url.startsWith(src)).map((s) => s.url.slice(src.length));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const f of ["read-only-kit.js", "actions/solana_swap.js", "actions/token_approvals.js"]) assert.ok(files.includes(f), files.join());
  assert.deepEqual(files.filter((f) => /^(kit|index)\.js|^(signers|safe|intent|receipts|config)\/|_prepare|_revoke|_transfer|_register|registry/.test(f)), []);
});
