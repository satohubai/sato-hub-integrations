// What an outcome record may repeat of the text and terms it is made from.
//
// It is made to be read, pasted and logged, so it leaves out what the stored
// intent can hold and nobody else should see: signed data, keys, codes, and any
// address with a path (an RPC or a paid URL often carries a key in it).
import { redactText } from "../send-errors.js";
import { isPubkey } from "../solana/codec.js";

const LEFT_OUT = "[left out]";
/** Longer than a word, a symbol or an amount with a unit; a key or a code is found among these. */
const RUN_RE = /[A-Za-z0-9+/=_-]{16,}/g;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
/** A field with such a name is left out whole, whatever it holds. `token` alone is an asset here, so it stays. */
const PRIVATE_NAME_RE = /secret|private|mnemonic|seed|phrase|pass(?!port)|cred(?!it)|jwt|otp(?!r|ool)|signature|signed|auth|bearer|cookie|session|recovery|claim|code|pin$|key|rpc|policy|header|calldata|^data$/i;
const MAX_TEXT = 600;
const MAX_ITEMS = 40;
const MAX_DEPTH = 4;

const cut = (s: string): string => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}...` : s);

/** Text without URLs, long hex, signed data or anything else that mixes letters and digits like a key does. Addresses and plain numbers stay. */
export function cleanText(text: string): string {
  const runs = redactText(text).replace(RUN_RE, (run) =>
    EVM_ADDRESS_RE.test(run) || isPubkey(run) || !(/[0-9]/.test(run) && /[A-Za-z]/.test(run)) ? run : LEFT_OUT);
  return cut(runs.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " "));
}

/**
 * Text with each of `parts` taken out wherever it stands. For what no pattern
 * can tell from a word. Every place is found in the text as it was, so a part
 * that overlaps another, or itself, leaves no end of either behind.
 */
export function without(text: string, parts: readonly unknown[]): string {
  const spans: [number, number][] = [];
  for (const part of parts) {
    if (typeof part !== "string" || part === "") continue;
    for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) spans.push([at, at + part.length]);
  }
  let out = "";
  let end = 0;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    if (from > end || end === 0) out += text.slice(end, from) + LEFT_OUT;
    end = Math.max(end, to);
  }
  return out + text.slice(end);
}

/** A short name (a venue, a chain) as it is, or null when it is anything else. */
export const cleanName = (v: unknown): string | null => (typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,39}$/.test(v) && cleanText(v) === v ? v : null);

/** scheme, host and port of a URL; null when it is none. */
export function originOf(url: unknown): string | null {
  try {
    const { origin, protocol } = new URL(String(url));
    return protocol === "https:" || protocol === "http:" ? origin : null;
  } catch {
    return null;
  }
}

/** Terms as plain data, with private fields left out and every string cleaned. `skip`: names shown elsewhere. */
export function cleanTerms(v: unknown, skip: readonly string[] = [], depth = 0): unknown {
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") return cleanText(v);
  if (typeof v !== "object" || depth >= MAX_DEPTH) return LEFT_OUT;
  if (Array.isArray(v)) return [...v.slice(0, MAX_ITEMS).map((x) => cleanTerms(x, skip, depth + 1)), ...(v.length > MAX_ITEMS ? [LEFT_OUT] : [])];
  const out: Record<string, unknown> = {};
  for (const [name, x] of Object.entries(v).slice(0, MAX_ITEMS)) {
    if (skip.includes(name)) continue;
    const shown = cleanText(name);
    out[shown] = PRIVATE_NAME_RE.test(name) || shown !== name ? LEFT_OUT : cleanTerms(x, skip, depth + 1);
  }
  if (Object.keys(v).length > MAX_ITEMS) out[LEFT_OUT] = LEFT_OUT;
  return out;
}
