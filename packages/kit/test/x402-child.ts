// One process of the x402 payment tests: prepares with a request_id and executes
// on a folder, and can end itself (SIGKILL) at a named point, or wait there until
// the folder has a file "go". argv[2] is JSON.
import { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hex } from "viem";
import { fileIntentStore } from "../src/intent/index.js";
import { Chain, countingSigner, kitOn, paidInput } from "./x402-harness.js";
import type { Seller, World } from "./x402-harness.js";

const o = JSON.parse(process.argv[2]!) as { dir: string; url: string; now: number; request_id: string; die?: Point; hold?: Point };
type Point = "before_signing" | "signature" | "answer";
const key = process.env.X402_TEST_KEY as Hex; // made by the parent for this test, holds nothing
const parent = process.ppid;
const at = async (point: unknown) => {
  if (o.die === point) { process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); }
  if (o.hold !== point) return;
  writeFileSync(join(o.dir, "waiting.new"), o.hold!);
  renameSync(join(o.dir, "waiting.new"), join(o.dir, "waiting")); // whole when the parent sees it
  while (!existsSync(join(o.dir, "go"))) {
    if (process.ppid !== parent || !existsSync(o.dir)) process.exit(1); // the test ended without saying "go"
    await new Promise((ok) => setTimeout(ok, 10));
  }
};

const w = { dir: o.dir, chain: new Chain(), seller: { url: o.url } as Seller, key, asked: [], now: o.now, logged: [] } as World;
const store = fileIntentStore(join(o.dir, "intents"));
const kit = kitOn(w, {
  intents: {
    ...store,
    addPayment: async (id, entry) => {
      await store.addPayment!(id, entry);
      await at(entry.event.type);
    },
  },
  signer: countingSigner(key, w.asked, async (sign) => {
    appendFileSync(join(o.dir, "signer-calls"), "asked\n");
    await at("before_signing");
    return sign();
  }),
});
const say = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);
try {
  const p = await kit.prepare("x402.prepare", paidInput(w), { request_id: o.request_id });
  say({ intent_id: p.intent_id });
  const r = await kit.execute({ intent_id: p.intent_id });
  say({ status: r.status, delivered: r.payment?.delivered });
} catch (e) {
  say({ error: (e as Error).name, message: (e as Error).message });
}
