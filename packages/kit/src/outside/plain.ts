// Data from outside, taken in as data. plainCopy turns a value into a copy that
// can only be JSON, without running anything the value carries: no getter, no
// proxy trap, no toJSON, no iterator. cleanText is what every outside string
// goes through before a person or a model is shown it.
import { types } from "node:util";

/**
 * Characters a reader does not see or that change the order others are shown in:
 * control, format (zero-width, direction marks, tag characters), default-ignorable
 * (variation selectors, fillers), private-use, unassigned, lone surrogates, line
 * and paragraph separators, and the blank braille cell.
 */
const HIDDEN = "[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u2800]";
const HIDDEN_RUNS_RE = new RegExp(`(?:${HIDDEN}|\\s)+`, "gu");

/** `s` with the hidden characters taken out and nothing in their place: what a word split by them would read as. */
export function withoutHidden(s: string): string {
  return s.replace(new RegExp(HIDDEN, "gu"), "");
}

/** One line of at most `max` characters, with each run of hidden characters and white space turned into one space. */
export function cleanText(value: string, max: number): string {
  // Cut before cleaning too, so a very long string costs no more than a long one.
  const s = value.slice(0, max * 8).replace(HIDDEN_RUNS_RE, " ").trim();
  const chars = Array.from(s); // by code point: a cut never leaves half a character
  return chars.length > max || value.length > max * 8 ? `${chars.slice(0, max).join("")}…` : s;
}

/** A quoted, cleaned, short form of something from outside, for use in a message. */
export function quoted(value: unknown, max = 60): string {
  return typeof value === "string" ? JSON.stringify(cleanText(value, max)) : `a value of type ${value === null ? "null" : typeof value}`;
}

/** Every string and key of a plain value, cleaned. */
export function cleanDeep(value: unknown, max: number): unknown {
  if (typeof value === "string") return cleanText(value, max);
  if (Array.isArray(value)) return value.map((v) => cleanDeep(v, max));
  if (typeof value === "object" && value !== null) {
    // fromEntries defines properties; assigning one named __proto__ would change the object instead.
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [cleanText(k, max), cleanDeep(v, max)]));
  }
  return value;
}

export const PLAIN_MAX_DEPTH = 24;
export const PLAIN_MAX_VALUES = 20_000;
export const PLAIN_MAX_CHARS = 262_144;

export type Plain = { ok: true; value: unknown } | { ok: false; reason: string };

/** `at` is made of property names from outside, so it is quoted, cut and put after the reason. */
class NotPlain extends Error {
  constructor(reason: string, at?: string) {
    super(at === undefined ? reason : `${reason}: ${quoted(at, 80)}`);
  }
}

/** A frozen copy that holds only what JSON can, or the reason there is none. */
export function plainCopy(value: unknown): Plain {
  let values = 0;
  let chars = 0;
  const text = (s: string, at: string) => {
    chars += s.length;
    if (chars > PLAIN_MAX_CHARS) throw new NotPlain(`more than ${PLAIN_MAX_CHARS} characters of text in all`, at);
    return s;
  };
  const copy = (v: unknown, at: string, depth: number): unknown => {
    if (++values > PLAIN_MAX_VALUES) throw new NotPlain(`more than ${PLAIN_MAX_VALUES} values in all`);
    if (depth > PLAIN_MAX_DEPTH) throw new NotPlain(`nested more than ${PLAIN_MAX_DEPTH} levels deep`, at);
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "string") return text(v, at);
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new NotPlain("not a finite number", at);
      return v;
    }
    if (typeof v !== "object") throw new NotPlain(`${typeof v} is not plain data`, at);
    // Before anything is asked of the object: every question to a proxy runs its code.
    if (types.isProxy(v)) throw new NotPlain("a proxy is not plain data", at);
    const own = (key: string | number, where: string): unknown => {
      const d = Object.getOwnPropertyDescriptor(v, key);
      if (!d) throw new NotPlain("missing from its list", where);
      if (!("value" in d) || !d.enumerable) throw new NotPlain("a computed or hidden property is not plain data", where);
      return d.value;
    };
    const proto: unknown = Object.getPrototypeOf(v);
    if (Array.isArray(v)) {
      if (proto !== Array.prototype) throw new NotPlain("not a plain list", at);
      const out: unknown[] = [];
      for (let i = 0; i < v.length; i++) out.push(copy(own(i, `${at}[${i}]`), `${at}[${i}]`, depth + 1));
      if (Reflect.ownKeys(v).length !== v.length + 1) throw new NotPlain("a list with properties of its own is not plain data", at);
      return Object.freeze(out);
    }
    if (proto !== Object.prototype && proto !== null) throw new NotPlain("not a plain object", at);
    const entries: [string, unknown][] = [];
    for (const key of Reflect.ownKeys(v)) {
      if (typeof key !== "string") throw new NotPlain("a symbol key is not plain data", at);
      const where = `${at}.${cleanText(key, 40)}`;
      if (key === "__proto__") throw new NotPlain("this property name is not accepted", where);
      entries.push([text(key, where), copy(own(key, where), where, depth + 1)]);
    }
    return Object.freeze(Object.fromEntries(entries));
  };
  try {
    return { ok: true, value: copy(value, "$", 0) };
  } catch (e) {
    if (e instanceof NotPlain) return { ok: false, reason: cleanText(e.message, 300) };
    throw e;
  }
}
