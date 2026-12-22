// What the kit keeps about one x402 payment, and what that record proves.
//
// The record is a list of events, each written before the step it announces:
//   claim      one authorization, written once, BEFORE the signer is asked;
//   signature  what the signer returned, after it was checked;
//   sending    a paid request is about to leave; `held`: it did not leave after all;
//   unsent     the execute that made the claim ended before any request, and says so;
//   answer     what the seller answered to it;
//   paid       the kit read on chain that the payment settled;
//   unused     the kit read on a finalized block that it can no longer settle.
//
// `signature` is a bearer payment instruction: whoever has it can settle that one
// payment. It stays in the store's file. Nothing here puts it in a result.
//
// Only `held` and `unsent` prove that nothing was sent. That there is no `sending`
// line proves nothing: the execute that made the claim may be at its signer now.
// Nor does a receipt: it does not say which execute wrote it, and on a store that
// forgets who took an intent it can be another one's than the one at the signer.
//
// Each event carries an HMAC under the kit's intent secret. A line that fails it
// is never used, and the facts it may have changed become "unknown". A line that
// is gone leaves no such mark. One missing before a later `sending` shows in that
// one's `nth`. One missing at the end shows nowhere: mostly it takes a proof away,
// but when the lines of a second request are cut off after a first one that was
// answered, the record reads as if there had been only the first ("delivered: no"
// can then be wrong). `settled` never rests on that: it comes from the chain.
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
  /** `nth`: 1 for the first request, and so on. Two processes that ask at once can write the same one. */
  | { type: "sending"; attempt: string; nth: number }
  | { type: "held"; attempt: string }
  /** Written once, by the execute that wrote the claim. `signed` "no": its signer signed nothing either. */
  | { type: "unsent"; signed: "no" | "unknown" }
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
  /** The execute that made the claim ended without a request. null = it did not say so. */
  unsent: { signed: "no" | "unknown" } | null;
  paid: PaidEvent | null;
  /** Only one that fits the claim: same nonce and chain, on a block later than the authorization's end. */
  unused: UnusedEvent | null;
  /** A line fails its HMAC, cannot be read, or is seen to be missing: whatever it said is not known. */
  damaged: boolean;
};

/** Whether `u` proves that the authorization of `c` can no longer be used. */
export function provesUnused(c: ClaimEvent, u: UnusedEvent): boolean {
  return u.nonce === c.nonce && u.chain_id === c.chain_id && /^\d+$/.test(u.block_timestamp) && BigInt(c.valid_before) < BigInt(u.block_timestamp);
}

/** `entries` is null when the store has no record of a payment for this intent. */
export function readPayment(secret: Uint8Array, intent_id: string, entries: readonly PaymentEntry[] | null): StoredPayment {
  const p: StoredPayment = { claim: null, signature: null, sends: [], unsent: null, paid: null, unused: null, damaged: false };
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
    else if (e.type === "sending") {
      if (!p.signature || !(e.nth <= p.sends.length + 1)) p.damaged = true; // a line before this one is gone
      p.sends.push({ attempt: e.attempt, held: false, answer: null });
    } else if (e.type === "unsent") p.unsent = { signed: e.signed };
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

/** The execute that made the authorization says that nothing signed it, and nothing here says otherwise. */
const nothingSigned = (p: StoredPayment): boolean => p.unsent?.signed === "no" && !p.signature && p.sends.length === 0;

/** Whether the store keeps anything about a payment for this intent, damaged or not. */
export const hasRecord = (p: StoredPayment): boolean => p.claim !== null || p.damaged;

/**
 * Whether a payment's own record lets its USD out of the daily total: it ran out
 * unused, or it is `refused` and the record says that nothing was signed. A
 * `refused` receipt alone is not enough: the authorization on record can be
 * another execute's. The total (usdSpentToday in kit.ts) and `counted` both ask this.
 */
export const releasesUsd = (p: StoredPayment, refused: boolean): boolean => p.unused !== null || (refused && nothingSigned(p));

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
  /**
   * Whether a paid request left the kit for the seller. "no" only when the
   * execute that was to send it says that it did not, and is over. While one may
   * still be at its signer, or stopped without saying, it is "unknown".
   */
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
  /** This kit is paying it at this moment. Another process that is shows only in the record. */
  in_flight: boolean;
};

export function paymentState(
  intent: { intent_id: string; url: string; network: string; asset: string; amount: string; pay_to: string; payer: string | null },
  p: StoredPayment,
  at: IntentStanding,
  chainNote?: string,
  resource?: PaidResource | null,
): PaymentState {
  const open = p.damaged || at.in_flight; // something is not known yet, or not any more
  // Nothing was signed: no authorization was ever made, or the execute that made one says that nothing signed it.
  const never = !open && (p.claim
    ? nothingSigned(p)
    : at.refused || at.expired || !at.consumed);
  const known = (v: YesNoUnknown): YesNoUnknown => (open && v !== "yes" ? "unknown" : v);
  const live = p.sends.filter((s) => !s.held);
  const held = p.unsent !== null || p.sends.length > live.length;
  const answers = live.flatMap((s) => (s.answer ? [s.answer] : []));
  const last = answers.at(-1) ?? null;

  let signed: YesNoUnknown = "unknown";
  let sent: YesNoUnknown = "unknown";
  let settled: YesNoUnknown = "unknown";
  let delivered: YesNoUnknown = "unknown";
  if (never) signed = sent = settled = delivered = "no";
  else if (p.claim) {
    if (p.signature) signed = "yes";
    sent = known(answers.length > 0 ? "yes" : live.length === 0 && held ? "no" : "unknown");
    settled = p.paid ? "yes" : p.unused ? "no" : "unknown";
    const got = answers.map((a) => a.delivered);
    delivered = known(got.includes("yes") ? "yes" : sent === "no" ? "no" : live.length === 0 || live.length > answers.length || got.includes("unknown") ? "unknown" : "no");
  }
  // As the daily total counts it (usdSpentToday in kit.ts).
  const counted = at.in_flight || (hasRecord(p) ? !releasesUsd(p, at.refused) : at.consumed && !at.refused && !at.expired);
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
    next: nextStep({ never, at, p, sent, settled, delivered, counted, live: live.length > 0, here: Boolean(resource) }),
    ...(resource ? { resource } : {}),
  };
}

/** `live`: a request may have left, so there is something to ask again with. `here`: this answer carries the resource. */
function nextStep(s: { never: boolean; at: IntentStanding; p: StoredPayment; sent: YesNoUnknown; settled: YesNoUnknown; delivered: YesNoUnknown; counted: boolean; live: boolean; here: boolean }): string {
  if (s.never) {
    return s.at.consumed || s.at.refused || s.at.expired ? "Nothing was signed or sent. Prepare a new payment if it is still wanted."
      : "Nothing was signed yet: this intent has not been executed.";
  }
  if (s.at.in_flight) return "This is being paid right now. Do not pay again: look again later.";
  const again = (what: string) => (s.p.signature && s.live
    ? ` ${what} can be asked for again with the same authorization, which signs nothing new${s.settled === "yes" ? "" : " and can settle this payment if it has not settled"}.` : "");
  if (s.delivered === "yes") {
    const got = s.here ? "Delivered, in this answer only: the kit does not keep the body." : "The seller delivered the resource, and the kit does not keep the body.";
    if (s.settled === "no") return `${got} The authorization ran out unused, so nothing was paid with it, and it cannot be used to ask again.`;
    const paid = s.settled === "yes" ? "It is paid: do not pay again." : "The payment is not confirmed on chain; look again later, and do not pay again.";
    return `${got} ${paid}${s.here ? "" : again("If the resource was lost, it")}`;
  }
  if (s.settled === "no") return "The authorization ran out unused, so nothing was paid with it. Prepare a new payment if it is still wanted.";
  if (s.settled === "yes") return `Paid, and the resource has not arrived. Do not pay again.${again("The resource")}`;
  if (s.sent === "no") return `The kit did not send what may have been signed, and does not send it later.${s.counted ? " Its USD stays counted until the chain shows that it ran out unused: look again after valid_before." : ""}`;
  if (!s.live) return "This may still be being paid by another process, or the one that was paying it stopped. Do not pay again: look again later.";
  return `It is not known whether this was paid. Do not pay again: look again later.${again("The resource")}`;
}
