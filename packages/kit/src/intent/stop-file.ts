// INTENT builder. The owner's stop as a file in a project's .sato/ folder, so
// every process that uses the folder sees it.
//
// The file BEING THERE is the stop. What is in it only says when it was set, so
// no content, damaged or edited, can read as "not stopped". Only a folder without
// that name does; an error on the way to it counts as stopped.
import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isoTime } from "../stop.js";
import type { StopCheck, StopState } from "../stop.js";
import { ensureDir, syncDir, writeSynced } from "./durable.js";

export const STOP_FILE = "stop.json";
const STOP_SCHEMA = "sato.kit-stop/v1";
const MAX_BYTES = 4096; // the kit writes about 100

const missing = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** The stop of the project whose .sato/ folder is `dir`, read from the disk now. Never throws. */
export async function readStop(dir: string): Promise<StopState> {
  const path = join(dir, STOP_FILE);
  const unreadable: StopState = { stopped: true, reason: "unreadable" };
  let entry;
  try {
    entry = await lstat(path); // lstat: a link to nowhere is there
  } catch (e) {
    return missing(e) ? { stopped: false } : unreadable;
  }
  try {
    // Never opened when it is not a plain file: reading a pipe would wait for ever.
    if (!entry.isFile() || entry.size > MAX_BYTES) return unreadable;
    const s = JSON.parse(await readFile(path, "utf8")) as { schema?: unknown; stopped_at?: unknown } | null;
    const since = isoTime(s?.stopped_at);
    return s?.schema === STOP_SCHEMA && since ? { stopped: true, reason: "owner", since } : unreadable;
  } catch {
    return unreadable;
  }
}

/**
 * Whether the stop's name is in `dir`, for the CLI's own answers. readStop takes
 * a folder it cannot look into for stopped, which holds the process that asked
 * and proves nothing about a kit another user runs: "unseen" here.
 */
export async function stopEntry(dir: string): Promise<"there" | "absent" | "unseen"> {
  try {
    await lstat(join(dir, STOP_FILE));
    return "there";
  } catch (e) {
    return missing(e) ? "absent" : "unseen";
  }
}

/** The `stop` option of createKit for a project's .sato/ folder. */
export function fileStop(dir: string): StopCheck {
  if (typeof dir !== "string" || dir === "") throw new Error("fileStop needs the path of the project's .sato folder");
  const at = resolve(dir); // a later chdir does not move it
  return () => readStop(at);
}

/**
 * Stops every kit that reads the stop in `dir`, and replaces a damaged stop file.
 * Whole or not at all: another name first, then a rename. When it throws, a stop
 * that was not on before is not on now, unless only the last sync failed.
 */
export async function setStop(dir: string, now: number = Date.now()): Promise<StopState> {
  await ensureDir(dir, 0o700);
  const tmp = join(dir, `${STOP_FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeSynced(tmp, JSON.stringify({ schema: STOP_SCHEMA, stopped_at: new Date(now).toISOString() }) + "\n", "wx");
    await rename(tmp, join(dir, STOP_FILE));
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
  await syncDir(dir);
  return readStop(dir);
}

/**
 * Ends the stop in `dir`, a damaged one too, and returns what it was. For the
 * CLI's `resume` only: the package does not export it by itself, and no tool calls it.
 */
export async function endStop(dir: string): Promise<StopState> {
  const was = await readStop(dir);
  if (!was.stopped) return was;
  try {
    await unlink(join(dir, STOP_FILE));
  } catch (e) {
    if (!missing(e)) throw e; // another resume was first
  }
  await syncDir(dir);
  return was;
}
