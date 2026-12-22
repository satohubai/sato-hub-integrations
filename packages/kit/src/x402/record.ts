// What the kit keeps about one x402 payment, and what that record proves.
//
// The record is a list of events, each written before the step it announces:
//   claim      one authorization, written once, BEFORE the signer is asked;
//   signature  what the signer returned, after it was checked;
//   sending    a paid request is about to leave; `held`: it did not leave after all;
//   answer     what the seller answered to it;
//   paid       the kit read on chain that the payment settled;
//   unused     the kit read on a finalized block that it can no longer settle.
//
// `signature` is a bearer payment instruction: whoever has it can settle that one
// payment. It stays in the store's file. Nothing here puts it in a result.
//
// Each event carries an HMAC under the kit's intent secret. A line that fails it
// is never used, and the facts it may have changed become "unknown".
import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "../spec/index.js";

/** One stored event. The store keeps it as it is and checks nothing. */
export type PaymentEntry = { event: Record<string, unknown>; mac: string };

export type YesNoUnknown = "yes" | "no" | "unknown";

/** What the seller's settlement header says, cleaned. A claim by the seller, never a proof. */
export type SellerClaim = { says: "settled" | "not_settled" | "pending"; tx_hash: string | null; error: string | null };

export type ClaimEvent = {
  type: "claim";
  payer: string;
  chain: string;
  chain_id: number;
  asset: string;
  domain: { name: string; version: string };
  to: string;
  value: string;
  valid_after: string;
  valid_before: string;
  nonce: string;
  auth_hash: string;
  url: string;
  x402_version: 1 | 2;
  /** The requirement the seller offered, as it wrote it: v2 wants it back unchanged. */
  accepted: Record<string, unknown>;
  resource: unknown;
  extensions: unknown;
};
export type AnswerEvent = { type: "answer"; attempt: string; status: number; delivered: YesNoUnknown; seller_claim: SellerClaim | null };
export type PaidEvent = { type: "paid"; tx_hash: string | null; block: string | null };
export type UnusedEvent = { type: "unused"; nonce: string; chain_id: number; block: string; block_timestamp: string };
export type PaymentEvent =
  | ClaimEvent
  | { type: "signature"; signature: string }
  | { type: "sending" | "held"; attempt: string }
  | AnswerEvent
  | PaidEvent
  | UnusedEvent;

function mac(secret: Uint8Array, intent_id: string, event: unknown): Buffer {
  return createHmac("sha256", secret).update(`sato-kit x402 payment event\n${intent_id}\n${canonicalJson(event)}`, "utf8").digest();
}

export function sealEvent(secret: Uint8Array, intent_id: string, event: PaymentEvent): PaymentEntry {
  const plain = JSON.parse(canonicalJson(event)) as Record<string, unknown>;
  return { event: plain, mac: mac(secret, intent_id, plain).toString("hex") };
}

function holds(secret: Uint8Array, intent_id: string, entry: PaymentEntry): boolean {
  try {
    const got = Buffer.from(String(entry.mac), "hex");
    const want = mac(secret, intent_id, entry.event);
    return got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

/** The events of one payment, read back. */
export type StoredPayment = {
  claim: ClaimEvent | null;
  signature: string | null;
  sends: Array<{ attempt: string; held: boolean; answer: AnswerEvent | null }>;
  paid: PaidEvent | null;
  /** Only one that fits the claim: same nonce and chain, on a block later than the authorization's end. */
  unused: UnusedEvent | null;
  /** A line is missing its HMAC or cannot be read: whatever it said is not known. */
  damaged: boolean;
};

/** Whether `u` proves that the authorization of `c` can no longer be used. */
export function provesUnused(c: ClaimEvent, u: UnusedEvent): boolean {
  return u.nonce === c.nonce && u.chain_id === c.chain_id && /^\d+$/.test(u.block_timestamp) && BigInt(c.valid_before) < BigInt(u.block_timestamp);
}

/** `entries` is null when the store has no record of a payment for this intent. */
export function readPayment(secret: Uint8Array, intent_id: string, entries: readonly PaymentEntry[] | null): StoredPayment {
  const p: StoredPayment = { claim: null, signature: null, sends: [], paid: null, unused: null, damaged: false };
  let unused: UnusedEvent | null = null;
  for (const [i, entry] of (entries ?? []).entries()) {
    if (!holds(secret, intent_id, entry)) {
      p.damaged = true;
      continue;
    }
    const e = entry.event as PaymentEvent;
    if (e.type === "claim") {
      if (i === 0) p.claim = e;
      else p.damaged = true; // claimPayment writes exactly one, first
    } else if (e.type === "signature") p.signature = e.signature;
    else if (e.type === "sending") p.sends.push({ attempt: e.attempt, held: false, answer: null });
    else if (e.type === "held" || e.type === "answer") {
      const send = p.sends.find((s) => s.attempt === e.attempt);
      if (!send) p.damaged = true;
      else if (e.type === "answer") send.answer = e;
      else send.held = true;
    } else if (e.type === "paid") p.paid = p.paid?.tx_hash ? p.paid : e;
    else if (e.type === "unused") unused = e;
    else p.damaged = true;
  }
  if (entries !== null && !p.claim) p.damaged = true;
  if (unused && p.claim && !p.paid && provesUnused(p.claim, unused)) p.unused = unused;
  return p;
}

/** What the seller sent back, for the caller only: it is never stored or logged. Text and bytes chosen by the seller. */
export type PaidResource = { from: "seller, not checked"; content_type: string | null; encoding: "utf8" | "base64"; body: string };

/**
 * Four separate facts about one x402 payment. "unknown" means just that: never
 * read it as "no". `settled` is "yes" only when the kit read it on chain, and
 * "no" only when nothing was signed or the chain shows that the authorization
 * ran out unused.
 */
export type PaymentState = {
  intent_id: string;
  url: string;
  network: string;
  asset: string;
  amount: string;
  pay_to: string;
  /** The paying account, when it is known. */
  payer: string | null;
  signed: YesNoUnknown;
  /** Whether a paid request left this kit for the seller. */
  sent: YesNoUnknown;
  settled: YesNoUnknown;
  delivered: YesNoUnknown;
  /** Whether its USD is held in the daily total, on the days the kit counts a send that may have gone out. */
  counted: boolean;
  /** Unix seconds: after this, by the chain's own clock, the authorization cannot settle. null when none was made. */
  valid_before: number | null;
  /** The HTTP status of the seller's last answer to a paid request. */
  last_status: number | null;
  /** What the seller's settlement header claimed. Not checked by the kit: `settled` is what the kit knows. */
  seller_claim: SellerClaim | null;
  /** What the chain showed, or why it was not read. */
  chain: { settled_tx: string | null; note: string };
  /** What can be done now, in words. */
  next: string;
  /** Only in the answer to the call that received it. */
  resource?: PaidResource;
};

/** What the kit knows of the intent apart from the payment record. */
export type IntentStanding = {
  /** An execute, or something else on the store, took it. */
  consumed: boolean;
  /** Its receipt says refused: nothing was signed or sent. */
  refused: boolean;
  /** It ended unsent (expired). */
  expired: boolean;
};

export function paymentState(
  intent: { intent_id: string; url: string; network: string; asset: string; amount: string; pay_to: string; payer: string | null },
  p: StoredPayment,
  at: IntentStanding,
  chainNote?: string,
): PaymentState {
  const never = at.refused || (!at.consumed && !p.claim) || (at.expired && !p.claim);
  const known = (v: YesNoUnknown): YesNoUnknown => (p.damaged && v !== "yes" ? "unknown" : v);
  const live = p.sends.filter((s) => !s.held);
  const answers = live.flatMap((s) => (s.answer ? [s.answer] : []));
  const last = answers.at(-1) ?? null;

  let signed: YesNoUnknown = "unknown";
  let sent: YesNoUnknown = "unknown";
  let settled: YesNoUnknown = "unknown";
  let delivered: YesNoUnknown = "unknown";
  if (never) signed = sent = settled = delivered = "no";
  else if (p.claim) {
    if (p.signature) signed = "yes";
    sent = known(answers.length > 0 ? "yes" : live.length > 0 ? "unknown" : "no");
    settled = p.paid ? "yes" : p.unused ? "no" : "unknown";
    const got = answers.map((a) => a.delivered);
    delivered = known(got.includes("yes") ? "yes" : sent === "no" ? "no" : live.length > answers.length || got.includes("unknown") ? "unknown" : "no");
  }
  const counted = !never && !p.unused;
  const { intent_id, url, network, asset, amount, pay_to } = intent;
  const claims = answers.flatMap((a) => (a.seller_claim ? [a.seller_claim] : []));
  return {
    intent_id, url, network, asset, amount, pay_to,
    payer: p.claim?.payer ?? intent.payer,
    signed, sent, settled, delivered, counted,
    valid_before: p.claim ? Number(p.claim.valid_before) : null,
    last_status: last?.status ?? null,
    seller_claim: claims.find((c) => c.says === "settled") ?? claims.at(-1) ?? null,
    chain: {
      settled_tx: p.paid?.tx_hash ?? null,
      note: p.paid
        ? `the chain shows this authorization as used${p.paid.tx_hash ? ", by a transfer of this amount to this payee" : "; no transaction was checked, and a cancellation by the paying account would look the same"}`
        : p.unused
          ? `block ${p.unused.block} is finalized and later than the authorization's end, and shows it unused`
          : chainNote ?? "not read in this call",
    },
    next: nextStep({ never, at, signed, sent, settled, delivered, askable: p.signature !== null && live.length > 0 }),
  };
}

function nextStep(s: { never: boolean; at: IntentStanding; signed: YesNoUnknown; sent: YesNoUnknown; settled: YesNoUnknown; delivered: YesNoUnknown; askable: boolean }): string {
  if (s.never) return s.at.refused || s.at.expired ? "Nothing was signed or sent. Prepare a new payment if it is still wanted." : "Nothing was signed yet: this intent has not been executed.";
  if (s.delivered === "yes") {
    return s.settled === "yes" ? "Paid and delivered: nothing is left to do."
      : "Delivered. The payment is not confirmed on chain; look again later, and do not pay again.";
  }
  if (s.settled === "no") return "The authorization ran out unused, so nothing was paid. Prepare a new payment if it is still wanted.";
  const again = s.askable ? " The resource can be asked for again with the same authorization, which signs nothing new." : "";
  if (s.settled === "yes") return `Paid, and the resource has not arrived. Do not pay again.${again}`;
  if (s.sent === "no") return "The kit did not send what may have been signed, and does not send it later. Its USD stays counted until the chain shows that it ran out unused: look again after valid_before.";
  return `It is not known whether this was paid. Do not pay again: look again later.${again}`;
}
