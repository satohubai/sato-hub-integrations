// What the daily total counts for an x402 payment, and what `payment.counted`
// says about it: one rule, whatever is lost. And two askers on one record.
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealEvent } from "../src/x402/record.js";
import type { PaymentEvent } from "../src/x402/record.js";
import { fileIntentStore } from "../src/intent/index.js";
import { SECRET, T0 } from "./kit-fixtures.js";
import { STORE_KINDS, inTemp, spendKit, spentToday, stubSigner } from "./spend-fixtures.js";
import { AMOUNT, Chain, countedUsd, countingSigner, kitOn, newKey, paidInput, startSeller } from "./x402-harness.js";
import type { World } from "./x402-harness.js";

async function world(t: TestContext): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), "sato-kit-x402c-"));
  const chain = new Chain();
  const seller = await startSeller(chain, 2);
  t.after(async () => { await seller.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, chain, seller, key: newKey(), asked: [], now: T0, logged: [] };
}

type Has = "prepared" | "expired" | "refused";

/** One intent with a claim on record, and a way to put its stored files in any state. */
async function claimed(w: World, request_id?: string) {
  const kit = kitOn(w, { signer: countingSigner(w.key, w.asked, async () => { throw new Error("the signer went away"); }) });
  const { intent_id: id } = await kit.prepare("x402.prepare", paidInput(w), request_id ? { request_id } : undefined);
  await assert.rejects(kit.execute({ intent_id: id }), /went away/);
  const record = join(w.dir, "intents", "x402", `${id}.jsonl`);
  const mark = join(w.dir, "intents", `${id}.consumed.json`);
  const log = join(w.dir, "receipts.jsonl");
  const claim = readFileSync(record, "utf8").split("\n")[0]!;
  const prepared = JSON.parse(readFileSync(log, "utf8").split("\n")[0]!);
  const open = join(w.dir, "intents", `${id}.json`);
  const stored = readFileSync(mark, "utf8");
  return {
    id,
    put(o: { taken: boolean; receipt: Has; lines: Array<PaymentEvent | string> | null }) {
      const lines = (o.lines ?? []).map((e) => (typeof e === "string" ? e : JSON.stringify(sealEvent(SECRET, id, e))));
      if (o.lines === null) rmSync(record, { force: true });
      else writeFileSync(record, lines.join("\n"));
      // Taking an intent renames its file. A power cut can bring the old name back.
      rmSync(o.taken ? open : mark, { force: true });
      writeFileSync(o.taken ? mark : open, stored);
      const rs = o.receipt === "prepared" ? [prepared] : [prepared, { ...prepared, seq: 1, status: o.receipt }];
      writeFileSync(log, `${rs.map((r) => JSON.stringify(r)).join("\n")}\n`);
    },
    claim,
  };
}

for (const request_id of [undefined, "x402-counted-0001"]) {
  test(`x402: \`counted\` is what the daily total does, in every state of the files${request_id ? ", with a request_id" : ""}`, async (t) => {
    const w = await world(t);
    const c = await claimed(w, request_id);
    const unsent = (signed: "no" | "unknown"): PaymentEvent => ({ type: "unsent", signed });
    const records: Array<[string, Array<PaymentEvent | string> | null, "record" | "none", boolean]> = [
      // name, lines, whether the record or the receipts decide, whether `refused` frees it
      ["no record", null, "none", true],
      ["a claim", [c.claim], "record", false],
      ["a claim and `unsent: unknown`", [c.claim, unsent("unknown")], "record", false],
      ["a claim and `unsent: no`", [c.claim, unsent("no")], "record", true],
      ["a signed and sent payment", [c.claim, { type: "signature", signature: "0x01" }, { type: "sending", attempt: "1", nth: 1 }], "record", false],
      ["an emptied record", [], "record", false],
      ["a claim that cannot be read", ["{"], "record", false],
    ];
    for (const [what, lines, by, freed] of records) {
      for (const taken of [true, false]) {
        for (const receipt of ["prepared", "expired", "refused"] as const) {
          const name = `${what}, ${taken ? "taken" : "the taken mark lost"}, ${receipt}`;
          c.put({ taken, receipt, lines });
          const want = by === "record"
            ? !(receipt === "refused" && freed)
            : taken && receipt !== "refused" && !(receipt === "expired" && request_id);
          assert.equal(await countedUsd(w), want ? 60 : 0, `the total: ${name}`);
          c.put({ taken, receipt, lines });
          assert.equal((await kitOn(w).payment(c.id)).counted, want, `counted: ${name}`);
        }
      }
    }
  });
}

test("x402: a payment record that cannot be read counts, unless the intent is read and is no x402 payment", async (t) => {
  const w = await world(t);
  const c = await claimed(w);
  const store = fileIntentStore(join(w.dir, "intents"));
  const getPayment = async () => { throw new Error("EIO"); };
  const gets: Record<string, (id: string) => Promise<any>> = {
    "is gone": async () => undefined,
    "cannot be read": async () => { throw new Error("EIO"); },
    "has no payload": async () => ({}),
  };
  for (const receipt of ["prepared", "refused", "expired"] as const) {
    const reset = () => c.put({ taken: true, receipt, lines: [c.claim] }); // each prepare below leaves a receipt
    // Not known what it was worth, so the total is not known and a further payment is refused.
    for (const [what, get] of Object.entries(gets)) {
      reset();
      const p = await kitOn(w, { intents: { ...store, getPayment, get } }).prepare("x402.prepare", paidInput(w)).catch((e: Error) => e);
      if (p instanceof Error) assert.match(p.message, /EIO/, `${what}, ${receipt}`);
      else assert.deepEqual(p.policy.refusals.map((r) => r.rule), ["unknown_verdict"], `${what}, ${receipt}`);
    }
    reset();
    const p = await kitOn(w, { intents: { ...store, getPayment } }).prepare("x402.prepare", paidInput(w));
    assert.deepEqual(p.policy.refusals.map((r) => [r.rule, r.observed]), [["max_usd_per_day", "120"]], `readable, ${receipt}`);
  }
  // An intent that was read and is something else has no payment to count.
  await inTemp(async (dir) => {
    const s = STORE_KINDS["file store"]!(dir);
    await spendKit(s, stubSigner([])).prepare("test.spend_evm_tx", { n: 1 });
    assert.equal(await spentToday(spendKit({ ...s, intents: { ...s.intents, getPayment } }, stubSigner([]))), 0);
  });
});

test("x402: a payment on record is never `not_sent`, `expired` or `prepared` to its request_id when the taken mark is lost", async (t) => {
  const w = await world(t);
  const c = await claimed(w, "x402-counted-0002");
  const again = () => kitOn(w).prepare("x402.prepare", paidInput(w), { request_id: "x402-counted-0002" });
  for (const receipt of ["prepared", "expired", "refused"] as const) {
    c.put({ taken: false, receipt, lines: [c.claim] });
    const { request } = await again();
    assert.deepEqual([request?.state, request?.payment?.sent, request?.payment?.counted], ["uncertain", "unknown", true], receipt);
  }
  c.put({ taken: true, receipt: "refused", lines: [c.claim, { type: "unsent", signed: "no" }] });
  assert.equal((await again()).request?.state, "not_sent");
});

test("x402: two askers at once on one payment record send the one authorization, and lose no line", async (t) => {
  const w = await world(t);
  w.seller.answer = (_c, res) => { res.writeHead(500); res.end(); };
  const first = kitOn(w);
  const { intent_id: id } = await first.prepare("x402.prepare", paidInput(w));
  await assert.rejects(first.execute({ intent_id: id }));

  let both!: () => void;
  const here = new Promise<void>((ok) => { both = ok; });
  w.seller.answer = async (call, res, nth) => {
    if (nth === 3) both();
    await here; // neither is answered before both have asked
    if (nth === 2) { res.writeHead(500); res.end(); return; }
    if (nth === 3) { res.writeHead(503); res.end(); return; }
    w.seller.deliver(res, w.chain.settle(call.auth));
  };
  const answers = await Promise.all([kitOn(w), kitOn(w)].map((k) => k.payment(id, { ask_again: true })));
  for (const a of answers) assert.deepEqual([a.signed, a.sent, a.settled, a.counted], ["yes", "yes", "unknown", true]);
  // The two lines with the same `nth` do not make the record look damaged: that would read "unknown".
  assert.equal((await kitOn(w).payment(id)).delivered, "no");

  const lines = readFileSync(join(w.dir, "intents", "x402", `${id}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).event);
  const sending = lines.filter((e) => e.type === "sending");
  assert.deepEqual(sending.map((e) => e.nth), [1, 2, 2], "both asked on the same record");
  assert.equal(new Set(sending.map((e) => e.attempt)).size, 3);
  assert.deepEqual(lines.filter((e) => e.type === "answer").map((e) => e.status).sort(), [500, 500, 503]);
  assert.equal(await countedUsd(w), 60);

  const p = await kitOn(w).payment(id, { ask_again: true });
  assert.equal(p.resource?.body, '{"data":"premium"}');
  assert.deepEqual([p.signed, p.sent, p.settled, p.delivered, p.counted, p.amount], ["yes", "yes", "yes", "yes", true, AMOUNT]);
  assert.equal(new Set(w.seller.paid.map((x) => x.signature)).size, 1, "one authorization");
  assert.deepEqual([w.asked.length, w.seller.paid.length, w.chain.used.size], [1, 4, 1]);
  assert.equal(await countedUsd(w), 60);
});
