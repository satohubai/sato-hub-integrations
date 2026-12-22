// INTENT builder. The spend lock: one holder at a time for a store's critical
// section (read the day's total, judge the current policy, consume the intent).
//
// serialQueue() serialises callers inside one process. withFileLock() adds an
// exclusive lock FILE so processes on ONE machine that share the directory
// take turns. It is not a lock across machines: a network filesystem or a
// second copy of the wallet elsewhere is outside it.
//
// A lock is broken automatically only when its holder looks gone: the file
// names a pid on this host and that pid no longer exists. A live holder, a
// holder on another host, or a pid reused by another process is waited for,
// then refused with an error naming the file. Breaking goes through a second
// "<path>.break" lock and re-reads the holder first, so two waiters cannot both
// break it and both proceed. A `.break` file left by a process that died while
// breaking is never removed automatically (nothing serialises that): callers
// are refused until a person removes it, and the error names it.
//
// NOT COVERED. "Same host" is judged by hostname, "gone" by pid:
// - containers that share the directory AND a hostname but not a pid namespace
//   see each other's live holder as gone, and would break its lock;
// - a process suspended for more than 30 s between creating the lock file and
//   writing its name into it looks like a dead writer.
// Give such processes one kit between them, or a directory each.
import { randomUUID } from "node:crypto";
import { open, readFile, stat, unlink } from "node:fs/promises";
import { hostname } from "node:os";

/** Serialises async critical sections inside one process. */
export function serialQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

export type FileLockOptions = {
  /** How long to wait for a live holder before refusing. Default 10 000 ms. */
  waitMs?: number;
};

/** A lock or break file left empty (its writer died between create and write) is stale after this long. */
const UNREADABLE_STALE_MS = 30_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function code(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException)?.code;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return code(e) === "EPERM"; // exists, owned by another user
  }
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if (code(e) === "ENOENT") return null;
    throw e;
  }
}

/** Creates `path` exclusively holding `token`. False when it already exists. */
async function tryCreate(path: string, token: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(path, "wx", 0o600);
  } catch (e) {
    if (code(e) === "EEXIST") return false;
    throw e;
  }
  try {
    await fh.writeFile(token, "utf8");
  } finally {
    await fh.close();
  }
  return true;
}

/** True when the holder recorded in `content` is provably gone. */
async function holderGone(path: string, content: string | null): Promise<boolean> {
  if (content === null) return false; // released meanwhile: just retry
  const [pid, host] = content.split(" ");
  const n = Number(pid);
  if (Number.isSafeInteger(n) && n > 0 && host) return host === hostname() && !pidAlive(n);
  // Empty or partial: its writer died between create and write. Old enough → stale.
  try {
    return Date.now() - (await stat(path)).mtimeMs > UNREADABLE_STALE_MS;
  } catch (e) {
    if (code(e) === "ENOENT") return false;
    throw e;
  }
}

async function unlinkIfSame(path: string, content: string): Promise<void> {
  if ((await readOrNull(path)) === content) await unlink(path).catch((e) => { if (code(e) !== "ENOENT") throw e; });
}

/**
 * Removes a lock whose holder is gone, serialised by `<path>.break` and
 * re-checked under it. False when another process has the break lock: the
 * caller waits its turn, up to its deadline.
 */
async function breakIfStale(path: string, seen: string | null, token: string): Promise<boolean> {
  const brk = `${path}.break`;
  if (!(await tryCreate(brk, token))) return false;
  try {
    const now = await readOrNull(path);
    if (now !== null && now === seen && (await holderGone(path, now))) await unlinkIfSame(path, now);
    return true;
  } finally {
    await unlinkIfSame(brk, token);
  }
}

/**
 * Runs `fn` while holding the exclusive lock file `path`. The file holds
 * "<pid> <host> <uuid>" and is removed afterwards (only if still ours).
 */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, o: FileLockOptions = {}): Promise<T> {
  const token = `${process.pid} ${hostname()} ${randomUUID()}`;
  try {
    await acquire(path, token, Date.now() + (o.waitMs ?? 10_000));
  } catch (e) {
    // Names the file for whoever words this error (see storeMessage in send-errors.ts).
    throw e instanceof Error ? Object.assign(e, { lock_path: path }) : e;
  }
  try {
    return await fn();
  } finally {
    // A failed release never replaces what `fn` returned or threw: its work is
    // done. The file stays, still naming this process, so the next caller waits
    // and is then refused by name.
    await unlinkIfSame(path, token).catch(() => undefined);
  }
}

/** Creates the lock file holding `token`, waiting for a live holder until `deadline`, then refuses naming the file. */
async function acquire(path: string, token: string, deadline: number): Promise<void> {
  while (!(await tryCreate(path, token))) {
    const seen = await readOrNull(path);
    const gone = await holderGone(path, seen);
    if (gone && (await breakIfStale(path, seen, token))) continue;
    if (Date.now() >= deadline) {
      const holder = (seen ?? "").split(" ").slice(0, 2).join(" on ") || "unknown holder";
      throw new Error(
        gone
          ? `the lock ${path} was left by a process that is gone (${holder}), and ${path}.break blocks its removal; ` +
            "if no kit process is running, remove both files"
          : `another process holds the lock ${path} (${holder}); if no kit process is running, remove that file`,
      );
    }
    await sleep(10 + Math.floor(Math.random() * 20));
  }
}
