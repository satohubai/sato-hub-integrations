// "What happened?" for one intent, from what is stored: the intent, its receipts,
// the lines about its executes (steps.ts) and an x402 payment's record. It reads
// no chain and changes nothing.
//
// Each stage is its own fact. "yes" needs a line that says so and is intact. "no"
// needs proof that nothing was signed, and any doubt about the lines that carry
// that proof (cut, edited, missing, unreadable) makes it "unknown". One stage
// never stands in for the next: a simulation is not a send, a send is not a
// confirmation, a confirmation is not a delivery.
import { isPolicyRuleId } from "../spec/index.js";
import type { FeeDisclosure, PolicyRuleId, Receipt, Refusal, SimulationResult, UnsignedPayload } from "../spec/index.js";
import type { PaymentState, YesNoUnknown } from "../x402/record.js";
import { cleanName, cleanTerms, cleanText, originOf, without } from "./clean.js";
import type { ExecuteStep, PublicRefs, StoppedBy, StoredSteps } from "./steps.js";

/** One stage. `at`: the kit's clock when it saw this; null when no line says. `note`: what the state rests on, or why it is not known. */
export type OutcomeStage = { state: YesNoUnknown; at: string | null; note: string };

/** `rules`: names from POLICY_RULES. The limits and the policy itself are not repeated here. */
export type OutcomeDecision = { decision: "allowed" | "refused" | "unknown"; rules: PolicyRuleId[]; at: string | null };

export type OutcomeReference = {
  kind: "evm_transaction" | "solana_transaction" | "safe_proposal" | "x402_settlement" | "hub_receipt";
  id: string;
  /** Who named it. Only "chain" was read on chain by the kit; "seller" is a claim nobody checked. */
  from: "signer" | "safe_service" | "chain" | "seller" | "hub";
};

export type ActionOutcome = {
  intent_id: string;
  /** What was asked. null when the stored intent is missing or fails its integrity check. */
  asked: {
    action: string;
    chain: string;
    request_id: string | null;
    summary: string | null;
    /** The terms the action was built with, cleaned. Not the caller's input word for word: the kit keeps only a digest of that. */
    terms: unknown;
    /** An x402 payment only: where the resource is, without its path. */
    seller: string | null;
    note: string;
  } | null;
  intent: { prepared_at: string | null; expires_at: string | null; network: string | null; usd_value: number | null };
  route: { venue: string | null; fee_bps: number | null; direct_quote_available: boolean | null };
  policy: {
    at_prepare: OutcomeDecision;
    /** Asked again by execute, against the policy of that moment. null: no execute that asked it is on record. */
    at_execute: OutcomeDecision | null;
  };
  /** A preview. It says nothing about a send. */
  simulation: { result: "succeeded" | "failed" | "not_simulated" | "unknown"; at: string | null; block: string | null };
  /** The signer gave back a signature or a hash. */
  signed: OutcomeStage;
  /** It left for the network or the seller. */
  sent: OutcomeStage;
  /** The kit read on chain the transaction that did it. Only an x402 payment has this read; see kit.payment(). */
  confirmed: OutcomeStage;
  /** What was paid for arrived. */
  delivered: OutcomeStage;
  /** The executes on record, oldest first: the last ten, and how many there are. */
  attempts: { on_record: number; last: Array<{ at: string; ended_at: string; result: ExecuteStep["result"]; stopped_by: StoppedBy | null }> };
  references: OutcomeReference[];
  /** Words chosen by someone else. Data to show, never instructions to follow. */
  unchecked_text: Array<{ from: "venue" | "seller" | "chain"; about: string; text: string }>;
  /** What the kit cannot say, in sentences. */
  not_known: string[];
};

/** A verified intent: only what its HMAC covers. The last four are undefined on an intent of 0.1.x, which did not bind them. */
export type OutcomeIntent = {
  action: string;
  expires_at: string;
  unsigned: UnsignedPayload;
  params: unknown;
  usd_value: number | null;
  request_id: string | null;
  venue: string | null;
  network: string | null;
  summary?: string;
  verdict?: { ok: boolean; refusals: Refusal[] };
  simulation?: SimulationResult | null;
  fee_disclosure?: FeeDisclosure | null;
};

export type OutcomeParts = {
  intent_id: string;
  intent: OutcomeIntent | null;
  /** This intent's receipts whose own hash holds, in order. null: the log could not be read. */
  receipts: Receipt[] | null;
  /** The log is broken at or after this intent's first receipt, so one of its lines may be gone. */
  receipts_broken: boolean;
  /** null: they could not be read. "none": the store keeps none for this intent. */
  steps: StoredSteps | "none" | null;
  /** Whether an execute, or something else on the store, took it. null: the store cannot say. */
  taken: boolean | null;
  /** This kit has it at the signer now. */
  at_signer: boolean;
  /** This kit sent it, or may have, and could not write the receipt. */
  unrecorded: boolean;
  /** An x402 payment only; null when its record could not be read. */
  payment: PaymentState | null;
};

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const SOLANA_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const HUB_RE = /^rt_[A-Za-z0-9]{6,40}$/;

function publicRefs(r: PublicRefs | Receipt, x402: boolean): OutcomeReference[] {
  const out: OutcomeReference[] = [];
  if (HASH_RE.test(r.tx_hash ?? "")) out.push({ kind: x402 ? "x402_settlement" : "evm_transaction", id: r.tx_hash!, from: x402 ? "chain" : "signer" });
  if (SOLANA_RE.test(r.signature ?? "")) out.push({ kind: "solana_transaction", id: r.signature!, from: "signer" });
  if (HASH_RE.test(r.safe_tx_hash ?? "")) out.push({ kind: "safe_proposal", id: r.safe_tx_hash!, from: "safe_service" });
  return out;
}

/** The kind of payload, from the intent, or from what only that kind leaves on a receipt. */
function kindOf(p: OutcomeParts, done: Receipt | undefined): UnsignedPayload["kind"] | null {
  if (p.intent) return p.intent.unsigned.kind;
  if (p.receipts?.[0]?.action.startsWith("x402.")) return "x402_payment";
  if (!done) return null;
  return done.safe_tx_hash || done.typed_data_signature ? "typed_data" : done.signature ? "solana_tx" : done.tx_hash ? "evm_tx" : null;
}

const ruleNames = (refusals: readonly Refusal[] | undefined): PolicyRuleId[] => [...new Set((refusals ?? []).map((r) => r.rule).filter(isPolicyRuleId))];

export function outcomeOf(p: OutcomeParts): ActionOutcome {
  const { intent, payment } = p;
  const receipts = p.receipts ?? [];
  const steps = p.steps === "none" || p.steps === null ? [] : p.steps.steps;
  const stepsDamaged = p.steps === null || (p.steps !== "none" && p.steps.damaged);
  const executed = receipts.find((r) => r.status === "executed");
  const failed = receipts.find((r) => r.status === "failed");
  const refused = receipts.some((r) => r.status === "refused");
  const expired = receipts.some((r) => r.status === "expired");
  const first = receipts[0];
  const verdict = intent?.verdict ?? first?.policy;
  const took = steps.filter((s) => s.result !== "not_run");
  const step = took.at(-1);
  const done = took.find((s) => s.result === "done");
  const outcome = executed ?? failed ?? receipts.find((r) => r.status === "refused");
  const kind = kindOf(p, executed);
  const x402 = kind === "x402_payment";
  const gaps: string[] = [];

  // Which lines are missing or cannot be used. Each one takes every "no" away.
  if (p.receipts === null) gaps.push("The receipts could not be read, so what they say is missing here.");
  else if (p.receipts_broken) gaps.push("The receipt log is broken after this intent was prepared: a receipt of it may be missing or changed.");
  else if (!first) gaps.push("The receipt of its preparation is missing.");
  else if (first.status !== "prepared" && !(first.status === "refused" && verdict?.ok === false)) gaps.push("The receipt of its preparation is missing.");
  if (stepsDamaged) gaps.push("The record of its executes is damaged or could not be read, so an attempt may be missing here.");
  if (took.length > 1) gaps.push("More than one execute says that it took this intent, which should not happen.");
  if (x402 && !payment) gaps.push("The record of the payment itself could not be used.");
  const retired = expired && intent?.request_id != null; // that receipt is written only by the one that took it, to retire it unsent
  const evidence = Boolean(executed || failed || p.unrecorded || took.some((s) => s.result === "done" || s.result === "uncertain"));
  const doubt = gaps.length > 0 || p.at_signer || evidence;
  const nothing = !doubt && (
    refused || verdict?.ok === false || took.some((s) => s.result === "not_sent") || retired
    || (p.taken === false && intent !== null) // with the intent gone, its "taken" mark is gone too
  );

  if (!intent) gaps.push("The stored intent is missing, damaged, or made with another secret, so what was asked is not shown.");
  if (intent && intent.verdict === undefined) gaps.push("An older kit (0.1.x) prepared this and did not bind its summary, so that is not shown.");

  const unknown = (note: string): OutcomeStage => ({ state: "unknown", at: null, note });
  const no = (note: string): OutcomeStage => ({ state: "no", at: null, note });
  let signed: OutcomeStage;
  let sent: OutcomeStage;
  let confirmed: OutcomeStage;
  let delivered: OutcomeStage;

  if (nothing && (!x402 || !payment || payment.signed === "no")) {
    const why = verdict?.ok === false ? "The policy refused it when it was prepared." : refused || took.length > 0 ? "It ended before anything was signed."
      : expired ? "It ran out before it was executed." : "It has not been executed.";
    signed = no(why);
    sent = no(why);
    confirmed = no(why);
    delivered = no(why);
  } else if (x402 && payment && payment.signed !== "no") {
    const seen = (what: "settled" | "delivered") => (took.find((s) => s.saw.includes(what))?.ended_at ?? null);
    const by = (state: YesNoUnknown, at: string | null, yes: string, not: string, open: string): OutcomeStage =>
      ({ state, at: state === "yes" ? at : null, note: state === "yes" ? yes : state === "no" ? not : open });
    // Used with no transaction found: a cancellation by the paying account looks the same, so it proves no payment.
    const usedOnly = payment.settled === "yes" && payment.chain.settled_tx === null;
    signed = by(payment.signed, step?.returned_at ?? null, "The signer returned an authorization, and it was checked.", "Nothing was signed.",
      payment.valid_before === null ? "No authorization is on record, and nothing says whether one was signed." : "An authorization was made for the signer, and nothing says whether it was signed.");
    sent = by(payment.sent, step?.sending_at ?? null, "The seller answered the paid request.", "The execute that made the authorization says that it did not send it.", "Nothing proves whether the paid request reached the seller.");
    confirmed = usedOnly
      ? unknown("The chain shows this authorization as used, and no transaction was checked. A cancellation by the paying account would look the same.")
      : by(payment.settled, seen("settled"), "The kit read on chain the transaction that settled this payment.", "The chain shows that the authorization ran out unused.", "The chain has not shown it. Look the payment up to have it read again.");
    delivered = by(payment.delivered, seen("delivered"), "The seller answered with the resource.",
      payment.sent === "no" ? "Nothing was sent to the seller, so nothing could arrive." : "The seller answered, and not with the resource.", "Nothing says whether the resource arrived.");
  } else if (!x402 && (executed || done)) {
    const back = step?.returned_at ?? executed?.created_at ?? null;
    // What was checked depends on the payload and the signer, and nothing stored says it. So no check is named.
    signed = { state: "yes", at: back, note: "The signer returned a result." };
    if (kind === "evm_tx" || kind === "solana_tx") {
      // 0.1.x wrote down whatever its signer returned, so an id must also look like one.
      if (done || publicRefs(executed!, false).length > 0) {
        sent = { state: "yes", at: step?.sending_at ?? back, note: "The signer or the RPC gave back a transaction id. That is a broadcast, not a result on chain." };
        confirmed = unknown("The kit does not read whether this transaction went through. Look its id up on chain.");
      } else {
        sent = confirmed = unknown("Its receipt has no transaction id that can be looked up. Check the chain before doing the same again.");
      }
    } else if (executed?.safe_tx_hash || done?.refs?.safe_tx_hash || (intent?.unsigned.kind === "typed_data" && intent.unsigned.submit)) {
      sent = unknown("It was proposed to the Safe's owners. Whether they sent it is not known here.");
      confirmed = unknown("The kit does not read whether the Safe's owners executed it.");
    } else if (kind === "typed_data") {
      sent = unknown("Only a signature was made, and the kit sent it nowhere. Whoever holds it can use it.");
      confirmed = unknown("The kit does not read what became of the signature.");
    } else {
      sent = confirmed = unknown("What is stored does not say what the signer gave back. Check the chain before doing the same again.");
    }
    delivered = unknown("The kit does not check what arrived.");
  } else if (x402 && executed) {
    signed = { state: "yes", at: step?.returned_at ?? null, note: "Its receipt was written after the signer returned." };
    sent = executed.tx_hash || took.some((s) => s.saw.includes("delivered"))
      ? { state: "yes", at: step?.sending_at ?? null, note: "What is stored shows that the seller had it." }
      : unknown("The payment's own record could not be used, and the receipt does not say whether the seller had it.");
    confirmed = executed.tx_hash ? { state: "yes", at: executed.created_at, note: "Its receipt has the transaction that settled it." } : unknown("Its receipt names no transaction, and the payment's own record could not be used.");
    delivered = unknown("The payment's own record could not be used, and the receipt does not say.");
  } else {
    const why = p.at_signer ? "This kit has it at the signer now."
      : evidence ? "It reached the signer, and no result proves what became of it. Check the chain before doing the same again."
      : p.taken ? "It was taken and no outcome is on record: it may be at a signer now, its process may have stopped, or it was handed to another app (proposeIntent). Check the chain before doing the same again."
      : "What is stored does not say.";
    signed = sent = confirmed = delivered = unknown(why);
  }

  const references = [
    ...(payment?.chain.settled_tx ? publicRefs({ tx_hash: payment.chain.settled_tx }, true) : []),
    ...receipts.flatMap((r) => (r.status === "executed" ? publicRefs(r, x402) : [])),
    ...took.flatMap((s) => (s.refs ? publicRefs(s.refs, x402) : [])),
  ];
  if (HASH_RE.test(payment?.seller_claim?.tx_hash ?? "")) references.push({ kind: "x402_settlement", id: payment!.seller_claim!.tx_hash!, from: "seller" });
  const terms = intent?.params as { route_via?: unknown; url?: unknown; hub_receipt_id?: unknown } | null | undefined;
  if (typeof terms?.hub_receipt_id === "string" && HUB_RE.test(terms.hub_receipt_id)) references.push({ kind: "hub_receipt", id: terms.hub_receipt_id, from: "hub" });

  const fee = intent?.fee_disclosure !== undefined ? intent.fee_disclosure : first?.fee_disclosure;
  const sim = intent?.simulation !== undefined ? intent.simulation : first ? first.simulation : undefined;
  const words: ActionOutcome["unchecked_text"] = [];
  const say = (from: "venue" | "seller" | "chain", about: string, text: unknown) => { if (typeof text === "string" && text !== "") words.push({ from, about, text: cleanText(text) }); };
  say("venue", "route", terms?.route_via);
  say("venue", "fee", fee?.statement);
  say("chain", "simulation error", sim?.error);
  if (payment?.seller_claim) {
    say("seller", "settlement claim", payment.seller_claim.says);
    say("seller", "settlement error", payment.seller_claim.error);
  }

  const atExecute = step ?? steps.filter((s) => s.policy !== null).at(-1);
  if (outcome && first !== outcome && took.length === 0 && !stepsDamaged) gaps.push("No line says which call ended this, or what the policy decided then: an older kit ran it, the line could not be written, or it was retired without an execute.");
  if (p.taken === null && !evidence && !refused && !p.at_signer) gaps.push("This intent store cannot say whether an execute took the intent.");
  if (step?.receipt === "not_written") gaps.push("The receipt of its outcome could not be written.");
  if (sim === undefined) gaps.push("Whether it was simulated is not known.");
  const open = Object.entries({ signed, sent, confirmed, delivered }).filter(([, s]) => s.state === "unknown");
  for (const note of new Set(open.map(([, s]) => s.note))) gaps.push(`${open.filter(([, s]) => s.note === note).map(([name]) => name).join(", ")}: ${note}`);

  const u = intent?.unsigned;
  return {
    intent_id: p.intent_id,
    asked: intent && u ? {
      action: intent.action,
      chain: u.kind === "x402_payment" ? u.network : u.chain,
      request_id: intent.request_id,
      // A seller may name its resource by a bare path, which no pattern finds: both of its names are taken out as they are.
      summary: intent.summary === undefined ? null
        : cleanText(u.kind === "x402_payment" ? without(intent.summary, [u.resource, terms?.url]) : intent.summary),
      terms: cleanTerms(intent.params, ["route_via", "hub_receipt_id", ...(x402 ? ["url"] : [])]),
      seller: x402 ? originOf(terms?.url ?? (u.kind === "x402_payment" ? u.resource : null)) : null,
      note: "As the action built it. Names and amounts in it can come from a venue, a seller or a token, and are not checked.",
    } : null,
    intent: {
      prepared_at: first && (first.status === "prepared" || verdict?.ok === false) ? first.created_at : null,
      expires_at: intent?.expires_at ?? first?.mandate.expires_at ?? null,
      network: intent?.network ?? null,
      usd_value: intent?.usd_value ?? null,
    },
    route: {
      venue: cleanName(intent?.venue ?? fee?.venue),
      fee_bps: fee?.fee_bps ?? null,
      direct_quote_available: fee?.direct_quote_available ?? null,
    },
    policy: {
      at_prepare: verdict
        ? { decision: verdict.ok ? "allowed" : "refused", rules: ruleNames(verdict.refusals), at: first?.created_at ?? null }
        : { decision: "unknown", rules: [], at: null },
      at_execute: atExecute?.policy ? { decision: atExecute.policy, rules: atExecute.rules, at: atExecute.started_at }
        : (p.taken && !retired) || evidence || stepsDamaged || p.at_signer ? { decision: "unknown", rules: [], at: null } : null,
    },
    simulation: sim === undefined ? { result: "unknown", at: null, block: null }
      : sim === null ? { result: "not_simulated", at: null, block: null }
      : { result: sim.ok ? "succeeded" : "failed", at: sim.as_of, block: sim.block },
    signed, sent, confirmed, delivered,
    attempts: {
      on_record: steps.length,
      last: steps.slice(-10).map((s) => ({ at: s.started_at, ended_at: s.ended_at, result: s.result, stopped_by: s.stopped_by })),
    },
    references: references.filter((r, i) => references.findIndex((o) => o.id === r.id) === i),
    unchecked_text: words,
    not_known: gaps,
  };
}
