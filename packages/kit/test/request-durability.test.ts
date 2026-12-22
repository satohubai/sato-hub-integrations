// Slice 4, B5: what must be on the disk, in which order, before the signer is called. A power cut
// cannot be staged here, so these tests record the kit's sync, rename and link calls instead.
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { relative } from "node:path";
import { test } from "node:test";
import { PAY, payKit, prep } from "./request-fixtures.js";
import { ensureDir } from "../src/intent/durable.js";
import { STORE_KINDS, TX_HASH, inTemp, stubSigner, thrown } from "./spend-fixtures.js";

const err = (code: string) => Object.assign(new Error(`${code}: test`), { code });

/** Runs `fn` with node:fs/promises recording into `log`. `onSync` may throw in place of a sync, `onOpen` in place of an open. */
async function recording(root: string, log: string[], fn: () => Promise<void>, onSync: (path: string) => void = () => {}, onOpen: (path: string) => void = () => {}): Promise<void> {
  const real = { open: fsp.open, rename: fsp.rename, link: fsp.link };
  const name = (p: unknown) => (relative(root, String(p)) || ".").replace(/[^/]*\.tmp$/, "TMP").replace(/si_[\w-]+/, "ID").replace(/[0-9a-f]{64}/, "REQ");
  fsp.open = (async (...a: Parameters<typeof fsp.open>) => {
    onOpen(name(a[0]));
    const h: FileHandle = await real.open(...a);
    const sync = h.sync.bind(h);
    h.sync = async () => { onSync(name(a[0])); await sync(); log.push(`sync ${name(a[0])}`); };
    return h;
  }) as typeof fsp.open;
  fsp.rename = async (from, to) => { await real.rename(from, to); log.push(`rename ${name(from)} ${name(to)}`); };
  fsp.link = async (from, to) => { await real.link(from, to); log.push(`link ${name(from)} ${name(to)}`); };
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    Object.assign(fsp, real);
    syncBuiltinESMExports();
  }
}

/** Every entry of `want` is in `log`, in that order. */
function inOrder(log: string[], want: string[]): void {
  let at = -1;
  for (const w of want) {
    const i = log.indexOf(w, at + 1);
    assert.ok(i > at, `"${w}" is missing or out of order in:\n${log.join("\n")}`);
    at = i;
  }
}

test("B5: prepare puts the intent, its receipt and the claim on the disk, in that order, before it answers", () => inTemp(async (dir) => {
  const log: string[] = [];
  const kit = payKit(STORE_KINDS["file store"]!(dir));
  await recording(dir, log, async () => { await prep(kit, PAY); });
  inOrder(log, [
    "sync intents/TMP", "rename intents/TMP intents/ID.json", "sync intents",
    "sync receipts.jsonl",
    "sync intents/requests/TMP", "link intents/requests/TMP intents/requests/REQ.json", "sync intents/requests",
  ]);
  inOrder(log, ["sync .", "sync receipts.jsonl"]); // the new intents directory is itself on the disk
}));

test("B5: execute has the consumed mark and the request record on the disk before the signer is called, and the send after it", () => inTemp(async (dir) => {
  const log: string[] = [];
  const signer = stubSigner([], { async sendTransaction() { log.push("signer"); return { tx_hash: TX_HASH }; } });
  const kit = payKit(STORE_KINDS["file store"]!(dir), { signer });
  const a = await prep(kit, PAY);
  await recording(dir, log, async () => { await kit.execute({ intent_id: a.intent_id }); });
  inOrder(log, ["rename intents/ID.json intents/ID.consumed.json", "sync intents", "signer", "sync receipts.jsonl"]);
  inOrder(log, ["sync intents/requests", "signer"]);
}));

for (const [what, path] of [["the consumed mark", "intents"], ["the request record", "intents/requests"]] as const) {
  test(`B5: when ${what} cannot be put on the disk, nothing reaches the signer`, () => inTemp(async (dir) => {
    const sent: string[] = [];
    const kit = payKit(STORE_KINDS["file store"]!(dir), { signer: stubSigner(sent) });
    const a = await prep(kit, PAY);
    await recording(dir, [], async () => {
      await assert.rejects(kit.execute({ intent_id: a.intent_id }), /EIO/);
    }, (p) => { if (p === path) throw err("EIO"); });
    assert.equal(sent.length, 0);
    assert.equal((await prep(kit, PAY)).request?.state, "uncertain");
  }));
}

test("B5: a claim that cannot be put on the disk is an error, never an answer to execute on", () => inTemp(async (dir) => {
  const kit = payKit(STORE_KINDS["file store"]!(dir));
  await recording(dir, [], async () => {
    assert.match((await thrown(prep(kit, PAY))).message, /EIO/);
  }, (p) => { if (p === "intents/requests") throw err("EIO"); });
}));

test("B5: where the platform cannot sync a directory, the kit carries on", async () => {
  const isDir = (p: string) => !/\.|TMP/.test(p) || p === ".";
  const cases: [string, NodeJS.Platform, (p: string) => void, (p: string) => void][] = [
    ["a filesystem without directory sync", process.platform, (p) => { if (isDir(p)) throw err("EINVAL"); }, () => {}],
    ["Windows", "win32", () => {}, (p) => { if (isDir(p)) throw err("EPERM"); }],
  ];
  for (const [name, platform, onSync, onOpen] of cases) {
    await inTemp(async (dir) => {
      const sent: string[] = [];
      const kit = payKit(STORE_KINDS["file store"]!(dir), { signer: stubSigner(sent) });
      const was = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...was, value: platform });
      try {
        await recording(dir, [], async () => { await kit.execute({ intent_id: (await prep(kit, PAY)).intent_id }); }, onSync, onOpen);
      } finally {
        Object.defineProperty(process, "platform", was);
      }
      assert.equal(sent.length, 1, name);
    });
  }
});

test("B5: only the parents of directories it made are synced, for a relative path and one with a trailing slash too", () => inTemp(async (dir) => {
  await ensureDir(dir); // exists: nothing to sync
  for (const [i, spell] of [(p: string) => p, (p: string) => `${p}/`, (p: string) => relative(process.cwd(), p)].entries()) {
    const log: string[] = [];
    await recording(dir, log, async () => { await ensureDir(spell(`${dir}/${i}/b`)); await ensureDir(spell(`${dir}/${i}/b`)); });
    assert.deepEqual(log, [`sync ${i}`, "sync ."]);
  }
}));
