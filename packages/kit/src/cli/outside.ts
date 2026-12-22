// `sato-kit outside <file.json> [<id>]`: what the outside descriptors in a file
// state. It loads no kit, policy, signer or .sato/ folder, and runs nothing.
import { readOutsideFile } from "../outside/file.js";
import type { OutsideEntry } from "../outside/catalog.js";

type Out = Record<string, unknown>;

export async function showOutside(file: string, id: string | undefined, cwd: string): Promise<Out> {
  const catalog = await readOutsideFile(file, cwd);
  if (id === undefined) return { result: { entries: catalog.list(), refused: catalog.refused } };
  const one = catalog.describe(id);
  if (!one) throw new Error(`no outside entry has exactly the id ${JSON.stringify(id.slice(0, 80))}${catalog.refused.length ? "; run the command without an id to see the descriptors that were refused" : ""}`);
  return { result: one };
}

/** The list for a person. One entry is printed as JSON, like every other result. */
export function outsideLines(out: Out): string {
  const r = out.result as { entries?: OutsideEntry[]; refused?: { at: number; reasons: string[] }[] };
  if (!r.entries) return `${JSON.stringify(out.result, null, 2)}\n`;
  const lines = ["What is stated below was written by its author. None of these can be called: this kit does not run outside code."];
  for (const e of r.entries) {
    lines.push(`${e.id} ${e.version}  not callable`, `  ${e.title} (author: ${e.author.name})`, `  states: ${e.kind}; ${e.effects.join(", ")}; module ${e.module}; connects to ${e.network.join(", ") || "nothing"}`, `  on the reviewed list of this package: ${e.reviewed ? "yes" : "no"}; ${e.digest}`);
  }
  if (r.entries.length === 0) lines.push("No entry.");
  for (const x of r.refused ?? []) lines.push(`descriptor ${x.at + 1} was refused:`, ...x.reasons.map((w) => `  - ${w}`));
  return `${lines.join("\n")}\n`;
}
