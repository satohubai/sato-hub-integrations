// The policy network recorded on a prepared intent, and what it means for
// intents saved before it existed. Offline; throwaway HMAC secret, temp dirs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createKit } from "../src/kit.js";
import { computeIntentId, fileIntentStore, newNonce, paramsDigest } from "../src/intent/index.js";
import { termsDigest } from "../src/intent/request.js";
import { fileReceiptLog } from "../src/receipts/index.js";
import type { PolicyNetwork, SatoPolicy } from "../src/spec/index.js";
import type { IntentRecord } from "../src/types.js";
import { SECRET, T0, okSim, policy, rpc, sendAction } from "./kit-fixtures.js";
import { PAY, each, payKit, prep } from "./request-fixtures.js";
import { TX_HASH, inTemp, stubSigner, thrown } from "./spend-fixtures.js";
import type { Stores } from "./spend-fixtures.js";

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

/**
 * What a kit up to a16800b kept for a request_id under a policy whose network is
 * no network: the text of it in the intent, in the bound params and in the terms.
 */
async function storedByAnOlderKit(stores: Stores, network: string, input: object, request_id: string): Promise<string> {
  const { intent_id } = await prep(payKit(stores), input, { request_id: `now-${request_id}` });
  const r = (await stores.intents.get(intent_id))!;
  const terms_digest = termsDigest({ action: r.intent.action, policy_network: network, input });
  const params = { ...(r.params as object), policy_network: network, request: { id: request_id, policy_network: network, terms_digest } };
  const params_digest = paramsDigest(params);
  const nonce = newNonce();
  const old = computeIntentId(SECRET, { action: r.intent.action, params_digest, expires_at: r.intent.expires_at, nonce });
  await stores.intents.put({ ...r, params, params_digest, nonce, intent: { ...r.intent, intent_id: old, policy_network: network } as IntentRecord["intent"] });
  await stores.intents.claimRequest!({ request_id, intent_id: old, terms_digest });
  return old;
}

each("a record an older kit made under a network that is a URL: prepare and outcome repeat none of it", async (stores) => {
  const URL_NETWORK = "https://rpc.example/v2/madeUpKey";
  const small = { ...PAY, amount: "10" };
  const live = { ...policy, network: URL_NETWORK } as unknown as SatoPolicy;
  const clean = (what: string, v: unknown) => {
    const text = v instanceof Error ? `${v.message} ${JSON.stringify(v)} ${String(v.stack)}` : JSON.stringify(v);
    assert.ok(!text.includes("rpc.example") && !text.includes("madeUpKey"), `${what}: ${text}`);
  };
  let n = 0;
  for (const [now, given] of [["a policy with a network", policy], ["the same policy", live]] as const) {
    for (const state of ["prepared", "executed", "uncertain"]) {
      const what = `${state}, ${now}`;
      const signer = stubSigner([], { async sendTransaction() { if (state === "uncertain") throw new Error("timeout"); return { tx_hash: TX_HASH }; } });
      const request_id = `old-${n++}`;
      const id = await storedByAnOlderKit(stores, URL_NETWORK, small, request_id);
      if (state !== "prepared") await payKit(stores, { signer, policy }).execute({ intent_id: id }).catch(() => undefined);
      const kit = payKit(stores, { signer, policy: given });
      clean(`outcome, ${what}`, await kit.outcome(id));
      if (state === "prepared") {
        const e = await thrown<{ code: string }>(prep(kit, small, { request_id }));
        assert.equal(e.code, "idempotency_conflict", what);
        assert.match(e.message, /made under the policy network unknown/, what);
        clean(what, e);
      } else {
        const back = await prep(kit, small, { request_id });
        assert.deepEqual([back.intent_id, back.request?.state, back.request?.replayed], [id, state, true], what);
        assert.equal("policy_network" in back, false, what);
        clean(what, back);
      }
      clean(`outcome after, ${what}`, await kit.outcome(id));
    }
  }
});

type Edit = (rec:{ intent: Record<string, unknown>; params: Record<string, unknown> }) => void;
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
