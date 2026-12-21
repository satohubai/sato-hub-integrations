// Review finding B1: a send that comes back while the day's total is being read must be counted, once.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReceiptLog, Signer } from "../src/types.js";
import { SignerNotSentError } from "../src/signers/index.js";
import { T0 } from "./kit-fixtures.js";
import { STORE_KINDS, TX_HASH, inTemp, spendKit, spentToday, stubSigner, thrown } from "./spend-fixtures.js";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { open, opened };
}

/**
 * Wraps `read` so that the `nth` read after arm() stalls: "after" takes its
 * snapshot and then waits, "before" waits and then takes it. `stalled` settles
 * when that read has got there.
 */
function stallingLog(inner: ReceiptLog) {
  let left = 0;
  let when: "after" | "before" = "after";
  let hit = gate();
  let release = gate();
  const log: ReceiptLog = {
    ...inner,
    async read() {
      if (left === 0 || --left > 0) return inner.read();
      const early = when === "after" ? await inner.read() : null;
      hit.open();
      await release.opened;
      return early ?? inner.read();
    },
  };
  return {
    log,
    arm(nth: number, at: "after" | "before") {
      left = nth;
      when = at;
      hit = gate();
      release = gate();
      return { stalled: hit.opened, release: release.open };
    },
  };
}

/** A signer whose first send waits, then ends with `outcome`; every later send succeeds at once. */
function slowFirst(outcome: () => { tx_hash: `0x${string}` }) {
  const at = gate();
  const finish = gate();
  let sends = 0;
  const signer: Signer = stubSigner([], {
    async sendTransaction() {
      if (++sends > 1) return { tx_hash: TX_HASH };
      at.open();
      await finish.opened;
      return outcome();
    },
  });
  return { signer, atSigner: at.opened, finish: finish.open, sends: () => sends };
}

const observedTotal = (e: { refusals?: Array<{ rule: string; observed: string }> }) =>
  e.refusals?.find((r) => r.rule === "max_usd_per_day")?.observed;

type Refused = { refusals?: Array<{ rule: string; observed: string }> };

const OUTCOMES: Record<string, () => { tx_hash: `0x${string}` }> = {
  executed: () => ({ tx_hash: TX_HASH }),
  "failed (uncertain)": () => { throw new Error("connection reset after sending"); },
};

for (const [name, stores] of Object.entries(STORE_KINDS)) {
  for (const [what, outcome] of Object.entries(OUTCOMES)) {
    test(`B1 (${name}): a send that comes back ${what} while the total is read still counts, once`, async () => {
      // execute reads the log twice (is this intent used, then the total): stall each, on both sides of the snapshot.
      for (const nth of [1, 2]) for (const side of ["after", "before"] as const) {
        await inTemp(async (dir) => {
          const s = stores(dir);
          const stall = stallingLog(s.receipts);
          const slow = slowFirst(outcome);
          const kit = spendKit({ ...s, receipts: stall.log }, slow.signer);
          const a = await kit.prepare("test.spend_evm_tx", { n: 1 });
          const b = await kit.prepare("test.spend_evm_tx", { n: 2 });
          const runA = kit.execute({ intent_id: a.intent_id }).catch(() => undefined);
          await slow.atSigner;
          const { stalled, release } = stall.arm(nth, side);
          const runB = kit.execute({ intent_id: b.intent_id }).then(() => null, (e: unknown) => e as Error & Refused);
          await stalled;
          slow.finish();
          await runA; // A's outcome receipt is written and A is no longer at the signer
          release();
          const e = await runB;
          const where = `read ${nth}, snapshot ${side === "after" ? "before" : "after"} A came back`;
          assert.ok(e, `${where}: B was sent too: 120 USD under a cap of 100`);
          assert.equal(slow.sends(), 1, where);
          assert.equal(observedTotal(e), "120", `${where}: A counts once`);
        });
      }
    });
  }
}

test("B1: a send whose outcome receipt fails while the total is read still counts (in flight, then unrecorded)", async () => {
  await inTemp(async (dir) => {
    const s = STORE_KINDS["store without consumed()"]!(dir);
    const stall = stallingLog({
      ...s.receipts,
      append: async (d) => { if (d.mandate.approval !== "none") throw new Error("disk full"); return s.receipts.append(d); },
    });
    const slow = slowFirst(OUTCOMES.executed!);
    const kit = spendKit({ ...s, receipts: stall.log }, slow.signer);
    const a = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const b = await kit.prepare("test.spend_evm_tx", { n: 2 });
    const runA = kit.execute({ intent_id: a.intent_id }).catch(() => undefined);
    await slow.atSigner;
    const { stalled, release } = stall.arm(2, "after");
    const runB = thrown<Refused>(kit.execute({ intent_id: b.intent_id }));
    await stalled;
    slow.finish();
    await runA;
    release();
    assert.equal(observedTotal(await runB), "120");
    assert.equal(slow.sends(), 1);
  });
});

for (const [name, stores] of Object.entries(STORE_KINDS)) {
  test(`B1 (${name}): a send that comes back after its expiry day while the total is read still counts`, async () => {
    await inTemp(async (dir) => {
      let now = T0;
      const s = stores(dir);
      const stall = stallingLog(s.receipts);
      const slow = slowFirst(OUTCOMES.executed!);
      const kit = spendKit({ ...s, receipts: stall.log }, slow.signer, { clock: () => now });
      const a = await kit.prepare("test.spend_evm_tx", { n: 1 });
      const runA = kit.execute({ intent_id: a.intent_id });
      await slow.atSigner;
      now = T0 + 26 * 3600_000; // the next UTC day: A expired yesterday, so consumed() alone would not count it
      const b = await kit.prepare("test.spend_evm_tx", { n: 2 }).then((p) => p, () => assert.fail("prepare failed"));
      assert.equal(b.policy.ok, false, "A is at the signer, so B does not fit");
      const { stalled, release } = stall.arm(1, "after"); // prepare reads the log once, for the total
      const total = spentToday(kit);
      await stalled;
      slow.finish();
      await runA;
      release();
      assert.equal(await total, 60);
      assert.equal(await spentToday(kit), 60, "and from its receipt afterwards");
    });
  });
}

test("B1: the day is the one it is when the receipts are in, not when the read began", async () => {
  await inTemp(async (dir) => {
    let now = Date.parse("2026-09-26T23:59:59.000Z");
    const clock = () => now;
    const s = STORE_KINDS["file store"]!(dir);
    const other = spendKit(s, stubSigner([]), { clock }); // another kit on the same folder
    const stall = stallingLog(s.receipts);
    const kit = spendKit({ ...s, receipts: stall.log }, stubSigner([]), { clock });
    const { intent_id } = await other.prepare("test.spend_evm_tx", { n: 1 });
    const { stalled, release } = stall.arm(1, "before");
    const total = spentToday(kit);
    await stalled;
    now += 2000; // midnight passes, and the other kit's send lands on the new day
    await other.execute({ intent_id });
    release();
    assert.equal(await total, 60);
  });
});

test("B1: a send that comes back proven not sent is never missing from the total, and is released right after", async () => {
  for (const [name, stores] of Object.entries(STORE_KINDS)) {
    for (const side of ["after", "before"] as const) {
      await inTemp(async (dir) => {
        const s = stores(dir);
        const stall = stallingLog(s.receipts);
        const slow = slowFirst(() => { throw new SignerNotSentError("declined"); });
        const kit = spendKit({ ...s, receipts: stall.log }, slow.signer);
        const a = await kit.prepare("test.spend_evm_tx", { n: 1 });
        const b = await kit.prepare("test.spend_evm_tx", { n: 2 });
        const runA = kit.execute({ intent_id: a.intent_id }).catch(() => undefined);
        await slow.atSigner;
        const { stalled, release } = stall.arm(2, side);
        const runB = thrown<Refused>(kit.execute({ intent_id: b.intent_id }));
        await stalled;
        slow.finish();
        await runA;
        release();
        assert.equal(observedTotal(await runB), "120", `${name}: refused against the state when the read began`);
        assert.equal((await kit.execute({ intent_id: b.intent_id })).status, "executed", `${name}: B was not used up and fits now`);
      });
    }
  }
});

test("B1: re-executing an intent that comes back during the check says it was used, not that the policy refused it", async () => {
  for (const [name, stores] of Object.entries(STORE_KINDS)) {
    await inTemp(async (dir) => {
      const s = stores(dir);
      const stall = stallingLog(s.receipts);
      const slow = slowFirst(OUTCOMES.executed!);
      const kit = spendKit({ ...s, receipts: stall.log }, slow.signer);
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      const first = kit.execute({ intent_id });
      await slow.atSigner;
      const { stalled, release } = stall.arm(1, "after");
      const again = thrown(kit.execute({ intent_id }));
      await stalled;
      slow.finish();
      await first;
      release();
      assert.match((await again).message, /already (used|executed)/, name);
      assert.equal(slow.sends(), 1, name);
    });
  }
});
