// Review finding 9: a stale lock with several waiters, in real separate processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../src/intent/lock.js";
import { inTemp } from "./spend-fixtures.js";

const LOCK_MODULE = new URL("../src/intent/lock.js", import.meta.url).href;

/** A pid that has already exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

/** Takes the lock `rounds` times; each turn fails if another holder is inside, then bumps a counter non-atomically. */
const WORKER = `
  import { open, readFile, unlink, writeFile } from "node:fs/promises";
  const [mod, lock, inside, counter, rounds] = process.argv.slice(1);
  const { withFileLock } = await import(mod);
  for (let i = 0; i < Number(rounds); i++) {
    await withFileLock(lock, async () => {
      await (await open(inside, "wx")).close();
      const n = Number(await readFile(counter, "utf8"));
      await new Promise((r) => setTimeout(r, 2));
      await writeFile(counter, String(n + 1));
      await unlink(inside);
    }, { waitMs: 60000 });
  }
`;

function worker(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", WORKER, ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => { stderr += String(d); });
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, stderr }));
  });
}

test("finding 9: two waiters on one stale lock never hold it together (one process)", async () => {
  for (let i = 0; i < 25; i++) {
    await inTemp(async (dir) => {
      const lock = join(dir, ".spend.lock");
      await writeFile(lock, `${deadPid()} ${hostname()} stale`);
      let holders = 0;
      let most = 0;
      const turn = () => withFileLock(lock, async () => {
        most = Math.max(most, ++holders);
        await new Promise((r) => setTimeout(r, 2));
        holders--;
      });
      await Promise.all([turn(), turn()]);
      assert.equal(most, 1);
      assert.deepEqual(await readdir(dir), [], "no lock or .break file is left");
    });
  }
});

test("finding 9: separate processes starting on one stale lock take turns", async () => {
  await inTemp(async (dir) => {
    const [lock, inside, counter] = [".spend.lock", "inside", "counter"].map((f) => join(dir, f)) as [string, string, string];
    await writeFile(lock, `${deadPid()} ${hostname()} stale`);
    await writeFile(counter, "0");
    const done = await Promise.all(Array.from({ length: 4 }, () => worker([LOCK_MODULE, lock, inside, counter, "10"])));
    for (const d of done) assert.equal(d.code, 0, d.stderr);
    assert.equal(await readFile(counter, "utf8"), "40", "no turn overwrote another's");
    assert.deepEqual(await readdir(dir), ["counter"]);
  });
});

test("finding 9: a .break file left behind refuses by name and is never removed automatically", async () => {
  await inTemp(async (dir) => {
    const lock = join(dir, ".spend.lock");
    const stale = `${deadPid()} ${hostname()} stale`;
    await writeFile(lock, stale);
    await writeFile(`${lock}.break`, stale);
    let ran = false;
    await assert.rejects(withFileLock(lock, async () => { ran = true; }, { waitMs: 60 }), /\.spend\.lock\.break blocks its removal/);
    assert.equal(ran, false);
    assert.equal(await readFile(`${lock}.break`, "utf8"), stale);
    assert.equal(await readFile(lock, "utf8"), stale);
  });
});

test("finding 2: a lock that cannot be released does not replace the result of the work it guarded", async () => {
  await inTemp(async (dir) => {
    const lock = join(dir, "x.lock");
    // A directory in the lock's place: reading it back at release fails with EISDIR.
    const jam = async () => { await unlink(lock); await mkdir(lock); };
    assert.equal(await withFileLock(lock, async () => { await jam(); return "done"; }), "done");
    await rmdir(lock);
    await assert.rejects(withFileLock(lock, async () => { await jam(); throw new Error("the work's own error"); }), /the work's own error/);
  });
});
