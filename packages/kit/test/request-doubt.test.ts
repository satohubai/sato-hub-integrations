// Slice 4, after its first review. The kit says "nothing was sent" or "use a new request_id" only when
// the old intent was not sent by it AND no execute of it can send that intent afterwards. Everywhere
// else it says that an earlier send cannot be ruled out.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createKit } from "../src/kit.js";
import { SignerNotSentError } from "../src/signers/shared.js";
import type { PrepareAction } from "../src/types.js";
import { T0, okSim, rpc } from "./kit-fixtures.js";
import { MAINNET, PAY, RID, each, payAction, payKit, prep, requestFiles } from "./request-fixtures.js";
import { STORE_KINDS, TTL_MS, TX_HASH, capped, inTemp, spentToday, spendKit, stubSigner, thrown } from "./spend-fixtures.js";
import type { Stores } from "./spend-fixtures.js";

const statuses = async (stores: Stores, id: string) => (await stores.receipts.read()).filter((r) => r.intent_id === id).map((r) => r.status);
const withoutLock = (s: Stores): Stores => { const { withLock: _l, ...intents } = s.intents; void _l; return { ...s, intents }; };
const ASK_FIRST = /cannot be ruled out[\s\S]*check the receipts and the chain before using another request_id/;
const NEW_ID = /prepare a new intent|[Uu]se a new request_id|under a new request_id/;

// ── B1: expired ──────────────────────────────────────────────────────────────

const KINDS: Record<string, (dir: string) => Stores> = {
  "file store": STORE_KINDS["file store"]!,
  "memory store": STORE_KINDS["memory store"]!,
  "store without withLock()": () => withoutLock(STORE_KINDS["memory store"]!("")),
};
for (const [name, open] of Object.entries(KINDS)) {
  test(`B1: once a request reads expired, no execute sends it, also when the clock moves back (${name})`, () => inTemp(async (dir) => {
    const stores = open(dir);
    let now = T0;
    const sent: string[] = [];
    const kits = [0, 1].map(() => payKit(stores, { clock: () => now, signer: stubSigner(sent) }));
    const a = await prep(kits[0]!, PAY);
    now = T0 + TTL_MS;
    const b = await prep(kits[1]!, PAY);
    assert.deepEqual([b.request?.state, b.request?.receipt?.status], ["expired", "expired"]);
    now = T0;
    for (const k of kits) await assert.rejects(k.execute({ intent_id: a.intent_id }), /expired/);
    assert.equal((await prep(kits[0]!, PAY)).request?.state, "expired");
    assert.equal(sent.length, 0);
    assert.deepEqual(await statuses(stores, a.intent_id), ["prepared", "expired"]);
  }));

  test(`B1: a replay that comes after execute's clock check and before its consume never says expired for a send (${name})`, () => inTemp(async (dir) => {
    // Another process, whose clock is already past the expiry. The execute's own is not: it asks again before the signer.
    const { state, sent } = await replayDuringConsume(open(dir), () => T0);
    if (name === "store without withLock()") {
      assert.deepEqual([state, sent], ["expired", 0]); // the replay took it, so the execute could not
    } else {
      assert.equal(sent, 1);
      assert.ok(state === "executed" || state === "uncertain", state);
    }
  }));

  test(`B1: when the intent expires between execute's clock check and the signer, it is not sent, and the replay does not say it was (${name})`, () => inTemp(async (dir) => {
    const { state, sent } = await replayDuringConsume(open(dir), (replayed) => (replayed ? T0 + TTL_MS : T0));
    assert.equal(sent, 0);
    // Taken by the execute, which then refused it; "uncertain" while that receipt is not written yet.
    assert.ok(name === "store without withLock()" ? state === "expired" : state === "not_sent" || state === "uncertain", state);
  }));
}

/** An execute that has read its clock and is about to take the intent, while a replay by a clock past the expiry comes in. */
async function replayDuringConsume(stores: Stores, clock: (replayed: boolean) => number) {
  const log: string[] = [];
  let answer: Promise<Awaited<ReturnType<typeof prep>>> | undefined;
  const other = payKit(stores, { clock: () => T0 + TTL_MS });
  const consume = async (id: string) => {
    if (!answer) {
      answer = prep(other, PAY);
      await Promise.race([answer, new Promise((r) => setTimeout(r, 150))]);
    }
    return stores.intents.consume(id);
  };
  const kit = payKit({ ...stores, intents: { ...stores.intents, consume } }, { clock: () => clock(answer !== undefined), signer: stubSigner(log) });
  const a = await prep(kit, PAY);
  await kit.execute({ intent_id: a.intent_id }).catch(() => undefined);
  return { state: (await answer!).request?.state, sent: log.length };
}

test("B1: the answer waits for another process's reserve step (file store)", () => inTemp(async (dir) => {
  const stores = STORE_KINDS["file store"]!(dir);
  const url = (p: string) => JSON.stringify(new URL(p, import.meta.url).href);
  // The other process asks for the same request, by its own clock after the expiry.
  const code = `Promise.all([import(${url("./request-fixtures.js")}), import(${url("./spend-fixtures.js")})]).then(async ([r, s]) => {
    const kit = r.payKit(s.STORE_KINDS["file store"](process.argv[1]), { clock: () => ${T0 + TTL_MS} });
    process.stdout.write((await r.prep(kit, r.PAY)).request.state);
  })`;
  let child: Promise<{ stdout: string }> | undefined;
  const sent: string[] = [];
  const consume = async (id: string) => {
    child = promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, dir]);
    await Promise.race([child, new Promise((r) => setTimeout(r, 1500))]);
    return stores.intents.consume(id);
  };
  const kit = payKit({ ...stores, intents: { ...stores.intents, consume } }, { signer: stubSigner(sent) });
  const a = await prep(kit, PAY);
  await kit.execute({ intent_id: a.intent_id });
  assert.equal(sent.length, 1);
  assert.match((await child!).stdout, /executed|uncertain/);
}));

test("B1: a store without withLock() whose intent was taken meanwhile answers uncertain, not expired", async () => {
  const stores = withoutLock(STORE_KINDS["memory store"]!(""));
  let now = T0;
  // Another kit takes the intent just before this one can.
  const consume = async (id: string) => { await stores.intents.consume(id); return null; };
  const kit = payKit({ ...stores, intents: { ...stores.intents, consume } }, { clock: () => now });
  await prep(kit, PAY);
  now = T0 + TTL_MS;
  const b = await prep(kit, PAY);
  assert.deepEqual([b.request?.state, b.request?.receipt], ["uncertain", null]);
});

each("B1: an expiry that cannot be recorded is an error, not 'expired', and is uncertain afterwards", async (stores) => {
  let now = T0;
  let broken = false;
  const receipts = { ...stores.receipts, append: async (d: never) => { if (broken) throw new Error("disk full"); return stores.receipts.append(d); } };
  const kit = payKit({ ...stores, receipts } as Stores, { clock: () => now });
  await prep(kit, PAY);
  now = T0 + TTL_MS;
  broken = true;
  const e = await thrown(prep(kit, PAY));
  assert.match(e.message, /disk full/);
  assert.match(e.message, ASK_FIRST);
  broken = false;
  assert.notEqual((await prep(kit, PAY)).request?.state, "prepared");
});

each("B1: an expired request does not use up the daily total", async (stores) => {
  let now = T0;
  const kit = payKit(stores, { clock: () => now });
  await prep(kit, PAY);
  now = T0 + TTL_MS;
  assert.equal((await prep(kit, PAY)).request?.state, "expired");
  assert.equal(await spentToday(spendKit(stores, stubSigner([]), { clock: () => now })), 0);
});

// ── B2: the policy's network moved ───────────────────────────────────────────

each("B2: a conflict over the policy's network retires the old intent: no kit executes it afterwards", async (stores) => {
  const sent: string[] = [];
  const fork = payKit(stores, { signer: stubSigner(sent) });
  const main = payKit(stores, { signer: stubSigner(sent), policy: MAINNET });
  const old = await prep(fork, PAY);
  const e = await thrown<{ code: string; state: string }>(prep(main, PAY));
  assert.deepEqual([e.code, e.state], ["idempotency_conflict", "not_sent"]);
  for (const k of [main, fork]) await assert.rejects(k.execute({ intent_id: old.intent_id }), /already used/);
  assert.equal(sent.length, 0);
  assert.deepEqual(await statuses(stores, old.intent_id), ["prepared", "refused"]);
  assert.equal((await prep(fork, PAY)).request?.state, "not_sent"); // and back under fork it stays retired
  assert.equal(await spentToday(spendKit(stores, stubSigner([]))), 0);
});

test("B2: an old intent that cannot be retired because something took it comes back as it stands", async () => {
  const stores = STORE_KINDS["memory store"]!("");
  const old = await prep(payKit(stores), PAY);
  const consume = async (id: string) => { await stores.intents.consume(id); return null; };
  const b = await prep(payKit({ ...stores, intents: { ...stores.intents, consume } }, { policy: MAINNET }), PAY);
  assert.deepEqual([b.intent_id, b.request?.state], [old.intent_id, "uncertain"]);
});

each("B2: if the retirement cannot be recorded, the error does not offer a new request_id", async (stores) => {
  await prep(payKit(stores), PAY);
  const receipts = { ...stores.receipts, append: async () => { throw new Error("disk full"); } };
  const e = await thrown(prep(payKit({ ...stores, receipts } as Stores, { policy: MAINNET }), PAY));
  assert.match(e.message, ASK_FIRST);
  assert.equal((await prep(payKit(stores, { policy: MAINNET }), PAY)).request?.state, "uncertain");
});

// ── B3: x402, which execute could not track before (x402-pay.test.ts has the rest) ──

each("B3: a request_id works for an x402 payment, as for any other action", async (stores) => {
  const act = payAction("test.pay", { count: 0 });
  const x402: PrepareAction<typeof PAY> = {
    ...act,
    async build(input, ctx) {
      return { ...(await act.build(input, ctx)), unsigned: { kind: "x402_payment", network: "base-sepolia", resource: "https://api.example/paid", pay_to: PAY.to as `0x${string}`, asset: PAY.to as `0x${string}`, amount: "10000" } };
    },
  };
  const kit = createKit({ policy: capped, rpc, secret: new Uint8Array(32).fill(1), clock: () => T0, signer: stubSigner([]), actions: [x402], simulate: async () => okSim, ...stores });
  const first = await prep(kit, PAY);
  const again = await prep(kit, PAY);
  assert.deepEqual([again.intent_id, again.request?.state, again.request?.replayed], [first.intent_id, "prepared", true]);
  assert.equal((await thrown(prep(kit, { ...PAY, amount: "61" }))).name, "IdempotencyConflictError");
  assert.equal((await stores.receipts.read()).length, 1);
});

// ── B4: a replay that cannot say what became of the intent ───────────────────

const DOUBTS: Record<string, (dir: string, id: string) => Promise<Uint8Array | undefined>> = {
  "its intent file is gone after it was taken, and no outcome was recorded": async (dir, id) => {
    await STORE_KINDS["file store"]!(dir).intents.consume(id);
    await rm(join(dir, "intents", `${id}.consumed.json`));
    return undefined;
  },
  "the intent_id in its record was edited": async (dir) => {
    const [f] = await requestFiles(dir);
    await writeFile(f!, JSON.stringify({ ...JSON.parse(await readFile(f!, "utf8")), intent_id: `si_${"A".repeat(43)}` }));
    return undefined;
  },
  "the kit has another intent secret": async () => new Uint8Array(32).fill(9),
  "its intent file is {}": async (dir, id) => { await writeFile(join(dir, "intents", `${id}.json`), "{}"); return undefined; },
  "its intent file is cut short": async (dir, id) => { await writeFile(join(dir, "intents", `${id}.json`), '{"intent":'); return undefined; },
};
for (const [name, damage] of Object.entries(DOUBTS)) {
  test(`B4: ${name}: the kit says a send cannot be ruled out and offers no new id`, () => inTemp(async (dir) => {
    const stores = STORE_KINDS["file store"]!(dir);
    const a = await prep(payKit(stores), PAY);
    const secret = await damage(dir, a.intent_id);
    const kit = payKit(stores, { secret });
    const e = await thrown(prep(kit, PAY));
    assert.match(e.message, new RegExp(`request_id ${RID} was used before`));
    assert.match(e.message, ASK_FIRST);
    assert.doesNotMatch(e.message, NEW_ID);
    assert.doesNotMatch((await thrown(kit.execute({ intent_id: a.intent_id }))).message, NEW_ID);
  }));
}

test("B4: a send that is on record is named in that error", () => inTemp(async (dir) => {
  const stores = STORE_KINDS["file store"]!(dir);
  const kit = payKit(stores);
  const a = await prep(kit, PAY);
  await kit.execute({ intent_id: a.intent_id });
  await rm(join(dir, "intents", `${a.intent_id}.consumed.json`));
  const e = await thrown(prep(kit, PAY));
  assert.match(e.message, new RegExp(`its receipt says executed \\(${TX_HASH}\\)`, "i"));
  assert.doesNotMatch(e.message, NEW_ID);
}));

// ── N1, N2, N6 ───────────────────────────────────────────────────────────────

each("N1: a conflict over other terms carries the earlier intent's state and warns a retry off a new id", async (stores) => {
  const kit = payKit(stores);
  const a = await prep(kit, PAY);
  const conflict = async () => {
    const e = await thrown<{ code: string; state: string }>(prep(kit, { ...PAY, amount: "61" }));
    assert.equal(e.code, "idempotency_conflict");
    assert.match(e.message, /if this is a retry of the same payment, do not use a new id/i);
    assert.match(e.message, new RegExp(`"${e.state}"`));
    return e.state;
  };
  assert.equal(await conflict(), "prepared");
  await kit.execute({ intent_id: a.intent_id });
  assert.equal(await conflict(), "executed");
});

test("N2: a durable store with the random per-process secret refuses a request_id by name; memory accepts it", () => inTemp(async (dir) => {
  const built = { count: 0 };
  const open = (stores: Stores) =>
    createKit({ policy: capped, rpc, clock: () => T0, signer: stubSigner([]), actions: [payAction("test.pay", built)], simulate: async () => okSim, ...stores });
  const kit = open(STORE_KINDS["file store"]!(dir));
  const e = await thrown(prep(kit, PAY));
  assert.match(e.message, /request_id[\s\S]*`secret`[\s\S]*loadOrCreateIntentSecret/);
  assert.equal(built.count, 0);
  assert.equal((await kit.prepare("test.pay", PAY)).policy.ok, true);
  assert.equal((await prep(open(STORE_KINDS["memory store"]!("")), PAY)).request?.state, "prepared");
}));

test("N6: an intent file that is not an intent is refused by name at execute", () => inTemp(async (dir) => {
  const kit = payKit(STORE_KINDS["file store"]!(dir));
  for (const [content, says] of [["{}", /integrity check/], ['{"intent":null}', /integrity check/], ["null", /intent record .* is damaged/], ["", /intent record .* is damaged/]] as const) {
    const a = await kit.prepare("test.pay", { ...PAY, amount: "1" });
    await writeFile(join(dir, "intents", `${a.intent_id}.json`), content);
    await assert.rejects(kit.execute({ intent_id: a.intent_id }), says, content);
    await rm(join(dir, "intents", `${a.intent_id}.json`));
  }
}));

// ── After the second review ──────────────────────────────────────────────────

/** A power cut where the directory could not be synced: the "used" mark (a rename) is gone, the receipt is kept. */
const loseMark = (dir: string, id: string) => rename(join(dir, "intents", `${id}.consumed.json`), join(dir, "intents", `${id}.json`));

const RELEASED: Record<string, (stores: Stores, id: string) => Promise<unknown>> = {
  "a person declined it": (stores, id) =>
    thrown(payKit(stores, { signer: stubSigner([], { async sendTransaction() { throw new SignerNotSentError("declined"); } }) }).execute({ intent_id: id })),
  "it was retired for another policy network": (stores) => thrown(prep(payKit(stores, { policy: MAINNET }), PAY)),
};
for (const [name, release] of Object.entries(RELEASED)) {
  test(`N3: a request answered as not_sent is never sent later, also when its used mark was lost (${name})`, () => inTemp(async (dir) => {
    const stores = STORE_KINDS["file store"]!(dir);
    const sent: string[] = [];
    const kit = payKit(stores, { signer: stubSigner(sent) });
    const a = await prep(kit, PAY);
    await release(stores, a.intent_id);
    assert.equal((await prep(kit, PAY)).request?.state, "not_sent");
    await loseMark(dir, a.intent_id);
    const e = await thrown(kit.execute({ intent_id: a.intent_id }));
    assert.equal(sent.length, 0);
    assert.match(e.message, /its receipt says refused: nothing was sent, and it cannot run/);
    assert.deepEqual(await statuses(stores, a.intent_id), ["prepared", "refused"]);
    assert.equal((await prep(kit, PAY)).request?.state, "not_sent");
  }));
}

each("N3: an intent the policy refused at prepare still names its rules at execute, with a request_id too", async (stores) => {
  const kit = payKit(stores);
  const a = await prep(kit, { ...PAY, amount: "101" });
  const e = await thrown<{ refusals: { rule: string }[] }>(kit.execute({ intent_id: a.intent_id }));
  assert.deepEqual(e.refusals.map((r) => r.rule), ["max_usd_per_day"]);
});

test("N4: an intent its request_id does not name is never told to use a new request_id, also after it expired", () => inTemp(async (dir) => {
  const stores = STORE_KINDS["file store"]!(dir);
  let now = T0;
  const kit = payKit(stores, { clock: () => now });
  const a = await prep(kit, PAY);
  const [file] = await requestFiles(dir);
  const record = JSON.parse(await readFile(file!, "utf8")) as Record<string, unknown>;
  const ORPHANED: [string, () => Promise<void>, RegExp][] = [
    ["names another intent", () => writeFile(file!, JSON.stringify({ ...record, intent_id: `si_${"A".repeat(43)}` })), /names intent si_A/],
    ["is missing", () => rm(file!), /is missing/],
  ];
  for (const at of [T0, T0 + TTL_MS]) {
    for (const [what, orphan, says] of ORPHANED) {
      now = at;
      await writeFile(file!, JSON.stringify(record));
      await orphan();
      const e = await thrown(kit.execute({ intent_id: a.intent_id }));
      assert.match(e.message, says, what);
      assert.match(e.message, ASK_FIRST);
      assert.doesNotMatch(e.message, NEW_ID);
      assert.deepEqual(await statuses(stores, a.intent_id), ["prepared"]); // refused, not retired
    }
  }
  await writeFile(file!, JSON.stringify(record)); // its own record again: expired, as before
  assert.match((await thrown(kit.execute({ intent_id: a.intent_id }))).message, /expired[\s\S]*under a new request_id/);
}));
