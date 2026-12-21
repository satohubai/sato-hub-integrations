// Review findings 1 and 7: nothing written after a send may take it out of the day's total.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Receipt } from "../src/spec/index.js";
import type { ReceiptDraft } from "../src/types.js";
import { T0 } from "./kit-fixtures.js";
import { STORE_KINDS, TTL_MS, TX_HASH, inTemp, spendKit, spentToday, stubSigner, thrown } from "./spend-fixtures.js";

const statuses = async (kit: { receipts: { read(): Promise<Receipt[]> } }, id: string) =>
  (await kit.receipts.read()).filter((r) => r.intent_id === id).map((r) => r.status);

/** A receipt as a draft again, with another status: what an older kit appended after the fact. */
function redraft(r: Receipt, status: Receipt["status"]): ReceiptDraft {
  const { schema: _s, seq: _q, prev_hash: _p, hash: _h, ...draft } = r;
  void _s; void _q; void _p; void _h;
  return { ...draft, status, tx_hash: null };
}

for (const [name, stores] of Object.entries(STORE_KINDS)) {
  test(`finding 1 (${name}): re-executing an EXECUTED intent after its TTL keeps the spend counted`, async () => {
    await inTemp(async (dir) => {
      const log: string[] = [];
      let now = T0;
      const kit = spendKit(stores(dir), stubSigner(log), { clock: () => now });
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      await kit.execute({ intent_id });
      assert.equal(await spentToday(kit), 60);
      now = T0 + TTL_MS + 1;
      const e = await thrown(kit.execute({ intent_id }));
      assert.equal(await spentToday(kit), 60, "the spend must stay in the day's total");
      assert.match(e.message, /already executed/);
      assert.deepEqual(await statuses(kit, intent_id), ["prepared", "executed"], "no receipt for a repeat");
      assert.deepEqual(log, ["evm_tx"]);
    });
  });

  test(`finding 1 (${name}): re-executing a FAILED (uncertain) intent after its TTL keeps it counted`, async () => {
    await inTemp(async (dir) => {
      let now = T0;
      const signer = stubSigner([], { async sendTransaction() { throw new Error("connection reset after sending"); } });
      const kit = spendKit(stores(dir), signer, { clock: () => now });
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      await thrown(kit.execute({ intent_id }));
      now = T0 + TTL_MS + 1;
      const e = await thrown(kit.execute({ intent_id }));
      assert.equal(await spentToday(kit), 60);
      assert.match(e.message, /already executed/);
      assert.deepEqual(await statuses(kit, intent_id), ["prepared", "failed"]);
    });
  });

  test(`finding 1 (${name}): re-executing an IN-FLIGHT intent after its TTL keeps it counted`, async () => {
    await inTemp(async (dir) => {
      let now = T0;
      let reached!: () => void;
      let finish!: () => void;
      const atSigner = new Promise<void>((r) => { reached = r; });
      const gate = new Promise<void>((r) => { finish = r; });
      const signer = stubSigner([], { async sendTransaction() { reached(); await gate; return { tx_hash: TX_HASH }; } });
      const kit = spendKit(stores(dir), signer, { clock: () => now });
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      const running = kit.execute({ intent_id });
      await atSigner;
      now = T0 + TTL_MS + 1;
      const e = await thrown(kit.execute({ intent_id }));
      const during = await spentToday(kit);
      finish();
      await running;
      assert.equal(during, 60, "the send at the signer must stay counted");
      assert.match(e.message, /already executed/);
      assert.equal(await spentToday(kit), 60);
      assert.deepEqual(await statuses(kit, intent_id), ["prepared", "executed"]);
    });
  });

  test(`finding 1 (${name}): an expired or refused receipt already in the log never overrides a send`, async () => {
    await inTemp(async (dir) => {
      const s = stores(dir);
      const kit = spendKit(s, stubSigner([]));
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      const sent = await kit.execute({ intent_id });
      for (const later of ["expired", "refused", "prepared"] as const) {
        await s.receipts.append(redraft(sent, later));
        assert.equal(await spentToday(kit), 60, `a later ${later} receipt`);
      }
    });
  });

  test(`finding 1 (${name}): an intent that never ran still expires with one receipt and is not counted`, async () => {
    await inTemp(async (dir) => {
      let now = T0;
      const log: string[] = [];
      const kit = spendKit(stores(dir), stubSigner(log), { clock: () => now });
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      now = T0 + TTL_MS + 1;
      assert.match((await thrown(kit.execute({ intent_id }))).message, /expired at/);
      assert.match((await thrown(kit.execute({ intent_id }))).message, /expired at/);
      assert.deepEqual(await statuses(kit, intent_id), ["prepared", "expired"]);
      assert.equal(await spentToday(kit), 0);
      assert.deepEqual(log, []);
    });
  });

  test(`finding 7 (${name}): a send still at the signer counts on every later day, past its expiry date`, async () => {
    await inTemp(async (dir) => {
      let now = T0;
      let reached!: () => void;
      let finish!: () => void;
      const atSigner = new Promise<void>((r) => { reached = r; });
      const gate = new Promise<void>((r) => { finish = r; });
      const signer = stubSigner([], { async sendTransaction() { reached(); await gate; return { tx_hash: TX_HASH }; } });
      const kit = spendKit(stores(dir), signer, { clock: () => now });
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      const running = kit.execute({ intent_id });
      await atSigner;
      now = T0 + 26 * 3600_000; // the next UTC day; the intent expired yesterday
      const during = await spentToday(kit);
      finish();
      await running;
      assert.equal(during, 60);
      assert.equal(await spentToday(kit), 60, "the executed receipt is dated the day the send came back");
    });
  });
}

test("finding 1: a consumed intent whose process died stays counted after an expired receipt (file store)", async () => {
  await inTemp(async (dir) => {
    const s = STORE_KINDS["file store"]!(dir);
    const kit = spendKit(s, stubSigner([]));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    await s.intents.consume(intent_id); // reserved, then the process stopped: no outcome receipt
    const prepared = (await s.receipts.read()).find((r) => r.intent_id === intent_id)!;
    assert.equal(await spentToday(kit), 60);
    await s.receipts.append(redraft(prepared, "expired"));
    assert.equal(await spentToday(kit), 60);
  });
});
