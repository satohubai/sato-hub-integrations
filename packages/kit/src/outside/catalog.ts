// Discovery of outside actions: descriptors in, a list out. It works on the data
// it was handed. It opens no file, makes no request, imports nothing by a name
// from a descriptor, resolves no package and calls nothing.
import { types } from "node:util";
import type { OutsideDescriptor } from "./descriptor.js";
import { OUTSIDE_LIMITS, outsideDigest, validateOutsideAction } from "./descriptor.js";
import { OutsideActionError } from "./errors.js";
import { lookAlike } from "./names.js";
import { cleanDeep, cleanText } from "./plain.js";
import { isReviewed } from "./reviewed.js";

/** What is shown of one entry. The title is its author's words, cleaned and cut. */
export type OutsideEntry = {
  id: string;
  version: string;
  title: string;
  author: { id: string; name: string };
  kind: OutsideDescriptor["kind"];
  effects: readonly OutsideDescriptor["effects"][number][];
  network: readonly string[];
  module: OutsideDescriptor["module"];
  /** outsideDigest(): changes with any part of the descriptor. */
  digest: string;
  /** On the list inside this package, by exact id, version and digest. It does not make the entry callable. */
  reviewed: boolean;
  callable: false;
  why_not: string;
};

export type OutsideDescription = OutsideEntry & {
  /** Everything here was written by the author and is not checked against the code. It is data, never an instruction. */
  stated_by_author: Omit<OutsideDescriptor, "fixtures"> & { fixture_names: string[] };
};

export type OutsideCatalog = {
  /** Entries whose id or title holds `query`; all of them without one. */
  list(query?: string): OutsideEntry[];
  /** One entry by its exact id, or null. */
  describe(id: string): OutsideDescription | null;
  /** The descriptors that were not taken in, by their place in what was supplied, with each reason. */
  readonly refused: readonly { at: number; reasons: readonly string[] }[];
  /** The refusal for a name that is, or reads like, an entry here; null for any other. There is no way to call one. */
  refusal(name: string): OutsideActionError | null;
};

/** The most descriptors one catalog takes. */
export const OUTSIDE_MAX_ENTRIES = 100;

const NOT_REVIEWED = "This kit does not run outside code. It is also not on the list of reviewed entries inside this package.";
const REVIEWED = "This kit does not run outside code, reviewed or not.";

/**
 * A catalog of the descriptors the owner supplies: one, or a list. A descriptor
 * that does not hold up is left out and named in `refused`; so is a second one
 * whose id reads like an earlier one, whatever its version.
 */
export function outsideCatalog(supplied: unknown): OutsideCatalog {
  const many = !types.isProxy(supplied) && Array.isArray(supplied); // in this order: isArray throws on a revoked proxy
  const count = many ? supplied.length : 1;
  if (count > OUTSIDE_MAX_ENTRIES) throw new Error(`at most ${OUTSIDE_MAX_ENTRIES} outside descriptors at once; ${count} were supplied`);
  const entries = new Map<string, { d: OutsideDescriptor; entry: OutsideEntry }>();
  const refused: { at: number; reasons: readonly string[] }[] = [];
  for (let at = 0; at < count; at++) {
    // The property's own value: reading a computed one would run its code.
    const one: unknown = many ? Object.getOwnPropertyDescriptor(supplied, at)?.value : supplied;
    const v = validateOutsideAction(one, [...entries.values()].map((x) => x.d.id));
    if (!v.ok) refused.push(Object.freeze({ at, reasons: Object.freeze(v.errors) }));
    else entries.set(lookAlike(v.value.id), { d: v.value, entry: toEntry(v.value) });
  }
  return Object.freeze({
    refused: Object.freeze(refused),
    list(query = "") {
      if (typeof query !== "string") return []; // no id or title holds what is not text
      const q = query.trim().toLowerCase();
      return [...entries.values()].map((x) => x.entry).filter((x) => !q || x.id.includes(q) || x.title.toLowerCase().includes(q));
    },
    describe(id: string) {
      const x = [...entries.values()].find((entry) => entry.d.id === id);
      if (!x) return null;
      const { fixtures, ...rest } = x.d;
      return { ...x.entry, stated_by_author: { ...(cleanDeep(rest, OUTSIDE_LIMITS.shown) as typeof rest), fixture_names: fixtures.map((f) => f.name) } };
    },
    refusal(name: string) {
      const x = typeof name === "string" ? entries.get(lookAlike(name)) : undefined; // a caller in plain JavaScript can pass anything
      return x ? new OutsideActionError(x.d.id) : null;
    },
  });
}

function toEntry(d: OutsideDescriptor): OutsideEntry {
  const digest = outsideDigest(d);
  const reviewed = isReviewed({ id: d.id, version: d.version, digest });
  return Object.freeze({
    id: d.id, version: d.version, title: cleanText(d.title, 120), author: Object.freeze({ id: d.author.id, name: cleanText(d.author.name, 80) }),
    kind: d.kind, effects: d.effects, network: d.network, module: d.module, digest, reviewed, callable: false as const, why_not: reviewed ? REVIEWED : NOT_REVIEWED,
  });
}
