// INTENT builder. What execute throws once a payload has reached the signer.
//
// Two errors, both COUNTED in the daily USD total and neither ever resent:
//   UncertainSendError    the signer threw without proving nothing was sent;
//   SentNotRecordedError  the send succeeded, but its receipt was not written.
// sendErrorDetails() is the one reader every door (CLI, MCP, adapters) uses.
//
// This file imports types only, so the CLI can load it without viem.
import type { Receipt } from "./spec/index.js";

/** What a send gives back; each kind of payload fills one field. */
export type SendReference = {
  tx_hash?: string;
  safe_tx_hash?: string;
  signature?: string;
  typed_data_signature?: string;
};

const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const HEX_RUN_RE = /(?:0x)?[0-9a-f]{32,}/gi;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const LONG_RUN_RE = /[A-Za-z0-9+/=_-]{100,}/g;

/**
 * An error's message with what must not travel taken out: whole URLs (an RPC URL
 * often carries its API key in the path), hex runs of 32 characters or more
 * except a 20-byte address, and base64/base58 runs of 100 or more (a signed
 * transaction). viem's `shortMessage` is used when there is one, because its
 * full message repeats the RPC URL and the request body.
 */
export function publicMessage(e: unknown): string {
  const short = (e as { shortMessage?: unknown } | null | undefined)?.shortMessage;
  const text = typeof short === "string" && short !== "" ? short : e instanceof Error ? e.message : String(e);
  return text
    .replace(URL_RE, "[url removed]")
    .replace(HEX_RUN_RE, (hex) => (ADDRESS_RE.test(hex) ? hex : "[hex removed]"))
    .replace(LONG_RUN_RE, "[data removed]");
}

/**
 * publicMessage for an error of a store or its lock. When the kit's own file
 * lock could not be taken, the person has to find that file, so its path
 * (`lock_path`, set only by withFileLock) stays readable even where it looks
 * like a secret. Everything around it is redacted. Never use this for a
 * signer's or an RPC's error.
 */
export function storeMessage(e: unknown): string {
  const path = (e as { lock_path?: unknown } | null | undefined)?.lock_path;
  if (!(e instanceof Error) || typeof path !== "string" || path === "") return publicMessage(e);
  return e.message.split(path).map(publicMessage).join(path);
}

/**
 * Thrown by execute when the payload reached the signer and the signer threw
 * without proving that nothing was sent (see SignerNotSentError). The send may
 * have gone out, so its USD STAYS COUNTED in the daily total until midnight UTC
 * and the receipt is `failed`. The kit never resends: check the chain (or the
 * signer's own records) before preparing the same action again.
 *
 * `receipt` is null when the `failed` receipt could not be written either.
 *
 * `message` is redacted (see publicMessage). `cause` is the signer's own error,
 * untouched: it can hold an RPC URL with its API key and the signed raw
 * transaction, so do not log it or send it on.
 */
export class UncertainSendError extends Error {
  readonly send_state = "uncertain" as const;
  readonly counted = true as const;
  readonly intent_id: string;
  readonly receipt: Receipt | null;
  constructor(intent_id: string, cause: unknown, receipt: Receipt | null, receiptError?: unknown) {
    super(
      `${publicMessage(cause)} — intent ${intent_id} reached the signer and may have been sent; it stays counted in the daily USD total ` +
        "(state uncertain). The kit does not resend: check the chain before preparing it again." +
        (receipt ? "" : ` Its receipt could not be written (${storeMessage(receiptError)}).`),
      { cause },
    );
    this.name = "UncertainSendError";
    this.intent_id = intent_id;
    this.receipt = receipt;
  }
}

/**
 * Thrown by execute when the signer returned normally and the `executed`
 * receipt could not be written (a held receipt lock, a full disk). The payload
 * WAS sent, or signed when it is typed data with nowhere to post: this error
 * carries the hash or signature the receipt would have held, and is the only
 * place it appears. It stays counted in the daily USD total. `cause` is the
 * receipt log's error.
 */
export class SentNotRecordedError extends Error {
  readonly send_state = "sent" as const;
  readonly counted = true as const;
  readonly intent_id: string;
  readonly receipt = null;
  readonly tx_hash?: string;
  readonly safe_tx_hash?: string;
  readonly signature?: string;
  readonly typed_data_signature?: string;
  constructor(intent_id: string, ref: SendReference, cause: unknown) {
    const named = REFERENCE_FIELDS.filter((k) => typeof ref[k] === "string").map((k) => `${k} ${ref[k]}`).join(", ");
    super(
      `intent ${intent_id} ${ref.typed_data_signature ? "was signed" : "was sent"} (${named || "the signer gave no reference"}), but its receipt could not be ` +
        `written (${storeMessage(cause)}). It stays counted in the daily USD total. Keep that reference, and do not prepare it again.`,
      { cause },
    );
    this.name = "SentNotRecordedError";
    this.intent_id = intent_id;
    for (const k of REFERENCE_FIELDS) if (typeof ref[k] === "string") this[k] = ref[k];
  }
}

const REFERENCE_FIELDS = ["tx_hash", "safe_tx_hash", "signature", "typed_data_signature"] as const;

/** The machine-readable part of a send error, as every door passes it on. Never includes `cause`. */
export type SendErrorDetails = SendReference & {
  code: "uncertain_send" | "sent_not_recorded";
  send_state: "uncertain" | "sent";
  counted: true;
  intent_id: string;
  receipt: Receipt | null;
};

/** The details of an UncertainSendError or SentNotRecordedError, or null for any other error. */
export function sendErrorDetails(e: unknown): SendErrorDetails | null {
  // By shape, not instanceof: a host can hold two copies of this package.
  const x = e as Partial<SendErrorDetails> | null | undefined;
  if (typeof x !== "object" || x === null || x.counted !== true || typeof x.intent_id !== "string") return null;
  if (x.send_state !== "uncertain" && x.send_state !== "sent") return null;
  const out: SendErrorDetails = {
    code: x.send_state === "sent" ? "sent_not_recorded" : "uncertain_send",
    send_state: x.send_state,
    counted: true,
    intent_id: x.intent_id,
    receipt: x.receipt ?? null,
  };
  for (const k of REFERENCE_FIELDS) if (typeof x[k] === "string") out[k] = x[k];
  return out;
}
