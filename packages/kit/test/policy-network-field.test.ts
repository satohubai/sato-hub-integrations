// The policy network recorded on a prepared intent, and what it means for
// intents saved before it existed. Offline; throwaway HMAC secret, temp dirs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createKit } from "../src/kit.js";
import { fileIntentStore, paramsDigest } from "../src/intent/index.js";
import { fileReceiptLog } from "../src/receipts/index.js";
import type { PolicyNetwork } from "../src/spec/index.js";
import type { IntentRecord } from "../src/types.js";
import { SECRET, T0, okSim, policy, rpc, sendAction } from "./kit-fixtures.js";
import { inTemp, stubSigner, thrown } from "./spend-fixtures.js";

const kitFor = (dir: string, network: PolicyNetwork, log: string[] = []) => createKit({
  policy: { ...policy, network }, rpc, secret: SECRET, clock: () => T0, signer: stubSigner(log), actions: [sendAction],
  intents: fileIntentStore(join(dir, "intents")), receipts: fileReceiptLog(join(dir, "receipts.jsonl")), simulate: async () => okSim,
});

for (const network of ["fork", "testnet", "mainnet"] as const) {
  test(`prepare records the policy network on the intent and inside params_digest: ${network}`, () => inTemp(async (dir) => {
    const p = await kitFor(dir, network).prepare("test.send", { amount: "1000" });
    assert.equal(p.policy_network, network);
    const rec = (await fileIntentStore(join(dir, "intents")).get(p.intent_id))!;
    assert.equal((rec.params as { policy_network?: unknown }).policy_network, network);
    assert.equal(paramsDigest(rec.params), rec.params_digest);
  }));
}

for (const network of ["testnet", "mainnet"] as const) {
  test(`an intent saved without the field still passes its integrity check and executes: ${network} policy`, () => inTemp(async (dir) => {
    // The file the kit wrote at 90ed01b, before the field existed (SECRET and clock from kit-fixtures).
    const saved = await readFile(new URL("../../test/fixtures/saved-intent.binding2.no-policy-network.json", import.meta.url), "utf8");
    const rec = JSON.parse(saved) as IntentRecord;
    assert.equal("policy_network" in rec.intent, false);
    assert.equal("policy_network" in (rec.params as object), false);
    await mkdir(join(dir, "intents"), { recursive: true });
    await writeFile(join(dir, "intents", `${rec.intent.intent_id}.json`), saved);
    const log: string[] = [];
    const r = await kitFor(dir, network, log).execute({ intent_id: rec.intent.intent_id });
    assert.equal(r.status, "executed");
    assert.deepEqual(log, ["evm_tx"]);
  }));
}

type Edit = (rec: { intent: Record<string, unknown>; params: Record<string, unknown> }) => void;
const EDITS: Record<string, Edit> = {
  "the intent's copy": (r) => { r.intent.policy_network = "mainnet"; },
  "the bound copy": (r) => { r.params.policy_network = "mainnet"; },
  "both copies": (r) => { r.intent.policy_network = "mainnet"; r.params.policy_network = "mainnet"; },
  "the intent's copy removed": (r) => { delete r.intent.policy_network; },
  "both copies removed": (r) => { delete r.intent.policy_network; delete r.params.policy_network; },
};
for (const [name, edit] of Object.entries(EDITS)) {
  test(`editing the recorded network in the intent file fails the integrity check: ${name}`, () => inTemp(async (dir) => {
    const log: string[] = [];
    const kit = kitFor(dir, "fork", log);
    const p = await kit.prepare("test.send", { amount: "1000" });
    const [file] = (await readdir(join(dir, "intents"))).filter((f) => f.endsWith(".json"));
    const path = join(dir, "intents", file!);
    const rec = JSON.parse(await readFile(path, "utf8"));
    edit(rec);
    await writeFile(path, JSON.stringify(rec));
    const e = await thrown(kit.execute({ intent_id: p.intent_id }));
    assert.match(e.message, /failed its integrity check/);
    assert.deepEqual(log, []);
  }));
}
