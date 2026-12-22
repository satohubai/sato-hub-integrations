// Slice 4: a durable request id. The same request_id with the same terms gives back the stored
// state, at whatever stage it reached, and never sends again; changed terms are a conflict.
//
// `prepare` is called through an untyped helper on purpose: this file compiles against a kit
// without request ids too, so it fails there on behaviour and not on types.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createKit } from "../src/kit.js";
import type { SatoPolicy } from "../src/spec/index.js";
import type { IntentStore, Kit, PrepareAction, Signer } from "../src/types.js";
import { SignerNotSentError } from "../src/signers/shared.js";
import { SECRET, T0, descriptor, okSim, rpc, tx } from "./kit-fixtures.js";
import { STORE_KINDS, TTL_MS, TX_HASH, capped, inTemp, stubSigner, thrown } from "./spend-fixtures.js";
import type { Stores } from "./spend-fixtures.js";

const PAYEE = "0x000000000000000000000000000000000000dEaD";
const OTHER = "0x000000000000000000000000000000000000bEEF";
const PAY = { amount: "60", to: PAYEE, asset: "USDC", chain: "base-sepolia" };
const RID = "019b4c1e-7d2a-7c3e-9a51-5f0c8f6b2d10";

type Built = { count: number; fail?: boolean; hold?: () => Promise<void> };
function payAction(id: string, built: Built): PrepareAction<typeof PAY> {
  return {
    descriptor: descriptor(id, ["sign", "broadcast"], "Pay"),
    async build(input) {
      built.count += 1;
      if (built.fail) throw new Error("rpc down");
      const usd = Number(input.amount);
      if (built.hold) await built.hold();
      return {
        params: { ...input },
        unsigned: { ...tx, ...(input.chain === "base" ? { chain: "base", chain_id: 8453 } : {}), to: input.to as `0x${string}`, value: input.amount },
        facts: { action: id, chain: "base-sepolia", network: "fork", usd_value: usd, usd_spent_today: 0 },
        summary: `Pay ${input.amount}`, fee_disclosure: null,
      };
    },
  };
}

type Opts = { signer?: Signer; clock?: () => number; built?: Built; policy?: SatoPolicy; secret?: Uint8Array };
function payKit(stores: Stores, o: Opts = {}): Kit {
  const built = o.built ?? { count: 0 };
  return createKit({
    policy: o.policy ?? capped, rpc, secret: o.secret ?? SECRET, clock: o.clock ?? (() => T0), signer: o.signer ?? stubSigner([]),
    actions: [payAction("test.pay", built), payAction("test.refund", built)], simulate: async () => okSim, ...stores,
    fetch: (async () => { throw new Error("no network in tests"); }) as typeof fetch,
  });
}

type Req = { request_id: string; replayed: boolean; state: string; durable: boolean; receipt: { status: string; tx_hash: string | null } | null };
type Res = { intent_id: string; policy: { ok: boolean }; request?: Req };
const prep = (kit: Kit, input: unknown, opts: unknown = { request_id: RID }, action = "test.pay"): Promise<Res> =>
  (kit.prepare as (...a: unknown[]) => Promise<Res>)(action, input, opts);

/** prepare as a caller without a request id calls it: two arguments. */
const plain = (kit: Kit, input: unknown): Promise<Res> => kit.prepare("test.pay", input);

const REQUEST_STORES = ["file store", "memory store"] as const;
const each = (name: string, fn: (stores: Stores, dir: string) => Promise<void>) => {
  for (const kind of REQUEST_STORES) test(`${name} (${kind})`, () => inTemp((dir) => fn(STORE_KINDS[kind]!(dir), dir)));
};
const requestFiles = async (dir: string) => (await readdir(join(dir, "intents", "requests"))).map((f) => join(dir, "intents", "requests", f));

// ── same id, same terms ──────────────────────────────────────────────────────

each("same request_id and terms: the stored intent comes back and only one send happens", async (stores) => {
  const sent: string[] = [];
  const kit = payKit(stores, { signer: stubSigner(sent) });
  const a = await prep(kit, PAY);
  const b = await prep(kit, { chain: PAY.chain, asset: PAY.asset, to: PAY.to.toLowerCase(), amount: PAY.amount }); // key order and address case are not terms
  assert.equal(b.intent_id, a.intent_id);
  assert.deepEqual([a.request?.state, a.request?.replayed, b.request?.state, b.request?.replayed], ["prepared", false, "prepared", true]);
  await kit.execute({ intent_id: a.intent_id });
  await assert.rejects(kit.execute({ intent_id: b.intent_id }), /already used/);
  const c = await prep(kit, PAY);
  assert.equal(c.intent_id, a.intent_id);
  assert.equal(c.request?.state, "executed");
  assert.equal(c.request?.receipt?.tx_hash, TX_HASH);
  await assert.rejects(kit.execute({ intent_id: c.intent_id }), /already used/);
  assert.equal(sent.length, 1);
  assert.equal((await stores.receipts.read()).filter((r) => r.status === "prepared").length, 1);
});

test("after a restart the same request gives back the executed intent and never sends again", () => inTemp(async (dir) => {
  const sent: string[] = [];
  const open = () => payKit(STORE_KINDS["file store"]!(dir), { signer: stubSigner(sent) });
  const a = await prep(open(), PAY);
  await open().execute({ intent_id: a.intent_id });
  const again = open();
  const b = await prep(again, PAY);
  assert.deepEqual([b.intent_id, b.request?.state, b.request?.receipt?.tx_hash], [a.intent_id, "executed", TX_HASH]);
  await assert.rejects(again.execute({ intent_id: b.intent_id }), /already used/);
  assert.equal(sent.length, 1);
}));

each("a replay does not build again, so it works while the build would fail", async (stores) => {
  const built: Built = { count: 0 };
  const kit = payKit(stores, { built });
  const a = await prep(kit, PAY);
  built.fail = true;
  assert.equal((await prep(kit, PAY)).intent_id, a.intent_id);
  assert.equal(built.count, 1);
});

each("a build that fails stores nothing: the same request_id can be tried again", async (stores) => {
  const built: Built = { count: 0, fail: true };
  const kit = payKit(stores, { built });
  await assert.rejects(prep(kit, PAY), /rpc down/);
  built.fail = false;
  const a = await prep(kit, PAY);
  assert.deepEqual([a.request?.state, a.request?.replayed], ["prepared", false]);
});

each("an uncertain send comes back as uncertain and is not sent again", async (stores) => {
  const sent: string[] = [];
  const signer = stubSigner(sent, { async sendTransaction() { sent.push("evm_tx"); throw new Error("timeout"); } });
  const kit = payKit(stores, { signer });
  const a = await prep(kit, PAY);
  await assert.rejects(kit.execute({ intent_id: a.intent_id }), /may have been sent/);
  for (const k of [kit, payKit(stores, { signer })]) {
    const b = await prep(k, PAY);
    assert.deepEqual([b.intent_id, b.request?.state, b.request?.receipt?.status], [a.intent_id, "uncertain", "failed"]);
    await assert.rejects(k.execute({ intent_id: b.intent_id }), /already used/);
  }
  assert.equal(sent.length, 1);
});

each("while the payload is at the signer the state is in_flight here and uncertain to another kit", async (stores) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let reached!: () => void;
  const atSigner = new Promise<void>((r) => { reached = r; });
  const signer = stubSigner([], { async sendTransaction() { reached(); await gate; return { tx_hash: TX_HASH as `0x${string}` }; } });
  const kit = payKit(stores, { signer });
  const a = await prep(kit, PAY);
  const run = kit.execute({ intent_id: a.intent_id });
  await atSigner;
  const here = await prep(kit, PAY);
  const there = await prep(payKit(stores), PAY);
  const moved = await prep(payKit(stores, { policy: MAINNET }), PAY); // the policy moved while it was at the signer
  release();
  await run;
  assert.deepEqual([here.intent_id, here.request?.state, here.request?.receipt], [a.intent_id, "in_flight", null]);
  assert.deepEqual([there.intent_id, there.request?.state, there.request?.receipt], [a.intent_id, "uncertain", null]);
  assert.deepEqual([moved.intent_id, moved.request?.state], [a.intent_id, "uncertain"]);
  assert.equal((await prep(kit, PAY)).request?.state, "executed");
});

each("a send whose receipt could not be written is uncertain, never prepared", async (stores) => {
  let broken = false;
  const receipts = { ...stores.receipts, append: async (d: never) => { if (broken) throw new Error("disk full"); return stores.receipts.append(d); } };
  const kit = payKit({ ...stores, receipts } as Stores);
  const a = await prep(kit, PAY);
  broken = true;
  await assert.rejects(kit.execute({ intent_id: a.intent_id }), /was sent/);
  assert.equal((await prep(kit, PAY)).request?.state, "uncertain");
  assert.equal((await prep(payKit(stores), PAY)).request?.state, "uncertain");
});

each("a declined send comes back as not_sent, and still needs a new request_id", async (stores) => {
  const kit = payKit(stores, { signer: stubSigner([], { async sendTransaction() { throw new SignerNotSentError("declined"); } }) });
  const a = await prep(kit, PAY);
  await assert.rejects(kit.execute({ intent_id: a.intent_id }), /declined/);
  const b = await prep(kit, PAY);
  assert.deepEqual([b.intent_id, b.request?.state, b.request?.receipt?.status], [a.intent_id, "not_sent", "refused"]);
  assert.notEqual((await prep(kit, PAY, { request_id: "second" })).intent_id, a.intent_id);
});

each("an expired intent comes back as expired: no new intent under the same request_id", async (stores) => {
  let now = T0;
  const sent: string[] = [];
  const kit = payKit(stores, { clock: () => now, signer: stubSigner(sent) });
  const a = await prep(kit, PAY);
  now = T0 + TTL_MS;
  const b = await prep(kit, PAY);
  assert.deepEqual([b.intent_id, b.request?.state], [a.intent_id, "expired"]);
  await assert.rejects(kit.execute({ intent_id: b.intent_id }), /expired/);
  const c = await prep(kit, PAY);
  assert.deepEqual([c.intent_id, c.request?.state, c.request?.receipt?.status], [a.intent_id, "expired", "expired"]);
  assert.equal(sent.length, 0);
});

each("an intent sent before its expiry stays executed after it", async (stores) => {
  let now = T0;
  const kit = payKit(stores, { clock: () => now });
  const a = await prep(kit, PAY);
  await kit.execute({ intent_id: a.intent_id });
  now = T0 + 3 * 86_400_000;
  assert.equal((await prep(kit, PAY)).request?.state, "executed");
});

each("an intent the policy refused comes back refused, also under a looser policy", async (stores) => {
  const over = { ...PAY, amount: "101" };
  const a = await prep(payKit(stores), over);
  assert.deepEqual([a.policy.ok, a.request?.state], [false, "refused"]);
  const b = await prep(payKit(stores, { policy: { ...capped, max_usd_per_day: 1000 } }), over);
  assert.deepEqual([b.intent_id, b.policy.ok, b.request?.state], [a.intent_id, false, "refused"]);
});

// ── two calls at the same moment ─────────────────────────────────────────────

for (const kits of [1, 2]) {
  each(`two calls at the same moment give one intent and one send (${kits} kit${kits > 1 ? "s" : ""})`, async (stores, dir) => {
    const sent: string[] = [];
    let waiting = 0;
    let go!: () => void;
    const both = new Promise<void>((r) => { go = r; });
    // Both calls are past the first look-up before either may finish its build.
    const built: Built = { count: 0, hold: async () => { if (++waiting === 2) go(); await both; } };
    const signer = stubSigner(sent);
    const first = payKit(stores, { built, signer });
    // On disk the second kit opens its own stores, as another process would.
    const own = stores.intents.durable === false ? stores : STORE_KINDS["file store"]!(dir);
    const second = kits === 2 ? payKit(own, { built, signer }) : first;
    const [a, b] = await Promise.all([prep(first, PAY), prep(second, PAY)]);
    assert.equal(built.count, 2);
    assert.equal(a.intent_id, b.intent_id);
    assert.deepEqual([a.request?.replayed, b.request?.replayed].sort(), [false, true]);
    const runs = await Promise.allSettled([first.execute({ intent_id: a.intent_id }), second.execute({ intent_id: b.intent_id })]);
    assert.deepEqual(runs.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(sent.length, 1);
    assert.equal((await stores.receipts.read()).filter((r) => r.status === "prepared").length, 1);
  });
}

test("two kits on a store without withLock(): the claim alone decides, and only the winner's intent can run", async () => {
  const base = STORE_KINDS["memory store"]!("");
  const { withLock: _none, ...intents } = base.intents;
  void _none;
  const sent: string[] = [];
  let waiting = 0;
  let go!: () => void;
  const both = new Promise<void>((r) => { go = r; });
  const puts: string[] = [];
  // Hold both after put(), so both have an intent and neither has the claim.
  const store: IntentStore = { ...intents, async put(r) { await intents.put(r); puts.push(r.intent.intent_id); if (++waiting === 2) go(); await both; } };
  const kits = [0, 1].map(() => payKit({ ...base, intents: store }, { signer: stubSigner(sent) }));
  const [a, b] = await Promise.all(kits.map((k) => prep(k, PAY)));
  assert.equal(a!.intent_id, b!.intent_id);
  const loser = puts.find((id) => id !== a!.intent_id)!;
  await assert.rejects(kits[0]!.execute({ intent_id: loser }), /request/);
  await kits[1]!.execute({ intent_id: a!.intent_id });
  assert.equal(sent.length, 1);
});

test("an intent whose prepare stopped before the claim never runs, and the request_id can be tried again", async () => {
  const base = STORE_KINDS["memory store"]!("");
  const sent: string[] = [];
  let stop = true;
  const claimRequest = (r: unknown) => {
    if (stop) throw new Error("disk full");
    return (base.intents as unknown as { claimRequest(r: unknown): Promise<unknown> }).claimRequest(r);
  };
  const kit = payKit({ ...base, intents: { ...base.intents, claimRequest } as IntentStore }, { signer: stubSigner(sent) });
  await assert.rejects(prep(kit, PAY), /disk full/);
  stop = false;
  const [left] = await base.receipts.read();
  const a = await prep(kit, PAY);
  assert.notEqual(a.intent_id, left!.intent_id);
  await assert.rejects(kit.execute({ intent_id: left!.intent_id }), /names intent/);
  await kit.execute({ intent_id: a.intent_id });
  assert.equal(sent.length, 1);
});

test("an execute that takes the intent while its state is read is not reported as prepared", async () => {
  const base = STORE_KINDS["memory store"]!("");
  let during: (() => Promise<unknown>) | null = null;
  const receipts = { ...base.receipts, read: async () => { const log = await base.receipts.read(); const d = during; during = null; await d?.(); return log; } };
  const reader = payKit({ ...base, receipts });
  const a = await prep(reader, PAY);
  during = () => payKit(base).execute({ intent_id: a.intent_id });
  assert.equal((await prep(reader, PAY)).request?.state, "executed");
});

test("processes that claim one request_id at the same moment all get the same record", () => inTemp(async (dir) => {
  const mod = new URL("../src/intent/store.js", import.meta.url).href;
  const code = `import(${JSON.stringify(mod)}).then(async ({ fileIntentStore }) => {
    const wait = Number(process.argv[3]) - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const r = await fileIntentStore(process.argv[1]).claimRequest({ request_id: "one", intent_id: process.argv[2], terms_digest: "d" });
    process.stdout.write(r.intent_id);
  })`;
  const at = String(Date.now() + 700);
  const out = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => promisify(execFile)(process.execPath, ["-e", code, dir, `intent-${n}`, at])));
  assert.equal(new Set(out.map((o) => o.stdout)).size, 1);
  assert.match(out[0]!.stdout, /^intent-[1-6]$/);
  assert.equal((await readdir(join(dir, "requests"))).length, 1);
}));

// ── same id, changed terms ───────────────────────────────────────────────────

const CHANGES: Record<string, { input?: Partial<typeof PAY>; action?: string; policy?: SatoPolicy }> = {
  amount: { input: { amount: "61" } },
  payee: { input: { to: OTHER } },
  asset: { input: { asset: "WETH" } },
  "network (the chain asked for)": { input: { chain: "base" } },
  "network (the policy's)": { policy: { ...capped, network: "testnet" } as SatoPolicy },
  action: { action: "test.refund" },
};
for (const [name, c] of Object.entries(CHANGES)) {
  each(`changed ${name}: idempotency_conflict, nothing built, stored or signed`, async (stores) => {
    const built: Built = { count: 0 };
    const sent: string[] = [];
    const a = await prep(payKit(stores, { built, signer: stubSigner(sent) }), PAY);
    const before = (await stores.receipts.read()).length;
    const kit = payKit(stores, { built, signer: stubSigner(sent), policy: c.policy });
    const e = await thrown<{ code: string; request_id: string; intent_id: string }>(prep(kit, { ...PAY, ...c.input }, { request_id: RID }, c.action));
    assert.deepEqual([e.code, e.request_id, e.intent_id], ["idempotency_conflict", RID, a.intent_id]);
    assert.deepEqual([built.count, sent.length, (await stores.receipts.read()).length], [1, 0, before]);
  });
}

const MAINNET = { ...capped, network: "mainnet" } as SatoPolicy;

each("the policy moved from fork to mainnet: a request never sent is a conflict that asks for a new request_id", async (stores) => {
  let now = T0;
  const clock = () => now;
  const a = await prep(payKit(stores, { clock }), PAY);
  const moved = payKit(stores, { policy: MAINNET, clock });
  for (const when of ["unused", "expired"]) {
    const e = await thrown<{ code: string; intent_id: string }>(prep(moved, PAY));
    assert.deepEqual([e.code, e.intent_id], ["idempotency_conflict", a.intent_id], when);
    assert.match(e.message, /fork.*mainnet.*new request_id/, when);
    assert.doesNotMatch(e.message, /prepare (it )?again|prepare a new intent/, when);
    now = T0 + TTL_MS;
  }
  const b = await prep(moved, PAY, { request_id: "after-the-move" });
  assert.deepEqual([b.request?.state, b.request?.replayed], ["prepared", false]);
});

each("the policy moved after the send: executed and uncertain come back as they stand, and nothing is sent again", async (stores) => {
  for (const [rid, fail, state] of [["one", false, "executed"], ["two", true, "uncertain"]] as const) {
    const sent: string[] = [];
    const signer = stubSigner(sent, { async sendTransaction() { sent.push("evm_tx"); if (fail) throw new Error("timeout"); return { tx_hash: TX_HASH }; } });
    const small = { ...PAY, amount: "10" };
    const a = await prep(payKit(stores, { signer }), small, { request_id: rid });
    await payKit(stores, { signer }).execute({ intent_id: a.intent_id }).catch(() => undefined);
    const moved = payKit(stores, { signer, policy: MAINNET });
    const b = await prep(moved, small, { request_id: rid });
    assert.deepEqual([b.intent_id, b.request?.state, b.request?.replayed], [a.intent_id, state, true]);
    await assert.rejects(moved.execute({ intent_id: b.intent_id }), /already used/);
    assert.equal((await thrown<{ code: string }>(prep(moved, PAY, { request_id: rid }))).code, "idempotency_conflict"); // another amount as well
    assert.equal(sent.length, 1);
  }
});

test("a mainnet payment refused at execute under fork, after the move to mainnet: conflict, then one send under a new request_id", () => inTemp(async (dir) => {
  const stores = STORE_KINDS["file store"]!(dir);
  const sent: string[] = [];
  const signer = stubSigner(sent, { testOnly: false });
  const pay = { ...PAY, chain: "base" };
  const fork = payKit(stores, { signer });
  const main = payKit(stores, { signer, policy: MAINNET });
  const old = await prep(fork, pay);
  await assert.rejects(fork.execute({ intent_id: old.intent_id }), /network_mainnet_not_enabled/);
  assert.equal((await prep(fork, pay)).request?.state, "prepared"); // the refusal left it unused
  const e = await thrown<{ code: string }>(prep(main, pay));
  assert.equal(e.code, "idempotency_conflict");
  assert.match(e.message, /fork.*mainnet.*new request_id/);
  const next = await prep(main, pay, { request_id: "second" });
  assert.equal((next as unknown as { policy_network: string }).policy_network, "mainnet");
  await main.execute({ intent_id: next.intent_id });
  // And back to fork: the sent one still comes back as sent, with the network it was prepared under.
  const back = await prep(fork, pay, { request_id: "second" });
  assert.deepEqual([back.intent_id, back.request?.state, (back as unknown as { policy_network: string }).policy_network], [next.intent_id, "executed", "mainnet"]);
  assert.equal(sent.length, 1);
}));

each("changed terms are a conflict after the send too", async (stores) => {
  const kit = payKit(stores);
  await kit.execute({ intent_id: (await prep(kit, PAY)).intent_id });
  assert.equal((await thrown<{ code: string }>(prep(kit, { ...PAY, amount: "1" }))).code, "idempotency_conflict");
});

each("two calls at the same moment with different amounts: one intent, one conflict", async (stores) => {
  const kit = payKit(stores);
  const out = await Promise.allSettled([prep(kit, PAY), prep(kit, { ...PAY, amount: "1" })]);
  const lost = out.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.deepEqual(lost.map((r) => (r.reason as { code: string }).code), ["idempotency_conflict"]);
});

test("the terms are read when prepare is called: changing the object afterwards changes nothing", async () => {
  const kit = payKit(STORE_KINDS["memory store"]!(""));
  const input = { ...PAY };
  const p = prep(kit, input);
  input.amount = "1";
  const a = await p;
  assert.equal((a as unknown as { unsigned: { value: string } }).unsigned.value, "60");
  assert.equal((await prep(kit, PAY)).intent_id, a.intent_id);
});

// ── records that cannot be relied on ─────────────────────────────────────────

test("an unreadable request record is an error, never 'no earlier request'", async () => {
  const breaks: Record<string, (f: string) => Promise<void>> = {
    empty: (f) => writeFile(f, ""),
    "half written": (f) => writeFile(f, '{"request_id":"'),
    "a JSON null": (f) => writeFile(f, "null"),
    "an empty object": (f) => writeFile(f, "{}"),
    "another request's": async (f) => writeFile(f, JSON.stringify({ ...JSON.parse(await readFile(f, "utf8")), request_id: "other" })),
    "an edited digest": async (f) => writeFile(f, JSON.stringify({ ...JSON.parse(await readFile(f, "utf8")), terms_digest: `sha256:${"0".repeat(64)}` })),
    "an edited intent_id": async (f) => writeFile(f, JSON.stringify({ ...JSON.parse(await readFile(f, "utf8")), intent_id: `si_${"A".repeat(43)}` })),
    "a directory": async (f) => { await rm(f); await mkdir(f); },
    "a dangling link": async (f) => { await rm(f); await symlink("/nonexistent/sato", f); },
  };
  for (const [name, damage] of Object.entries(breaks)) {
    await inTemp(async (dir) => {
      const sent: string[] = [];
      const kit = payKit(STORE_KINDS["file store"]!(dir), { signer: stubSigner(sent) });
      const a = await prep(kit, PAY);
      const [file] = await requestFiles(dir);
      await damage(file!);
      const e = await thrown<{ code?: string }>(prep(kit, PAY));
      assert.match(e.message, /request/, name);
      assert.notEqual(e.code, "idempotency_conflict", name);
      await assert.rejects(kit.execute({ intent_id: a.intent_id }), /request/, name);
      assert.equal(sent.length, 0, name);
    });
  }
});

test("a request record swapped for another request's is refused", () => inTemp(async (dir) => {
  const kit = payKit(STORE_KINDS["file store"]!(dir));
  await prep(kit, PAY);
  const [mine] = await requestFiles(dir);
  const b = await prep(kit, PAY, { request_id: "other" });
  const rec = JSON.parse(await readFile(mine!, "utf8")) as object;
  await writeFile(mine!, JSON.stringify({ ...rec, intent_id: b.intent_id }));
  await assert.rejects(prep(kit, PAY), /request/);
}));

test("a request whose intent file is missing, edited, or bound with another secret is refused", async () => {
  const cases: Record<string, (dir: string, id: string) => Promise<Uint8Array | undefined>> = {
    missing: async (dir, id) => { await rm(join(dir, "intents", `${id}.json`)); return undefined; },
    edited: async (dir, id) => {
      const f = join(dir, "intents", `${id}.json`);
      await writeFile(f, (await readFile(f, "utf8")).replaceAll('"value":"60"', '"value":"61"'));
      return undefined;
    },
    "another secret": async () => new Uint8Array(32).fill(9),
  };
  for (const [name, damage] of Object.entries(cases)) {
    await inTemp(async (dir) => {
      const stores = STORE_KINDS["file store"]!(dir);
      const a = await prep(payKit(stores), PAY);
      const secret = await damage(dir, a.intent_id);
      const built: Built = { count: 0 };
      const e = await thrown(prep(payKit(stores, { secret, built }), PAY));
      assert.match(e.message, /request_id/, name);
      assert.equal(built.count, 0, name);
    });
  }
});

// ── stores that cannot keep ids ──────────────────────────────────────────────

test("a store without the request methods refuses a request_id by name, before anything is built", async () => {
  const built: Built = { count: 0 };
  const kit = payKit(STORE_KINDS["store without consumed()"]!(""), { built });
  await assert.rejects(prep(kit, PAY), /claimRequest/);
  assert.equal(built.count, 0);
  assert.equal((await plain(kit, PAY)).policy.ok, true);
});

test("an in-memory store refuses a request_id for a signer that can move real funds, and says durable: false otherwise", async () => {
  const mem = STORE_KINDS["memory store"]!("");
  await assert.rejects(prep(payKit(mem, { signer: stubSigner([], { testOnly: false }) }), PAY), /in memory/);
  assert.equal((await prep(payKit(mem), PAY)).request?.durable, false);
  await inTemp(async (dir) => {
    const kit = payKit(STORE_KINDS["file store"]!(dir), { signer: stubSigner([], { testOnly: false }) });
    assert.equal((await prep(kit, PAY)).request?.durable, true);
  });
});

test("the request file is private, named by a hash, and holds no terms", () => inTemp(async (dir) => {
  await prep(payKit(STORE_KINDS["file store"]!(dir)), PAY, { request_id: "Invoice:42" });
  const files = await requestFiles(dir);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /\/[0-9a-f]{64}\.json$/);
  assert.equal((await stat(files[0]!)).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(files[0]!, "utf8")) as object).sort(), ["intent_id", "request_id", "terms_digest"]);
}));

// ── the argument itself ──────────────────────────────────────────────────────

test("an option that would silently lose the request id is refused", async () => {
  const built: Built = { count: 0 };
  const kit = payKit(STORE_KINDS["memory store"]!(""), { built });
  for (const o of [{ request_id: undefined }, { request_id: "" }, { request_id: 7 }, { request_id: "a b" }, { request_id: "../x" }, { request_id: "x".repeat(129) }, { requestId: RID }, RID]) {
    await assert.rejects(prep(kit, PAY, o), /request_id/, JSON.stringify(o));
  }
  assert.equal(built.count, 0);
});

test("terms JSON cannot carry are refused, not digested as something else", async () => {
  const kit = payKit(STORE_KINDS["memory store"]!(""));
  for (const v of [new Date(T0), new Map([["a", 1]]), new (class Terms { a = 1; })(), 1n, Number.NaN]) await assert.rejects(prep(kit, { ...PAY, extra: v }), /request_id/);
});

each("without a request_id every prepare is a new intent and no request is kept, as before", async (stores, dir) => {
  const kit = payKit(stores);
  const a = await plain(kit, PAY);
  const b = await prep(kit, PAY, {});
  assert.notEqual(a.intent_id, b.intent_id);
  assert.equal("request" in a || "request" in b, false);
  const rec = await stores.intents.get(a.intent_id);
  assert.equal("request" in (rec!.params as object), false);
  if (stores.intents.durable) assert.equal((await readdir(join(dir, "intents"))).includes("requests"), false);
});
