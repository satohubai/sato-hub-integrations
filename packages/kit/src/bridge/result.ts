// BRIDGE. What a run of the kit means: a typed status from the exit code and
// the kit's own `sato_agent` block, and, for a command that spends, the
// library's outcome words. "Sent or maybe sent never allows a plain repeat".
import type { ErrorCode } from "../adapters/_dispatch.js";
import type { OutcomeStage } from "../outcome/view.js";
import type { CliRun } from "./run.js";

export type BridgeStatus = "ok" | "error" | "usage" | "refused" | "unconfirmed" | "needs_owner";

/** The kit's JSON document: the command's own fields plus `sato_agent`. Passed on as the kit wrote it. */
export type KitEnvelope = Record<string, unknown> & {
  sato_agent: {
    schema: number;
    version?: string;
    command?: string | null;
    ok?: boolean;
    result: string;
    exit_code?: number;
    error?: { code?: string; message?: string } | null;
    next?: { by?: string; action?: string; args?: string[] | null; message?: string } | null;
  };
};

export type BridgeOutcome = {
  signed: OutcomeStage;
  sent: OutcomeStage;
  confirmed: OutcomeStage;
  delivered: OutcomeStage;
  /** true only when running the same command again cannot send anything twice. */
  may_repeat: boolean;
  /** The library's error code for this, as its adapters use it; null when the kit said ok. */
  error: ErrorCode | null;
};

export type BridgeResult = {
  ok: boolean;
  status: BridgeStatus;
  /** false: the kit was not run for this call, so it did nothing. */
  ran: boolean;
  command: string;
  exit_code: number | null;
  /** The kit's JSON document, unchanged. null when there is none to give. Its text fields can come from third parties. */
  envelope: KitEnvelope | null;
  code: string | null;
  message: string | null;
  /** The kit's one next step, when it names one. */
  next: KitEnvelope["sato_agent"]["next"];
  /** Spending commands only. `supported`: the installed kit has job ids, so the same id is never sent twice. */
  job: { id: string | null; supported: boolean; existing: boolean; record: unknown } | null;
  /** With status "needs_owner": what is asked, and the command the owner runs (without --json, to get the code). */
  approval: { request: unknown; owner_args: string[] } | null;
  /** Spending commands only. */
  outcome: BridgeOutcome | null;
};

const BY_EXIT: Record<number, BridgeStatus> = { 0: "ok", 1: "error", 2: "usage", 3: "refused", 4: "unconfirmed", 5: "needs_owner" };
const BY_WORD: Record<string, BridgeStatus> = { ok: "ok", error: "error", usage_error: "usage", refused: "refused", needs_approval: "needs_owner", unknown: "unconfirmed" };

export function parseEnvelope(stdout: string): KitEnvelope | null {
  try {
    const doc = JSON.parse(stdout) as KitEnvelope;
    const own = doc && typeof doc === "object" && !Array.isArray(doc) ? doc.sato_agent : null;
    return own && typeof own === "object" && own.schema === 1 && typeof own.result === "string" ? doc : null;
  } catch {
    return null;
  }
}

/**
 * The status of a run that started. A stopped process, output that is not the
 * kit's document, an exit code or a result word this bridge does not know, and
 * a document that says "unknown" are all "unconfirmed".
 */
export function statusOf(run: CliRun, envelope: KitEnvelope | null): BridgeStatus {
  if (run.stopped || !envelope || run.exitCode === null) return "unconfirmed";
  const byExit = BY_EXIT[run.exitCode];
  const byWord = BY_WORD[envelope.sato_agent.result];
  if (!byExit || !byWord || byExit === "unconfirmed" || byWord === "unconfirmed") return "unconfirmed";
  if (byExit === byWord) return byExit;
  // They disagree: never "ok" unless both say so.
  return byExit === "ok" ? byWord : byExit;
}

const HEX_TX = /^0x[0-9a-fA-F]{64}$/;
const BASE58_SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

/** A transaction id among the kit's own top-level fields. */
function hasReference(envelope: KitEnvelope | null): boolean {
  if (!envelope) return false;
  return ["tx", "tx_hash", "hash", "signature"].some((k) => {
    const v = envelope[k];
    return typeof v === "string" && (HEX_TX.test(v) || BASE58_SIG.test(v));
  });
}

const stage = (state: OutcomeStage["state"], note: string): OutcomeStage => ({ state, at: null, note });

function all(state: "no" | "unknown", note: string, may_repeat: boolean, error: ErrorCode | null): BridgeOutcome {
  return { signed: stage(state, note), sent: stage(state, note), confirmed: stage(state, note), delivered: stage(state, note), may_repeat, error };
}

export type OutcomeInput = {
  status: BridgeStatus;
  ran: boolean;
  dryRun: boolean;
  code: string | null;
  envelope: KitEnvelope | null;
};

/** Codes of calls the bridge did not run because an earlier run of the same thing may have sent it. */
const EARLIER_RUN = ["repeat_of_unconfirmed", "job_id_used"];

function errorCodeFor(status: BridgeStatus, code: string | null, envelope: KitEnvelope | null): ErrorCode {
  if (code !== null && EARLIER_RUN.includes(code)) return "uncertain_send";
  if (code === "not_configured" || code === "not_in_kit") return "not_configured";
  const rules = Array.isArray(envelope?.refused) ? (envelope.refused as Array<{ rule?: unknown }>).map((r) => r?.rule) : [];
  if (status === "refused" && (code === "kit_stopped" || rules.includes("kit_stopped"))) return "kit_stopped";
  if (status === "refused" && (code === "module_not_enabled" || rules.includes("module_not_enabled"))) return "module_not_enabled";
  return status === "refused" ? "policy_refused" : status === "needs_owner" ? "approval_required"
    : status === "usage" ? "invalid_input" : status === "unconfirmed" ? "uncertain_send" : "error";
}

/** The library's outcome words for a spending command. */
export function outcomeFor(input: OutcomeInput): BridgeOutcome {
  const { status, ran, dryRun, envelope } = input;
  const error = status === "ok" ? null : errorCodeFor(status, input.code, envelope);
  // Proof that nothing was signed: the kit was not run, it could not read the
  // command, or it was asked for a dry run and answered.
  if (!ran && input.code !== null && EARLIER_RUN.includes(input.code)) return all("unknown", "Not run again: an earlier run of it may have signed or sent it.", false, error);
  if (!ran) return all("no", "The kit was not run for this call.", false, error);
  if (status === "usage") return all("no", "The kit could not read the command, so nothing ran.", false, error);
  if (dryRun && envelope && status !== "unconfirmed") return all("no", "A dry run signs and sends nothing.", true, error);

  const existing = envelope?.existing === true;
  const job = existing ? (envelope?.job as { state?: unknown } | undefined) : undefined;
  if (status === "ok") {
    const seen = hasReference(envelope) || job?.state === "settled";
    const note = seen ? (existing ? "The kit has this job on record as settled. It was not done again." : "The kit's answer names a transaction.")
      : "The kit said ok and this answer names no transaction. Read its fields, or `history`.";
    const state = seen ? "yes" : "unknown";
    return {
      signed: stage(state, note),
      sent: stage(state, note),
      confirmed: stage("unknown", "The bridge does not read the chain. See the kit's own fields."),
      delivered: stage("unknown", "The bridge does not check what arrived."),
      may_repeat: false,
      error,
    };
  }
  if (status === "refused" || status === "needs_owner") {
    const note = status === "refused" ? "The kit refused what was asked and did not do it." : "The kit is waiting for the owner and did not do what was asked.";
    return {
      // An earlier step of the same run (a token approval) can have been signed.
      signed: stage("unknown", "The kit's message says when a step before this one was signed."),
      sent: stage("no", note),
      confirmed: stage("no", note),
      delivered: stage("no", note),
      may_repeat: false,
      error,
    };
  }
  return all("unknown", status === "unconfirmed" ? "It may have been signed or sent. Do not send it again; look it up first."
    : "The kit did not finish. Follow its next step before doing anything again.", false, error);
}
