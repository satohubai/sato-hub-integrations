// What every door needs to refuse an outside action, and nothing more: this file
// imports only types, so a door that knows no outside entry loads nothing for it.
import type { OutsideCatalog } from "./catalog.js";

export const OUTSIDE_NEXT_STEP = "Look for a built-in action that does the same with actions_search or sato-kit --help. To see what this entry states, its owner can run: sato-kit outside <file> <id>";

/** Someone called an action that only a descriptor from outside this package describes. Nothing was run. `told` replaces the text where that one would be wrong: a payment that is signed already. */
export class OutsideActionError extends Error {
  readonly code = "outside_action_not_run" as const;
  readonly next: string;
  constructor(readonly action: string, told?: { message: string; next: string }) {
    super(told?.message ?? `"${action}" is an outside action. This kit knows only its author's description of it and does not run outside code. Nothing was loaded, run or signed. ${OUTSIDE_NEXT_STEP}`);
    this.name = "OutsideActionError";
    this.next = told?.next ?? OUTSIDE_NEXT_STEP;
  }
}

export type OutsideErrorDetails = { code: "outside_action_not_run"; action: string; next: string };

/** { code, action, next } of that refusal, for a door that reports codes; null for any other error. By shape: a host can hold two copies of this package. */
export function outsideErrorDetails(e: unknown): OutsideErrorDetails | null {
  const x = e as { name?: unknown; code?: unknown; action?: unknown; next?: unknown } | null | undefined;
  if (x?.name !== "OutsideActionError" || x.code !== "outside_action_not_run" || typeof x.action !== "string") return null;
  return { code: x.code, action: x.action, next: typeof x.next === "string" ? x.next : OUTSIDE_NEXT_STEP };
}

/** Throws when an action a kit was given is an outside entry, or reads like one of `outside`: a kit runs what it is given. */
export function assertNoneOutside(given: readonly { descriptor: { id: string; schema?: unknown } }[], outside: OutsideCatalog | undefined): void {
  for (const { descriptor } of given) {
    if (typeof descriptor.schema === "string" && descriptor.schema.startsWith("sato.outside-action/")) throw new OutsideActionError(descriptor.id);
    const like = outside?.refusal(descriptor.id);
    if (like) throw new Error(`action "${descriptor.id}" reads like the outside entry "${like.action}": a kit cannot have both. Rename the action, or leave the entry out`);
  }
}
