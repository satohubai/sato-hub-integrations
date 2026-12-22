// INTENT builder. Writes that survive a power cut. A file's bytes and its name
// are separate: syncing the file keeps the bytes, syncing its directory keeps
// the name (a create, a rename or a link). Both can be lost without it, in any
// order.
import { mkdir, open } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** What opening or syncing a DIRECTORY answers where that is not possible: Windows, and some filesystems. */
const NO_DIR_SYNC: ReadonlySet<string | undefined> = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EISDIR"]);
const NO_DIR_SYNC_WIN32: ReadonlySet<string | undefined> = new Set([...NO_DIR_SYNC, "EPERM", "EACCES", "EBADF"]);

/** Writes `text` to `path` and puts the bytes on the disk. The name needs syncDir() of its directory. */
export async function writeSynced(path: string, text: string, flag: "w" | "wx" | "a"): Promise<void> {
  const fh = await open(path, flag, 0o600);
  try {
    await fh.writeFile(text, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/**
 * Puts the names in `dir` on the disk. Does nothing where the platform cannot
 * sync a directory; any other failure throws.
 */
export async function syncDir(dir: string): Promise<void> {
  try {
    const fh = await open(dir, "r");
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch (e) {
    const unsupported = process.platform === "win32" ? NO_DIR_SYNC_WIN32 : NO_DIR_SYNC;
    if (!unsupported.has((e as NodeJS.ErrnoException).code)) throw e;
  }
}

/** mkdir -p, with every directory it had to create on the disk. */
export async function ensureDir(dir: string, mode?: number): Promise<void> {
  const first = await mkdir(dir, { recursive: true, mode });
  if (first === undefined) return;
  // `first` is the topmost one made; each new directory is a name in its parent.
  const top = resolve(first);
  for (let made = resolve(dir); ; made = dirname(made)) {
    await syncDir(dirname(made));
    if (made === top || made === dirname(made)) return;
  }
}
