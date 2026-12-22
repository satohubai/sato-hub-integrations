// The one file discovery may open: JSON on this machine, at the path its owner
// names. Nothing in this package looks for one by itself.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { outsideCatalog } from "./catalog.js";
import type { OutsideCatalog } from "./catalog.js";
import { cleanText } from "./plain.js";

export const OUTSIDE_FILE_MAX_BYTES = 2_000_000;

export class OutsideFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutsideFileError";
  }
}

/** The catalog of a JSON file that holds one descriptor or a list of them. */
export async function readOutsideFile(path: string, cwd: string = process.cwd()): Promise<OutsideCatalog> {
  const shown = JSON.stringify(cleanText(path, 200));
  if (!path.trim()) throw new OutsideFileError("the file of outside descriptors has no name");
  if (/^[a-z][a-z0-9+.-]+:/i.test(path)) throw new OutsideFileError(`${shown} is an address, not a file: outside descriptors are read only from a file on this machine`);
  if (!path.endsWith(".json")) throw new OutsideFileError(`${shown} must be a .json file: descriptors are data, and no code file is read`);
  let json: unknown;
  try {
    json = JSON.parse(await readBounded(resolve(cwd, path), shown));
  } catch (e) {
    if (e instanceof OutsideFileError) throw e;
    // Not the parser's own words: they quote the file.
    throw new OutsideFileError(e instanceof SyntaxError ? `${shown} is not valid JSON` : `${shown} could not be read (${(e as NodeJS.ErrnoException).code ?? "unknown error"})`);
  }
  try {
    return outsideCatalog(json);
  } catch (e) {
    throw new OutsideFileError(`${shown}: ${(e as Error).message}`);
  }
}

async function readBounded(path: string, shown: string): Promise<string> {
  // Non-blocking: opening a named pipe would otherwise wait for someone to write to it.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new OutsideFileError(`${shown} is not a regular file`);
    const buffer = Buffer.alloc(OUTSIDE_FILE_MAX_BYTES + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      size += bytesRead;
      if (size > OUTSIDE_FILE_MAX_BYTES) throw new OutsideFileError(`${shown} is larger than ${OUTSIDE_FILE_MAX_BYTES} bytes`);
      if (bytesRead === 0) return buffer.toString("utf8", 0, size);
    }
  } finally {
    await file.close();
  }
}

/** Every reason of every descriptor that was refused, one line each, or null when there is none. */
export function refusedLines(catalog: OutsideCatalog): string | null {
  if (catalog.refused.length === 0) return null;
  return catalog.refused.map((r) => `descriptor ${r.at + 1}: ${r.reasons.join("; ")}`).join("\n");
}
