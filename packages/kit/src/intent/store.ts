// INTENT builder. Where prepared intents wait for execute.
//
// consume() is exactly-once: the record is marked consumed BEFORE it is
// returned, and every later consume() returns null (the kit turns that into
// "already executed"). fileIntentStore makes the mark with an atomic rename,
// so two processes sharing a directory cannot both consume one intent.
//
// consume() is also the kit's spend RESERVATION: the kit consumes an intent
// under withLock(), after the day's total and the current policy pass, and an
// intent that is consumed but has no outcome receipt yet still counts toward
// the total (it is at the signer, or its process stopped there).
import { access, chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isIntentId } from "../spec/index.js";
import type { IntentRecord, IntentStore } from "../types.js";
import { randomIntentSecret } from "./hmac.js";
import { serialQueue, withFileLock } from "./lock.js";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * In this process only. Lost on restart, so the kit refuses to execute with it
 * unless the signer is a fork/testnet signer (`testOnly`).
 */
export function memoryIntentStore(): IntentStore {
  const records = new Map<string, IntentRecord>();
  const consumed = new Set<string>();
  const lock = serialQueue();
  return {
    durable: false,
    withLock: (fn) => lock(fn),
    async consumed(id) {
      return consumed.has(id);
    },
    async put(record) {
      records.set(record.intent.intent_id, clone(record));
    },
    async get(id) {
      const r = records.get(id);
      return r ? clone(r) : null;
    },
    async consume(id) {
      const r = records.get(id);
      if (!r || consumed.has(id)) return null;
      consumed.add(id);
      return clone(r);
    },
  };
}

function assertId(id: string): void {
  // The id becomes a file name: only the contract shape is ever accepted.
  if (!isIntentId(id)) throw new Error("not an intent id");
}

async function readJson(path: string): Promise<IntentRecord | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as IntentRecord;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * One JSON file per intent in `dir` (mode 0600, written to a temp file and
 * renamed into place). Consumed intents are renamed to `<id>.consumed.json`.
 * The directory holds unsigned payloads — keep it out of version control.
 *
 * withLock() holds `<dir>/.spend.lock`, so kits in different processes on one
 * machine that share `dir` take turns reserving. It does not span machines.
 */
export function fileIntentStore(dir: string): IntentStore {
  const live = (id: string) => join(dir, `${id}.json`);
  const done = (id: string) => join(dir, `${id}.consumed.json`);
  const local = serialQueue();
  return {
    durable: true,
    withLock: (fn) =>
      local(async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        return withFileLock(join(dir, ".spend.lock"), fn);
      }),
    async consumed(id) {
      assertId(id);
      try {
        await access(done(id));
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw e;
      }
    },
    async put(record) {
      const id = record.intent.intent_id;
      assertId(id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = join(dir, `.${id}.${process.pid}.${Date.now()}.tmp`);
      await writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
      await rename(tmp, live(id));
    },
    async get(id) {
      assertId(id);
      return (await readJson(live(id))) ?? (await readJson(done(id)));
    },
    async consume(id) {
      assertId(id);
      try {
        await rename(live(id), done(id)); // atomic: only one caller wins
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
      return readJson(done(id));
    },
  };
}

/**
 * Loads the intent secret from `<dir>/intent.key` (mode 0600), creating it on
 * first use, so intents survive a restart. The file is a secret: gitignore it.
 * Without it, createKit uses a random per-process secret and every prepared
 * intent becomes unexecutable when the process restarts.
 */
export async function loadOrCreateIntentSecret(dir: string): Promise<Uint8Array> {
  const path = join(dir, "intent.key");
  try {
    const hex = (await readFile(path, "utf8")).trim();
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`${path} is not a 32-byte hex secret`);
    return new Uint8Array(Buffer.from(hex, "hex"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const secret = randomIntentSecret();
  try {
    await writeFile(path, Buffer.from(secret).toString("hex"), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return loadOrCreateIntentSecret(dir);
    throw e;
  }
  await chmod(path, 0o600);
  return secret;
}
