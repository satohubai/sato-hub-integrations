// Review finding 2: a lock timeout or a failed receipt write after the send must not say nothing was sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../src/intent/lock.js";
import { humanApprove } from "../src/signers/index.js";
import type { Receipt } from "../src/spec/index.js";
import type { ReceiptLog } from "../src/types.js";
import { T0 } from "./kit-fixtures.js";
import { SOL_SIG, STORE_KINDS, TX_HASH, TYPED_SIG, inTemp, spendKit, spentToday, stubSigner, thrown } from "./spend-fixtures.js";

/** A log that keeps prepare's receipts (approval "none") and fails every outcome receipt the way a held lock does. */
function outcomeFails(inner: ReceiptLog, lock: string): ReceiptLog {
  return {
    ...inner,
    append: (d) => (d.mandate.approval === "none" ? inner.append(d) : withFileLock(lock, () => inner.append(d), { waitMs: 20 })),
  };
}
const holdLock = (lock: string) => writeFile(lock, `${process.pid} ${hostname()} live-token`);

type SentError = { send_state?: string; counted?: boolean; intent_id?: string; tx_hash?: string | null; signature?: string; typed_data_signature?: string };

const REFS = [["evm_tx", "tx_hash", TX_HASH], ["solana_tx", "signature", SOL_SIG], ["typed_data", "typed_data_signature", TYPED_SIG]] as const;
for (const [kind, field, ref] of REFS) {
  test(`finding 2: a ${kind} that was sent but whose receipt could not be written says so and carries its reference`, async () => {
    await inTemp(async (dir) => {
      const lock = join(dir, "r.lock");
      await holdLock(lock);
      const s = STORE_KINDS["file store"]!(dir);
      const log: string[] = [];
      const kit = spendKit({ ...s, receipts: outcomeFails(s.receipts, lock) }, stubSigner(log));
      const { intent_id } = await kit.prepare(`test.spend_${kind}`, { n: 1 });
      const e = await thrown<SentError>(kit.execute({ intent_id }));
      assert.deepEqual(log, [kind]);
      assert.doesNotMatch(e.message, /nothing was s/i);
      assert.match(e.message, /was sent|was signed/);
      assert.ok(e.message.includes(ref), "the message carries the reference");
      assert.equal(e[field], ref);
      assert.equal(e.send_state, "sent");
      assert.equal(e.counted, true);
      assert.equal(e.intent_id, intent_id);
      assert.equal(await spentToday(kit), 60);
    });
  });
}

for (const [name, stores] of Object.entries(STORE_KINDS)) {
  test(`finding 2 (${name}): a send with no outcome receipt stays counted for its day, and is never sent again`, async () => {
    await inTemp(async (dir) => {
      const lock = join(dir, "r.lock");
      await holdLock(lock);
      const s = stores(dir);
      const log: string[] = [];
      let now = T0;
      const kit = spendKit({ ...s, receipts: outcomeFails(s.receipts, lock) }, stubSigner(log), { clock: () => now });
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      await thrown(kit.execute({ intent_id }));
      assert.equal(await spentToday(kit), 60);
      assert.match((await thrown(kit.execute({ intent_id }))).message, /already executed/);
      assert.deepEqual(log, ["evm_tx"]);
      now = T0 + 26 * 3600_000;
      assert.equal(await spentToday(kit), 0, "it leaves the total with its day, like a written receipt");
    });
  });
}

test("finding 2: a failed receipt write never replaces UncertainSendError", async () => {
  await inTemp(async (dir) => {
    const lock = join(dir, "r.lock");
    await holdLock(lock);
    const s = STORE_KINDS["store without consumed()"]!(dir);
    const signer = stubSigner([], { async sendTransaction() { throw new Error("connection reset after sending"); } });
    const kit = spendKit({ ...s, receipts: outcomeFails(s.receipts, lock) }, signer);
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const e = await thrown<SentError & { receipt?: Receipt | null }>(kit.execute({ intent_id }));
    assert.equal(e.name, "UncertainSendError");
    assert.match(e.message, /connection reset after sending/);
    assert.match(e.message, /receipt could not be written/);
    assert.doesNotMatch(e.message, /nothing was s/i);
    assert.equal(e.send_state, "uncertain");
    assert.equal(e.receipt, null);
    assert.equal(await spentToday(kit), 60);
  });
});

test("finding 2: a declined approval whose receipt could not be written still reports the decline", async () => {
  await inTemp(async (dir) => {
    const lock = join(dir, "r.lock");
    await holdLock(lock);
    const s = STORE_KINDS["memory store"]!(dir);
    const log: string[] = [];
    const kit = spendKit({ ...s, receipts: outcomeFails(s.receipts, lock) }, humanApprove(stubSigner(log), async () => false));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const e = await thrown<{ notSent?: boolean }>(kit.execute({ intent_id }));
    assert.match(e.message, /was not approved/);
    assert.match(e.message, /receipt could not be written/);
    assert.equal(e.notSent, true);
    assert.deepEqual(log, []);
  });
});

test("finding 2: the shared lock says only that it is held; the reserve step adds that nothing was signed", async () => {
  await inTemp(async (dir) => {
    const lock = join(dir, "s.lock");
    const s = STORE_KINDS["memory store"]!(dir);
    const log: string[] = [];
    const kit = spendKit({ ...s, intents: { ...s.intents, withLock: (fn) => withFileLock(lock, fn, { waitMs: 20 }) } }, stubSigner(log));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    await holdLock(lock);
    const bare = await thrown(withFileLock(lock, async () => "ran", { waitMs: 20 }));
    assert.doesNotMatch(bare.message, /nothing was signed/i);
    assert.ok(bare.message.includes(lock));
    const e = await thrown(kit.execute({ intent_id }));
    assert.match(e.message, /nothing was signed/i);
    assert.ok(e.message.includes(lock));
    assert.deepEqual(log, []);
  });
});
