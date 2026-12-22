// INTENT builder. Where prepared intents wait for execute.
//
// consume() is exactly-once: the record is marked consumed BEFORE it is
// returned, and every later consume() returns null (the kit turns that into
// "already used"). fileIntentStore makes the mark with an atomic rename,
// so two processes sharing a directory cannot both consume one intent.
//
// consume() is also the kit's spend RESERVATION: the kit consumes an intent
// under withLock(), after the day's total and the current policy pass, and an
// intent that is consumed but has no outcome receipt yet still counts toward
// the total (it is at the signer, or its process stopped there).
import { randomUUID } from "node:crypto";
import { access, chmod, link, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isIntentId } from "../spec/index.js";
import type { IntentRecord, IntentStore, RequestRecord } from "../types.js";
import type { StepEntry } from "../outcome/steps.js";
import type { SealedEntry } from "../sealed.js";
import type { PaymentEntry } from "../x402/record.js";
import { ensureDir, syncDir, writeSynced } from "./durable.js";
import { randomIntentSecret, sha256Hex } from "./hmac.js";
import { serialQueue, withFileLock } from "./lock.js";
import { withReadable } from "../send-errors.js";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * In this process only. Lost on restart, so the kit refuses to execute with it
 * unless the signer is a fork/testnet signer (`testOnly`).
 */
export function memoryIntentStore(): IntentStore {
  const records = new Map<string, IntentRecord>();
  const consumed = new Set<string>();
  const requests = new Map<string, RequestRecord>();
  const payments = new Map<string, PaymentEntry[]>();
  const steps = new Map<string, StepEntry[]>();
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
    async getRequest(request_id) {
      const r = requests.get(request_id);
      return r ? clone(r) : null;
    },
    async claimRequest(record) {
      const held = requests.get(record.request_id);
      if (held) return clone(held);
      requests.set(record.request_id, clone(record));
      return clone(record);
    },
    async claimPayment(id, first) {
      if (payments.has(id)) return false;
      payments.set(id, [clone(first)]);
      return true;
    },
    async addPayment(id, entry) {
      const held = payments.get(id);
      if (!held) throw new Error("no payment record to add to");
      held.push(clone(entry));
    },
    async getPayment(id) {
      const held = payments.get(id);
      return held ? clone(held) : null;
    },
    async addStep(id, entry) {
      const held = steps.get(id);
      if (held) held.push(clone(entry));
      else steps.set(id, [clone(entry)]);
    },
    async getSteps(id) {
      const held = steps.get(id);
      return held ? clone(held) : null;
    },
  };
}

function assertId(id: string): void {
  // The id becomes a file name: only the contract shape is ever accepted.
  if (!isIntentId(id)) throw new Error("not an intent id");
}

/** An intent record, or null only when the file does not exist. One that is not a JSON object throws; the kit checks the rest. */
async function readJson(path: string): Promise<IntentRecord | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  let rec: unknown;
  try {
    rec = JSON.parse(text);
  } catch {
    rec = null;
  }
  if (typeof rec !== "object" || rec === null) throw withReadable(new Error(`the intent record ${path} is damaged`), path);
  return rec as IntentRecord;
}

/** A request record, or null only when the file does not exist. Empty, half-written or unreadable throws. */
async function readRequest(path: string): Promise<RequestRecord | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw withReadable(new Error(`the request_id record ${path} could not be read (${(e as Error).message})`, { cause: e }), path);
  }
  let rec: unknown;
  try {
    rec = JSON.parse(text);
  } catch {
    rec = null;
  }
  if (typeof rec !== "object" || rec === null) throw withReadable(new Error(`the request_id record ${path} is damaged`), path);
  return rec as RequestRecord;
}

/**
 * The sealed lines of a .jsonl record, or null only when the file does not exist. Unreadable throws.
 * `breakFirst`: the first line has a break before it too. Without it, an empty first line is one that was cut.
 */
async function readSealed(path: string, what: string, breakFirst = false): Promise<SealedEntry[] | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw withReadable(new Error(`the ${what} record ${path} could not be read (${(e as Error).message})`, { cause: e }), path);
  }
  return (breakFirst && text.startsWith("\n") ? text.slice(1) : text).split("\n").map((line): SealedEntry => {
    try {
      const entry = JSON.parse(line) as SealedEntry | null;
      if (typeof entry === "object" && entry !== null && typeof entry.event === "object" && entry.event !== null) return entry;
    } catch {
      // Cut short or edited: an entry whose HMAC cannot hold, so the kit sees that something is missing.
    }
    return { event: {}, mac: "" };
  });
}

/**
 * One JSON file per intent in `dir` (mode 0600, written to a temp file and
 * renamed into place). Consumed intents are renamed to `<id>.consumed.json`.
 * The directory holds unsigned payloads — keep it out of version control.
 * `<dir>/requests/<sha256 of the request_id>.json` says which intent a
 * request_id made. Each is written once and never removed: a deleted one makes
 * its request_id look new.
 * `<dir>/x402/<id>.jsonl` (mode 0600) is the record of an x402 payment, one event
 * per line. It holds the signed authorization, which anyone who has it can settle
 * until it runs out: treat it like the key file next to it. Never removed.
 * `<dir>/steps/<id>.jsonl` (mode 0600) has one line per execute, for kit.outcome().
 * No total and no approval reads it. Removing it takes facts away and frees nothing.
 *
 * What put(), claimRequest(), claimPayment(), addPayment() and consume() did is on the disk when they return
 * (see durable.ts), so a power cut after the signer was called leaves the intent
 * consumed and its request_id taken. Not where the platform cannot sync a
 * directory (Windows): there the last renames and claims can be lost.
 *
 * withLock() holds `<dir>/.spend.lock`, so kits in different processes on one
 * machine that share `dir` take turns reserving. It does not span machines.
 */
export function fileIntentStore(dir: string): IntentStore {
  const live = (id: string) => join(dir, `${id}.json`);
  const done = (id: string) => join(dir, `${id}.consumed.json`);
  const requests = join(dir, "requests");
  const request = (request_id: string) => join(requests, `${sha256Hex(request_id)}.json`);
  const payments = join(dir, "x402");
  const payment = (id: string) => join(payments, `${id}.jsonl`);
  const steps = join(dir, "steps");
  const local = serialQueue();
  return {
    durable: true,
    withLock: (fn) =>
      local(async () => {
        await ensureDir(dir, 0o700);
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
      await ensureDir(dir, 0o700);
      const tmp = join(dir, `.${id}.${process.pid}.${Date.now()}.tmp`);
      await writeSynced(tmp, JSON.stringify(record), "w");
      await rename(tmp, live(id));
      await syncDir(dir);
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
      await syncDir(dir);
      // The kit that claimed the request_id may have stopped between the link and its sync.
      await syncDir(requests).catch((e) => { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; });
      return readJson(done(id));
    },
    getRequest: (request_id) => readRequest(request(request_id)),
    async claimRequest(record) {
      const path = request(record.request_id);
      await ensureDir(requests, 0o700);
      const tmp = join(requests, `.${randomUUID()}.tmp`);
      let won = true;
      try {
        await writeSynced(tmp, JSON.stringify(record), "wx");
        await link(tmp, path); // atomic, whole, and refuses to replace: only one caller wins
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        won = false;
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
      await syncDir(requests);
      if (won) return record;
      const held = await readRequest(path);
      if (!held) throw withReadable(new Error(`the request_id record ${path} exists and could not be read`), path);
      return held;
    },
    async claimPayment(id, first) {
      assertId(id);
      await ensureDir(payments, 0o700);
      const tmp = join(payments, `.${randomUUID()}.tmp`);
      let won = true;
      try {
        await writeSynced(tmp, JSON.stringify(first), "wx");
        await link(tmp, payment(id)); // atomic, whole, and refuses to replace: one authorization per intent
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        won = false;
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
      await syncDir(payments);
      return won;
    },
    async addPayment(id, entry) {
      assertId(id);
      // "r+" fails when there is no record; the append goes through its own handle.
      await (await open(payment(id), "r+")).close();
      // The line break comes first, so a line a crash cut short does not take this one with it.
      await writeSynced(payment(id), `\n${JSON.stringify(entry)}`, "a");
    },
    async getPayment(id) {
      assertId(id);
      return readSealed(payment(id), "x402 payment");
    },
    async addStep(id, entry) {
      assertId(id);
      await ensureDir(steps, 0o700);
      // One short append per line, so two processes that write at once each leave a whole one. The file starts with a line break.
      await writeSynced(join(steps, `${id}.jsonl`), `\n${JSON.stringify(entry)}`, "a");
      await syncDir(steps);
    },
    async getSteps(id) {
      assertId(id);
      return readSealed(join(steps, `${id}.jsonl`), "execute", true);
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
    if (!/^[0-9a-f]{64}$/.test(hex)) throw withReadable(new Error(`${path} is not a 32-byte hex secret`), path);
    return new Uint8Array(Buffer.from(hex, "hex"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await ensureDir(dir, 0o700);
  const secret = randomIntentSecret();
  try {
    await writeSynced(path, Buffer.from(secret).toString("hex"), "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return loadOrCreateIntentSecret(dir);
    throw e;
  }
  await chmod(path, 0o600);
  await syncDir(dir);
  return secret;
}
