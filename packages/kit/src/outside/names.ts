// Which names an outside action may not have, and when two names read alike.
//
// The kit finds a built-in action by its exact id or tool name, so an outside
// entry can never be found in its place. What is left is a person or a model
// that takes one for the other: that is what lookAlike is for.
import { ACTION_MODULES, KIT_MODULES } from "../modules.js";
import { META_TOOL_NAMES } from "../surface/tools.js";

/** Letters of other scripts that read as a Latin one in most fonts. Not complete: an outside id itself is ASCII only. */
const READS_AS: Readonly<Record<string, string>> = {
  а: "a", в: "b", с: "c", ԁ: "d", е: "e", һ: "h", і: "i", ј: "j", к: "k", м: "m", н: "h", о: "o", р: "p", ԛ: "q", ѕ: "s", т: "t", у: "y", ѵ: "v", ԝ: "w", х: "x",
  α: "a", ε: "e", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ı: "i", ɡ: "g", ℓ: "l",
  "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", i: "l", "|": "l",
};

/**
 * Each word of a text, as lookAlike has it. Only letters and digits make a word,
 * so an underscore ends one. Accents go before the text is split and before
 * lookAlike cuts a long word: a row of them can neither split a word nor hide its end.
 */
export function wordsAlike(text: string): string[] {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").split(/[^\p{L}\p{N}]+/u).map(lookAlike);
}

/** The same for two names that read alike, or two words: without case, separators, spaces, accents and hidden characters, and with look-alike letters and digits folded. */
export function lookAlike(name: string): string {
  const folded = Array.from(name.slice(0, 200).normalize("NFKD").toLowerCase(), (c) => {
    const once = READS_AS[c] ?? c;
    return READS_AS[once] ?? once; // Cyrillic i -> i -> l
  }).join("");
  return folded.replace(/[^a-z0-9]/g, "").replace(/rn/g, "m").replace(/vv/g, "w");
}

/** Names this package already uses, or that a caller would take for part of it. */
const OWN_NAMES: readonly string[] = [...Object.keys(ACTION_MODULES), ...META_TOOL_NAMES, "payment"];
const OWN_FAMILIES: readonly string[] = [
  ...Object.keys(ACTION_MODULES).map((id) => id.split(".")[0]!), ...META_TOOL_NAMES, ...KIT_MODULES,
  "action", "actions", "builtin", "built_in", "core", "kit", "mcp", "outside", "payment", "policy", "receipt", "reviewed", "signer", "wallet",
];

const NAMES = new Map(OWN_NAMES.map((n) => [lookAlike(n), n]));
const FAMILIES = new Map(OWN_FAMILIES.map((n) => [lookAlike(n), n]));

/** The name of this package's own that `name` reads like, or null. */
export function ownNameLike(name: string): string | null {
  return NAMES.get(lookAlike(name)) ?? null;
}

/** The family of ids of this package's own that an author id reads like, or null. */
export function ownFamilyLike(author: string): string | null {
  return FAMILIES.get(lookAlike(author)) ?? (readsAsSato(author) ? "sato" : null);
}

/** Whether a name reads like this package's publisher: "sato" as a word of its own, or "sato hub" anywhere. "Satoshi Labs" does not. */
export function readsAsSato(name: string): boolean {
  const whole = lookAlike(name);
  return whole === "sato" || whole.includes("satohub") || whole.startsWith("satoklt") || name.slice(0, 200).split(/[^\p{L}\p{N}]+/u).some((w) => lookAlike(w) === "sato");
}
