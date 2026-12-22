// INTENT builder. What execute throws once a payload has reached the signer.
//
// Two errors, both COUNTED in the daily USD total and neither ever resent:
//   UncertainSendError    the signer threw without proving nothing was sent;
//   SentNotRecordedError  the send succeeded, but its receipt was not written.
// sendErrorDetails() is the one reader every door (CLI, MCP, adapters) uses.
//
// The CLI loads this file at its start, so it must not load viem. The Solana codec needs node:crypto only.
import { base58Decode, isEd25519KeyPair } from "./solana/codec.js";
import type { Receipt } from "./spec/index.js";
import type { PaymentState } from "./x402/record.js";

/** What a send gives back; each kind of payload fills one field. */
export type SendReference = {
  tx_hash?: string;
  safe_tx_hash?: string;
  signature?: string;
  typed_data_signature?: string;
};

// These run on text a stranger can choose (a contract's revert reason), so their cost must stay linear in its length.
// Here the lookbehind does that: one try per run of scheme characters, not one per character. $1 is what stood before the URL.
const URL_RE = /(?<![a-z0-9+.-])([0-9+.-]*)([a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+)/gi;
const HEX_RUN_RE = /(?:0x)?[0-9a-f]{32,}/gi;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const LONG_RUN = 100;
const LONG_RUN_RE = new RegExp(`(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{${LONG_RUN},}`, "g");
/** A whole base58 run that can hold 64 bytes: a Solana signature, or a secret key. */
const BASE58_RUN_RE = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{80,}/g;
/**
 * How many places in one message are tried for a secret key. Each costs a decode
 * and a key derivation, and a stranger can fill a message with them. A lone
 * signature takes about 3, so over a hundred are read. A run that is not read
 * to its end is removed: it could hold a key.
 */
const MAX_KEY_TRIES = 400;
type Tries = { left: number };

/** The most base58 characters n bytes can take. When the first byte is not zero, they take at least as many as n - 1 bytes can. */
const base58Length = (n: number): number => Math.floor((n * 8) / Math.log2(58)) + 1;

/**
 * What stands in place of a base58 run. A key pair is looked for at every place
 * in it, not only in the run as a whole: the letters of an escape before the key
 * ("\n", "%0A") or a word written against it are base58 as well.
 */
function base58Run(run: string, tries: Tries): string {
  // LONG_RUN_RE would remove it, but HEX_RUN_RE goes first and could cut it into pieces too short for that.
  if (run.length >= LONG_RUN) return "[data removed]";
  for (let at = 0; at < run.length; at++) {
    let zeros = 0; // each leading "1" is a byte of zero
    while (run[at + zeros] === "1") zeros++;
    const from = at + zeros;
    for (let end = from + base58Length(64 - zeros); end >= from + base58Length(63 - zeros); end--) {
      if (end > run.length) continue;
      if (tries.left-- <= 0) return "[data removed]";
      if (isEd25519KeyPair(base58Decode(run.slice(at, end)))) return "[key removed]";
    }
  }
  return run;
}

const redactRuns = (text: string, tries: Tries): string =>
  text
    .replace(BASE58_RUN_RE, (run) => base58Run(run, tries))
    .replace(HEX_RUN_RE, (hex) => (ADDRESS_RE.test(hex) ? hex : "[hex removed]"))
    .replace(LONG_RUN_RE, "[data removed]");

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What `clean` returns, or a fixed sentence when it throws: that error could quote the very text being cleaned. */
function cleaned(clean: () => string): string {
  try {
    return clean();
  } catch {
    return "the error's text could not be cleaned, so it is not shown";
  }
}

/** Text with whole URLs, long hex and long base64/base58 runs taken out (see publicMessage). `keep` lists exact strings that stay. */
export function redactText(text: string, keep: readonly string[] = []): string {
  return cleaned(() => redacted(text, keep));
}

function redacted(text: string, keep: readonly string[]): string {
  const noUrls = text.replace(URL_RE, (_all, before: string, url: string) => before + (keep.includes(url) ? url : "[url removed]"));
  const tries = { left: MAX_KEY_TRIES };
  if (keep.length === 0) return redactRuns(noUrls, tries);
  // Only where it stands alone: a kept string inside a longer run would cut that run into pieces too short to be seen as one.
  const any = [...keep].sort((a, b) => b.length - a.length).map(escaped).join("|");
  return noUrls.split(new RegExp(`(?<![A-Za-z0-9+/=_-])(${any})(?![A-Za-z0-9+/=_-])`)).map((part, i) => (i % 2 ? part : redactRuns(part, tries))).join("");
}

/**
 * The RPC addresses an error, or what caused it, holds in `url`: viem sets that
 * field on every error that names the RPC. Never read from the text, where a
 * contract or a server could name the words to remove. For the same reason the
 * direct cause of an OffchainLookupError is passed over: that request went to a
 * gateway the contract chose.
 */
function rpcAddresses(e: unknown): string[] {
  const urls: string[] = [];
  let cur = e;
  let gateway = false;
  for (let i = 0; cur instanceof Error && i < 10; i++) {
    const url = (cur as { url?: unknown }).url;
    if (typeof url === "string" && !gateway) urls.push(url);
    gateway = cur.name === "OffchainLookupError";
    cur = cur.cause;
  }
  return urls;
}

/**
 * `text`, taken from the error `e`, redacted (see redactText). viem also quotes
 * the RPC's own words, which can repeat the key without the rest of the address,
 * so the parts of any address the error names go too.
 */
export function redactFrom(e: unknown, text: string, keep: readonly string[] = []): string {
  return cleaned(() => redactText(withoutAddresses(text, rpcAddresses(e)), keep));
}

function ownText(e: unknown): string {
  const short = (e as { shortMessage?: unknown } | null | undefined)?.shortMessage;
  return typeof short === "string" && short !== "" ? short : e instanceof Error ? e.message : String(e);
}

/**
 * An error's message with what must not travel taken out: whole URLs (an RPC URL
 * often carries its API key in the path), hex runs of 32 characters or more
 * except a 20-byte address (so a 32-byte key goes, and a transaction hash with
 * it), base64/base58 runs of 100 or more (a signed transaction), and a Solana
 * secret key in base58, with whatever is written against it. A Solana signature
 * stays: it is what an owner looks a payment up by. viem's `shortMessage` is used when there is one, because its
 * full message repeats the RPC URL and the request body.
 */
export function publicMessage(e: unknown): string {
  return cleaned(() => redactFrom(e, ownText(e)));
}

const READABLE = Symbol.for("@satohub/kit:readable");

/**
 * Marks exact strings in one of the KIT'S OWN errors that a person needs to act
 * on it and that redaction would take for a secret: a file path, the hash of an
 * earlier send, the request_id or URL the caller gave. Never pass text that came
 * from an RPC, a signer or another service.
 */
export function withReadable<E extends Error>(e: E, ...parts: ReadonlyArray<string | null | undefined>): E {
  const had = (e as { [READABLE]?: string[] })[READABLE] ?? [];
  const all = [...had, ...parts.filter((p): p is string => typeof p === "string" && p !== "")];
  return Object.defineProperty(e, READABLE, { value: all, enumerable: false, configurable: true });
}

/** The path a failed file operation names. Not a socket's: that is not the kit's own file. */
function filePath(e: { errno?: unknown; syscall?: unknown; path?: unknown }): string | null {
  if (typeof e.errno !== "number" || typeof e.syscall !== "string" || typeof e.path !== "string") return null;
  return /^(connect|bind|listen|getaddrinfo)$/.test(e.syscall) ? null : e.path;
}

/** What withReadable marked, the kit's lock file (`lock_path`, set by withFileLock) and file paths, on an error or on what caused it. */
export function readableParts(e: unknown): string[] {
  const parts: unknown[] = [];
  let cur = e;
  for (let i = 0; cur instanceof Error && i < 10; i++) {
    const x = cur as Error & { [READABLE]?: string[]; lock_path?: unknown; errno?: unknown; syscall?: unknown; path?: unknown };
    parts.push(...(x[READABLE] ?? []), x.lock_path, filePath(x));
    cur = x.cause;
  }
  return [...new Set(parts.filter((p): p is string => typeof p === "string" && p !== ""))];
}

/**
 * publicMessage, except that what the kit itself marked as readable stays: the
 * file a person has to find is of no use as "[data removed]". An RPC's or a
 * signer's error carries no such mark, so it is redacted in full.
 */
export function storeMessage(e: unknown): string {
  return cleaned(() => redactFrom(e, ownText(e), readableParts(e)));
}

/**
 * The message every door (CLI, MCP, adapters) gives for an error. A send error
 * worded itself already and keeps its hash. Anything else is storeMessage, plus
 * the HTTP status when an RPC answered with one: viem names it only in the full
 * message, next to the URL.
 */
export function doorMessage(e: unknown): string {
  if (sendErrorDetails(e)) return e instanceof Error ? e.message : String(e);
  const message = storeMessage(e);
  let cur = e;
  for (let i = 0; cur instanceof Error && i < 10; i++) {
    const status = (cur as { status?: unknown }).status;
    if (cur.name === "HttpRequestError" && typeof status === "number") return `${message} (the RPC answered HTTP ${status})`;
    cur = cur.cause;
  }
  return message;
}

/**
 * Text that passed through something holding `urls` (an endpoint's own words, a
 * provider's output), without those addresses, their host, and the parts of them
 * that can be a key: a user name or password of 8 characters or more, and a path
 * or query part of 16 or more. Each goes as written and percent-decoded. Other
 * addresses in the text stay.
 */
export function withoutAddresses(text: string, urls: Iterable<string>): string {
  // Plain search, longest first, and no pattern: an error about a pattern quotes it, address included.
  return cleaned(() => addressParts(urls).reduce((left, part) => left.split(part).join("[rpc address removed]"), text));
}

/** `s` with its percent codes decoded; the malformed ones stay as they are. */
const decoded = (s: string): string =>
  s.replace(/(?:%[0-9a-f]{2})+/gi, (codes) => {
    try {
      return decodeURIComponent(codes);
    } catch {
      return codes;
    }
  });

function addressParts(urls: Iterable<string>): string[] {
  const found = new Set<string>();
  for (const url of urls) {
    const [, user = "", host = "", rest = ""] = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:([^/?#@]*)@)?([^/?#]*)(.*)$/is.exec(url) ?? [];
    found.add(url);
    for (const h of [host, host.replace(/:\d+$/, "")]) if (/[.:]/.test(h)) found.add(h);
    for (const part of user.split(":")) if (part.length >= 8) found.add(part);
    for (const part of [rest, ...rest.split(/[/?&=#]/)]) if (part.length >= 16) found.add(part);
  }
  for (const part of [...found]) found.add(decoded(part));
  found.delete("");
  return [...found].sort((a, b) => b.length - a.length);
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
  /** Solana: the signature the signer or the RPC returned, when it is not one of what the kit asked for or sent. Absent otherwise. */
  declare readonly unmatched_signature?: string;
  /** Solana: the signature of the transaction the kit itself sent, when the RPC then named another. Absent otherwise. */
  declare readonly sent_signature?: string;
  /** An x402 payment: what the kit knows of it. Absent otherwise. */
  declare readonly payment?: PaymentState;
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
  /** An x402 payment: what the kit knows of it, and the resource when it came. Absent otherwise. */
  declare readonly payment?: PaymentState;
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
  /** An x402 payment only: signed, sent, settled and delivered, each on its own. */
  payment?: PaymentState;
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
  if (typeof x.payment === "object" && x.payment !== null) out.payment = x.payment;
  return out;
}
