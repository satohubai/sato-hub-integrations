// INTENT builder. The owner's local stop: what it is and what it throws.
//
// While a stop is on, the kit prepares and sends nothing. Reads, quotes, status,
// receipts and the outcome of an earlier send work as before. intent/stop-file.ts
// keeps the stop in a project's .sato/ folder. This file imports nothing, so a
// door can name the error without loading intent code.

/** `since`: when it was set, if known. "unreadable": the state is damaged, cannot be read or has another shape, which counts as stopped. */
export type StopState = { stopped: false } | { stopped: true; reason: "owner" | "unreadable"; since?: string };

/** Asked each time, never cached. Only `{ stopped: false }` lets the kit go on; an error or any other answer counts as stopped. */
export type StopCheck = () => Promise<StopState>;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** A time as the kit writes it, or null. */
export function isoTime(v: unknown): string | null {
  return typeof v === "string" && ISO.test(v) && Number.isFinite(Date.parse(v)) ? v : null;
}

/** What `check` answers, held to StopState. Never throws. */
export async function stopState(check: StopCheck): Promise<StopState> {
  try {
    const s = (await check()) as { stopped?: unknown; reason?: unknown; since?: unknown } | null | undefined;
    if (s?.stopped === false) return { stopped: false };
    if (s?.stopped === true && s.reason === "owner") {
      const since = isoTime(s.since);
      return { stopped: true, reason: "owner", ...(since ? { since } : {}) };
    }
  } catch {
    // Not known, so stopped.
  }
  return { stopped: true, reason: "unreadable" };
}

/** Half a sentence on why the kit is stopped. Names no command: an AI reads it, and ending a stop is not its call. */
export function whyStopped(s: StopState & { stopped: true }): string {
  return s.reason === "owner"
    ? `the kit is stopped${s.since ? ` (since ${s.since})` : ""}, and ending the stop is its owner's decision`
    : "the kit counts as stopped, because its stop state cannot be read or is not what the kit writes; ending that is its owner's decision";
}

/** The `stopped` field of a status or doctor answer: there only while a stop is on, so an answer without one reads as before. */
export type StoppedField = { stopped?: { reason: "owner" | "unreadable"; since?: string } };
export function stoppedField(s: StopState | undefined): StoppedField {
  return s?.stopped ? { stopped: { reason: s.reason, ...(s.since ? { since: s.since } : {}) } } : {};
}

/**
 * Thrown by prepare, execute and proposeIntent while a stop is on. `notSent` is
 * true when nothing was signed or sent (see SignerNotSentError). It is false for
 * a stop found after the signer returned: execute then throws an
 * UncertainSendError with this as its cause.
 */
export class KitStoppedError extends Error {
  readonly code = "kit_stopped" as const;
  constructor(message: string, readonly notSent: boolean) {
    super(message);
    this.name = "KitStoppedError";
  }
}

/** { code } of a stop, for a door that reports codes; null for any other error. By shape: a host can hold two copies of this package. */
export function stopErrorDetails(e: unknown): { code: "kit_stopped" } | null {
  const x = e as { name?: unknown; code?: unknown } | null | undefined;
  return x?.name === "KitStoppedError" && x.code === "kit_stopped" ? { code: "kit_stopped" } : null;
}

/** Throws a KitStoppedError when `check` does not answer "not stopped". Without a check there is no stop. */
export async function assertNotStopped(check: StopCheck | undefined, message: (why: string) => string, notSent = true): Promise<void> {
  if (check === undefined) return;
  const s = await stopState(check);
  if (s.stopped) throw new KitStoppedError(message(whyStopped(s)), notSent);
}
