// What nothing else keeps about one execute: when it ran, what stopped it, what
// the policy said then, and when the payload went to the signer and came back.
//
// One sealed line per execute, written once, at the END of the call and after
// everything that decides or counts. No send waits for it, and no total or
// approval reads it. An execute that stops halfway leaves no line; the intent
// is then marked taken with no outcome, which reads "unknown".
//
// A line has fixed words, times, rule names and public transaction ids only.
// No error text, no signature, no limit of the policy.
import type { PolicyRuleId } from "../spec/index.js";
import { seal, sealHolds } from "../sealed.js";
import type { SealedEntry } from "../sealed.js";

/** One stored line about an execute (see IntentStore.addStep). */
export type StepEntry = SealedEntry;

/**
 * What ended an execute. "setup": this kit's signer or stores cannot run it.
 * "check": a check just before the signer. "signer": the signer said that it signed and sent nothing.
 */
export type StoppedBy = "setup" | "policy" | "stop" | "expiry" | "check" | "approval" | "signer";

/** The public ids a send can come back with. A typed-data signature is not one: it stays in the receipt. */
export type PublicRefs = { tx_hash?: string; signature?: string; safe_tx_hash?: string };

export type ExecuteStep = {
  type: "execute";
  started_at: string;
  ended_at: string;
  /** not_run: refused, and the intent is still unused. not_sent: taken, and nothing was signed or sent. done: it came back. */
  result: "not_run" | "not_sent" | "uncertain" | "done";
  stopped_by: StoppedBy | null;
  /** The policy as it was then. null: this execute did not get that far. */
  policy: "allowed" | "refused" | null;
  rules: PolicyRuleId[];
  signer_at: string | null;
  returned_at: string | null;
  /** When the kit itself was about to send what was signed. */
  sending_at: string | null;
  /** An x402 payment only: what this execute saw. */
  saw: Array<"settled" | "delivered">;
  /** Whether its outcome receipt was written. null: it was not to write one. */
  receipt: "written" | "not_written" | null;
  /** Only when the receipt that should have them was not written. */
  refs: PublicRefs | null;
};

const LABEL = "sato-kit execute step";

export const sealStep = (secret: Uint8Array, intent_id: string, step: ExecuteStep): StepEntry => seal(secret, LABEL, intent_id, step);

/** The lines of one intent. `damaged`: at least one cannot be used, so what it said is not known. */
export type StoredSteps = { steps: ExecuteStep[]; damaged: boolean };

export function readSteps(secret: Uint8Array, intent_id: string, entries: readonly StepEntry[] | null): StoredSteps {
  const out: StoredSteps = { steps: [], damaged: false };
  if (entries?.length === 0) out.damaged = true; // a record with nothing in it was cut
  for (const entry of entries ?? []) {
    if (sealHolds(secret, LABEL, intent_id, entry) && entry.event.type === "execute") out.steps.push(entry.event as unknown as ExecuteStep);
    else out.damaged = true;
  }
  return out;
}

/** One execute while it runs. Times are epoch ms, as the clock gave them. */
export type ExecuteCall = {
  /** Set once the stored intent is verified. Without it no line is written. */
  id: string | null;
  started: number;
  /** This call took the intent: it can never run again. */
  taken: boolean;
  result: ExecuteStep["result"] | null;
  stopped_by: StoppedBy | null;
  policy: ExecuteStep["policy"];
  signer: number | null;
  returned: number | null;
  sending: number | null;
  saw: ExecuteStep["saw"];
  receipt: ExecuteStep["receipt"];
  refs: PublicRefs | null;
};

export const newCall = (started: number): ExecuteCall => ({
  id: null, started, taken: false, result: null, stopped_by: null, policy: null,
  signer: null, returned: null, sending: null, saw: [], receipt: null, refs: null,
});

/** The line for a call that ended; null when there is nothing to keep that is not kept already. */
export function stepOf(call: ExecuteCall, ended: number, rules: readonly PolicyRuleId[]): ExecuteStep | null {
  if (!call.taken && call.stopped_by === null) return null;
  const at = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return {
    type: "execute",
    started_at: at(call.started)!,
    ended_at: at(ended)!,
    result: call.taken ? call.result ?? "uncertain" : "not_run",
    stopped_by: call.stopped_by,
    policy: call.policy,
    rules: call.policy === "refused" ? [...new Set(rules)] : [],
    signer_at: at(call.signer),
    returned_at: at(call.returned),
    sending_at: at(call.sending),
    saw: call.saw,
    receipt: call.receipt,
    refs: call.refs,
  };
}
