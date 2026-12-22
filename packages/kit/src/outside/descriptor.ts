/**
 * `sato.outside-action/v1`: what an author outside this package states about one
 * read or one unsigned builder.
 *
 * It is a DECLARATION and nothing else. No field turns on a module, raises a
 * limit, names a signer, changes a policy or says that the entry was reviewed,
 * and a property this file does not know is refused, not ignored. That the code
 * keeps to what is declared is not checked by anything here.
 *
 * Validating a descriptor fetches nothing, resolves no package and runs nothing.
 *
 * The JSON Schema below is the published form. It cannot say everything
 * validateOutsideAction checks (look-alike names, wording, the ties between
 * fields), so passing it is needed but not enough. test/outside-descriptor.test.ts
 * holds the two to each other.
 */
import { createHash } from "node:crypto";
import { EXACT_VERSION_RE, SEMVER_RE, canonicalJson, isOdaId, lintDescription, lintPortableSchema, odaIdToToolName } from "../spec/index.js";
import type { JsonSchemaObject, Validation } from "../spec/index.js";
import { GRANT_MODULES, KIT_MODULES } from "../modules.js";
import type { KitModule } from "../modules.js";
import { cleanText, plainCopy, quoted, withoutHidden } from "./plain.js";
import { lookAlike, ownFamilyLike, ownNameLike, readsAsSato, wordsAlike } from "./names.js";

export const OUTSIDE_SCHEMA_ID = "sato.outside-action/v1" as const;

export const OUTSIDE_KINDS = ["read", "unsigned_builder"] as const;
export type OutsideKind = (typeof OUTSIDE_KINDS)[number];

/** Everything outside code may state that it does. Signing, sending and paying are not on the list and never will be: the kit does those. */
export const OUTSIDE_EFFECTS = ["read", "quote", "simulate", "build_unsigned"] as const;
export type OutsideEffect = (typeof OUTSIDE_EFFECTS)[number];

/** Every module but automation, under which nothing runs. */
export const OUTSIDE_MODULES = ["research", "trading", "payments", "identity"] as const satisfies readonly KitModule[];

export type OutsideSource =
  | {
      kind: "npm";
      /** A package on the public npm registry. */
      package: string;
      version: string;
      /** The registry's `dist.integrity` of that version: sha512 of the tarball. */
      integrity: string;
      entry: string;
      export: string;
    }
  | {
      kind: "git";
      repository: string;
      /** The full commit id, never a branch or a tag. */
      commit: string;
      /** sha512 of `git archive --format=tar <commit>`, written as npm writes an integrity. */
      integrity: string;
      entry: string;
      export: string;
    };

export type OutsideDependency = { package: string; version: string; integrity: string };
export type OutsideFixture = { name: string; input: unknown; expected: unknown };

export type OutsideDescriptor = {
  schema: typeof OUTSIDE_SCHEMA_ID;
  /** A dotted id whose first part is `author.id`: "acme.pool.read". */
  id: string;
  version: string;
  title: string;
  description: string;
  author: { id: string; name: string };
  source: OutsideSource;
  /** Every package the source loads, those its dependencies load included. */
  dependencies: OutsideDependency[];
  kind: OutsideKind;
  effects: OutsideEffect[];
  /** Exact host names the code connects to. Empty for none. */
  network: string[];
  /** The module it would need. Stating one turns nothing on. */
  module: (typeof OUTSIDE_MODULES)[number];
  input_schema: JsonSchemaObject;
  output_schema: JsonSchemaObject;
  fixtures: OutsideFixture[];
};

export const OUTSIDE_LIMITS = Object.freeze({
  author_id: 20, author_name: 80, title: 120, description: 1000, package: 214, entry: 200, repository: 300,
  dependencies: 200, network: 20, fixtures: 20, schema_chars: 8_000, descriptor_chars: 131_072, reasons: 20,
  /** The longest text or property name describe() shows whole. */
  shown: 1000,
});

const AUTHOR_ID = "^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$";
const ID = "^[a-z][a-z0-9]*(?:_[a-z0-9]+)*(?:\\.[a-z][a-z0-9]*(?:_[a-z0-9]+)*)+$";
const PACKAGE = "^(?:@[a-z0-9~-][a-z0-9._~-]*/)?[a-z0-9~-][a-z0-9._~-]*$";
/** 64 bytes in base64: the last letter carries four unused bits, which must be zero. */
const INTEGRITY = "^sha512-[A-Za-z0-9+/]{85}[AQgw]==$";
const COMMIT = "^(?:[0-9a-f]{40}|[0-9a-f]{64})$";
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** At least two labels, and a last one that starts with a letter: an IP address is not a host name. */
const HOST = `(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])`;
const REPOSITORY = `^https://${HOST}(?:/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$`;
/** A relative file: no part of it starts with a dot. */
const ENTRY = "^[A-Za-z0-9_@-][A-Za-z0-9._@-]*(?:/[A-Za-z0-9_@-][A-Za-z0-9._@-]*)*$";
const EXPORT = "^[A-Za-z_$][A-Za-z0-9_$]{0,79}$";
const FIXTURE_NAME = "^[a-z0-9][a-z0-9_-]{0,59}$";

const RE = Object.fromEntries(
  Object.entries({ AUTHOR_ID, PACKAGE, INTEGRITY, COMMIT, HOST: `^${HOST}$`, REPOSITORY, ENTRY, EXPORT, FIXTURE_NAME }).map(([k, v]) => [k, new RegExp(v)]),
) as Record<"AUTHOR_ID" | "PACKAGE" | "INTEGRITY" | "COMMIT" | "HOST" | "REPOSITORY" | "ENTRY" | "EXPORT" | "FIXTURE_NAME", RegExp>;

/** Names that mean this machine or the network it is on, whoever asks. */
const LOCAL_HOST_RE = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|private|arpa|test|invalid|onion)$/;

/** Words by which a descriptor would say what only this package's own list can. */
const REVIEW_CLAIMS = ["reviewed", "verified", "audited", "approved", "certified", "endorsed", "official", "officially", "trusted", "trustworthy", "vetted"];
const REVIEW_CLAIMS_LIKE = new Map(REVIEW_CLAIMS.map((w) => [lookAlike(w), w]));

const closed = (properties: Record<string, unknown>, optional: string[] = []) =>
  ({ type: "object", properties, required: Object.keys(properties).filter((k) => !optional.includes(k)), additionalProperties: false });
const str = (pattern: string, maxLength: number) => ({ type: "string", pattern, maxLength });
const code = { integrity: { type: "string", pattern: INTEGRITY }, entry: str(ENTRY, OUTSIDE_LIMITS.entry), export: { type: "string", pattern: EXPORT } };
const version = { type: "string", pattern: EXACT_VERSION_RE.source, maxLength: 64 };

/** The JSON Schema of `sato.outside-action/v1`. See the note at the top: passing it is needed, not enough. */
export const OUTSIDE_ACTION_JSON_SCHEMA: JsonSchemaObject = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: OUTSIDE_SCHEMA_ID,
  ...closed({
    schema: { type: "string", enum: [OUTSIDE_SCHEMA_ID] },
    id: { type: "string", pattern: ID, maxLength: 40 },
    version: { type: "string", pattern: SEMVER_RE.source, maxLength: 64 },
    title: { type: "string", minLength: 1, maxLength: OUTSIDE_LIMITS.title },
    description: { type: "string", minLength: 1, maxLength: OUTSIDE_LIMITS.description },
    author: closed({ id: str(AUTHOR_ID, OUTSIDE_LIMITS.author_id), name: { type: "string", minLength: 1, maxLength: OUTSIDE_LIMITS.author_name } }),
    source: {
      oneOf: [
        closed({ kind: { type: "string", enum: ["npm"] }, package: str(PACKAGE, OUTSIDE_LIMITS.package), version, ...code }),
        closed({ kind: { type: "string", enum: ["git"] }, repository: str(REPOSITORY, OUTSIDE_LIMITS.repository), commit: { type: "string", pattern: COMMIT }, ...code }),
      ],
    },
    dependencies: { type: "array", maxItems: OUTSIDE_LIMITS.dependencies, items: closed({ package: str(PACKAGE, OUTSIDE_LIMITS.package), version, integrity: code.integrity }) },
    kind: { type: "string", enum: [...OUTSIDE_KINDS] },
    effects: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: [...OUTSIDE_EFFECTS] } },
    network: { type: "array", maxItems: OUTSIDE_LIMITS.network, uniqueItems: true, items: str(`^${HOST}$`, 253) },
    module: { type: "string", enum: [...OUTSIDE_MODULES] },
    input_schema: { type: "object" },
    output_schema: { type: "object" },
    fixtures: { type: "array", minItems: 1, maxItems: OUTSIDE_LIMITS.fixtures, items: closed({ name: { type: "string", pattern: FIXTURE_NAME }, input: {}, expected: {} }) },
  }),
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (list: readonly unknown[], v: unknown): boolean => list.includes(v);

/** `sha256:<hex>` over the canonical JSON of the whole descriptor, so over its pinned source and dependencies too. */
export function outsideDigest(d: OutsideDescriptor): string {
  return `sha256:${createHash("sha256").update(canonicalJson(d)).digest("hex")}`;
}

/**
 * The descriptor as a frozen copy, or every reason it is refused in plain words.
 * `also`: names of actions the caller already has, which this one may not read like.
 */
export function validateOutsideAction(input: unknown, also: readonly string[] = []): Validation<OutsideDescriptor> {
  const plain = plainCopy(input);
  if (!plain.ok) return { ok: false, errors: [plain.reason] };
  if (!isObj(plain.value)) return { ok: false, errors: ["a descriptor must be an object"] };
  const d = plain.value;
  const e: string[] = [];

  fields(d, ["schema", "id", "version", "title", "description", "author", "source", "dependencies", "kind", "effects", "network", "module", "input_schema", "output_schema", "fixtures"], "", e);
  if (d.schema !== OUTSIDE_SCHEMA_ID) e.push(`schema must be ${JSON.stringify(OUTSIDE_SCHEMA_ID)}, the only version this kit reads; it is ${quoted(d.schema)}`);
  if (typeof d.version !== "string" || d.version.length > 64 || !SEMVER_RE.test(d.version)) e.push("version must be MAJOR.MINOR.PATCH");
  words(d.title, "title", OUTSIDE_LIMITS.title, e);
  words(d.description, "description", OUTSIDE_LIMITS.description, e);
  naming(d, also, e);
  source(d.source, e);
  dependencies(d.dependencies, e);
  behaviour(d, e);
  network(d.network, e);
  schemas(d, e);
  fixtures(d.fixtures, e);
  changedKeys(d, "", e);
  if (canonicalJson(d).length > OUTSIDE_LIMITS.descriptor_chars) e.push(`the descriptor is longer than ${OUTSIDE_LIMITS.descriptor_chars} characters`);

  if (e.length === 0) return { ok: true, value: d as unknown as OutsideDescriptor };
  const shown = e.slice(0, OUTSIDE_LIMITS.reasons).map((r) => cleanText(r, 400));
  return { ok: false, errors: e.length > shown.length ? [...shown, `and ${e.length - shown.length} more`] : shown };
}

/** Exactly these fields. The refusal of any other says what a descriptor is, because that is the usual reason one has more. */
function fields(o: Obj, keys: readonly string[], where: string, e: string[]): void {
  const at = where ? `${where}.` : "";
  for (const k of keys) if (!Object.hasOwn(o, k)) e.push(`${at}${k} is required`);
  for (const k of Object.keys(o)) {
    if (!keys.includes(k)) e.push(misplaced("a descriptor only states what its action needs: it cannot turn on a module, raise a limit, name a signer, change the policy or mark itself reviewed. This is not one of its fields", `${at}${k}`));
  }
}

/** A reason about a place whose name the author chose: the kit's words first, so that a long name cannot push them out. */
const misplaced = (reason: string, place: string): string => `${reason}: ${quoted(place, 80)}`;

function words(v: unknown, field: string, max: number, e: string[]): void {
  if (typeof v !== "string" || !cleanText(v, max) || v.length > max) {
    e.push(`${field} must be 1 to ${max} characters that can be seen`);
    return;
  }
  const issues = lintDescription(cleanText(v, max).normalize("NFKC"), field);
  // Only the claims in the other readings: counts and prices are told apart by their capitals and spaces.
  for (const reading of readings(v, max)) issues.push(...lintDescription(reading.join(" "), field).filter((i) => i.rule === "description_claim"));
  e.push(...new Set(issues.map((i) => `${field}: ${i.message}`)));
  noReviewClaim(v, field, max, e);
}

/**
 * The words a text can be read as, with accents and look-alike letters and digits
 * folded: as it is shown, where a hidden character is a space; with those
 * characters taken out, which joins a word they split; and with them taken out
 * but white space kept. Only whole words are compared, so "x402" and "ERC-20"
 * stay what they are.
 */
const readings = (text: string, max: number): string[][] =>
  [cleanText(text, max), withoutHidden(text), withoutHidden(text.replace(/\s+/g, " "))].map(wordsAlike);

function noReviewClaim(text: string, field: string, max: number, e: string[]): void {
  const claim = readings(text, max).flat().map((word) => REVIEW_CLAIMS_LIKE.get(word)).find(Boolean);
  if (claim) e.push(reviewClaim(field, claim));
}

const reviewClaim = (field: string, word: string): string =>
  `${field} says ${quoted(word)}: whether an entry was reviewed comes only from the list inside this package, never from its own text`;

/** The same for a name: each part between dots, whole and split at its underscores. */
function noReviewClaimInName(name: string, field: string, e: string[]): void {
  const claim = name.split(".").flatMap((part) => [part, ...part.split("_")]).map((part) => REVIEW_CLAIMS_LIKE.get(lookAlike(part))).find(Boolean);
  if (claim) e.push(reviewClaim(field, claim));
}

function naming(d: Obj, also: readonly string[], e: string[]): void {
  const a = d.author;
  let author: string | null = null;
  if (!isObj(a)) e.push("author must be an object with an id and a name");
  else {
    fields(a, ["id", "name"], "author", e);
    if (typeof a.id !== "string" || a.id.length > OUTSIDE_LIMITS.author_id || !RE.AUTHOR_ID.test(a.id)) {
      e.push(`author.id must be lowercase a to z, digits and single underscores, at most ${OUTSIDE_LIMITS.author_id} characters; it is ${quoted(a.id)}`);
    } else {
      author = a.id;
      const like = ownFamilyLike(a.id);
      if (like) e.push(`author.id ${quoted(a.id)} reads like ${JSON.stringify(like)}, a name this package uses itself`);
      else noReviewClaimInName(a.id, "author.id", e);
    }
    if (typeof a.name !== "string" || !cleanText(a.name, 1) || a.name.length > OUTSIDE_LIMITS.author_name) e.push(`author.name must be 1 to ${OUTSIDE_LIMITS.author_name} characters that can be seen`);
    else {
      if (readsAsSato(a.name)) e.push("author.name reads like the name of this package's own publisher");
      noReviewClaim(a.name, "author.name", OUTSIDE_LIMITS.author_name, e);
    }
  }

  const { id } = d;
  const like = typeof id === "string" ? ownNameLike(id) : null;
  if (like) e.push(`id ${quoted(id)} reads like ${JSON.stringify(like)}, which is built in`);
  if (!isOdaId(id)) {
    e.push(`id must be lowercase a to z, digits and single underscores in two or more parts joined by dots, like "acme.pool.read"; it is ${quoted(id)}`);
    return;
  }
  try {
    odaIdToToolName(id);
  } catch {
    e.push("id must be at most 40 characters");
  }
  if (author !== null && !id.startsWith(`${author}.`)) e.push(`id must start with author.id and a dot, ${JSON.stringify(`${author}.`)}; it is ${quoted(id)}`);
  // The author's part of the id was looked at above.
  noReviewClaimInName(author !== null && id.startsWith(`${author}.`) ? id.slice(author.length + 1) : id, "id", e);
  const taken = also.find((n) => lookAlike(n) === lookAlike(id));
  if (taken !== undefined && !like) e.push(`id ${quoted(id)} reads like ${quoted(taken)}, an action this kit was already given`);
}

function pinned(o: Obj, where: string, e: string[]): void {
  if (typeof o.package !== "string" || o.package.length > OUTSIDE_LIMITS.package || !RE.PACKAGE.test(o.package)) e.push(`${where}.package must be an npm package name; it is ${quoted(o.package)}`);
  if (typeof o.version !== "string" || o.version.length > 64 || !EXACT_VERSION_RE.test(o.version)) e.push(`${where}.version must be one exact version, not a range, a tag or an address; it is ${quoted(o.version)}`);
}

function integrity(o: Obj, where: string, e: string[]): void {
  if (typeof o.integrity !== "string" || !RE.INTEGRITY.test(o.integrity)) e.push(`${where}.integrity must be "sha512-" and the base64 of 64 bytes`);
}

function source(s: unknown, e: string[]): void {
  if (!isObj(s) || (s.kind !== "npm" && s.kind !== "git")) {
    e.push(`source.kind must be npm or git; it is ${quoted(isObj(s) ? s.kind : undefined)}`);
    return;
  }
  fields(s, s.kind === "npm" ? ["kind", "package", "version", "integrity", "entry", "export"] : ["kind", "repository", "commit", "integrity", "entry", "export"], "source", e);
  if (s.kind === "npm") pinned(s, "source", e);
  else {
    if (typeof s.repository !== "string" || s.repository.length > OUTSIDE_LIMITS.repository || !RE.REPOSITORY.test(s.repository)) {
      e.push("source.repository must be an https address of a host and a path, with no user name, port, query or fragment");
    }
    if (typeof s.commit !== "string" || !RE.COMMIT.test(s.commit)) e.push(`source.commit must be the full commit id in lowercase hex, not a branch, a tag or a short id; it is ${quoted(s.commit)}`);
  }
  integrity(s, "source", e);
  if (typeof s.entry !== "string" || s.entry.length > OUTSIDE_LIMITS.entry || !RE.ENTRY.test(s.entry)) e.push("source.entry must be the path of one file inside the source, with no part that starts with a dot");
  if (typeof s.export !== "string" || !RE.EXPORT.test(s.export)) e.push("source.export must be the name the entry file exports the action under");
}

function dependencies(list: unknown, e: string[]): void {
  if (!Array.isArray(list) || list.length > OUTSIDE_LIMITS.dependencies) {
    e.push(`dependencies must be a list of at most ${OUTSIDE_LIMITS.dependencies}, empty when there are none`);
    return;
  }
  const seen = new Set<string>();
  list.forEach((x: unknown, i) => {
    const where = `dependencies[${i}]`;
    if (!isObj(x)) { e.push(`${where} must be an object`); return; }
    fields(x, ["package", "version", "integrity"], where, e);
    pinned(x, where, e);
    integrity(x, where, e);
    // Refused above when either is not text. Making text of it here could throw.
    if (typeof x.package !== "string" || typeof x.version !== "string") return;
    const key = `${x.package}@${x.version}`;
    if (seen.has(key)) e.push(`${where}: ${quoted(key)} is listed twice`);
    seen.add(key);
  });
}

/** Kind, effects and module, and what each allows of the others. */
function behaviour(d: Obj, e: string[]): void {
  const { kind, effects, module } = d;
  const kindOk = has(OUTSIDE_KINDS, kind);
  if (!kindOk) e.push(`kind must be ${OUTSIDE_KINDS.join(" or ")}; ${quoted(kind)} is not one this kit knows`);
  if (!Array.isArray(effects) || effects.length === 0) e.push(`effects must name at least one of ${OUTSIDE_EFFECTS.join(", ")}`);
  else {
    const unknown = effects.filter((x) => !has(OUTSIDE_EFFECTS, x));
    if (unknown.length) e.push(`effects: an outside action may state only ${OUTSIDE_EFFECTS.join(", ")}; signing, sending and paying are never outside code's to do. Not allowed: ${unknown.slice(0, 5).map((x) => quoted(x)).join(", ")}`);
    if (new Set(effects).size !== effects.length) e.push("effects names one twice");
    if (kind === "read" && effects.includes("build_unsigned")) e.push('kind is read, so effects cannot have "build_unsigned"');
    if (kind === "unsigned_builder" && !effects.includes("build_unsigned")) e.push('kind is unsigned_builder, so effects must have "build_unsigned"');
  }
  if (!has(OUTSIDE_MODULES, module)) {
    e.push(has(KIT_MODULES, module) ? `module cannot be ${quoted(module)}: nothing runs under it` : `module must be one of ${OUTSIDE_MODULES.join(", ")}; ${quoted(module)} is not one`);
  } else if (kind === "unsigned_builder" && !has(GRANT_MODULES, module)) {
    e.push(`module must be ${GRANT_MODULES.join(", ").replace(/, ([^,]+)$/, " or $1")} for an unsigned_builder: research prepares nothing`);
  }
}

function network(list: unknown, e: string[]): void {
  if (!Array.isArray(list) || list.length > OUTSIDE_LIMITS.network) {
    e.push(`network must be a list of at most ${OUTSIDE_LIMITS.network} host names, empty when the code connects to nothing`);
    return;
  }
  for (const h of list as unknown[]) {
    if (typeof h !== "string" || h.length > 253 || !RE.HOST.test(h)) {
      e.push(`network: ${quoted(h)} is not one exact host name. Give it in lowercase as "api.example.com": no wildcard, address, port, path or IP number, and a name in another script in its xn-- form`);
    } else if (LOCAL_HOST_RE.test(h)) e.push(`network: ${quoted(h)} is a name on this machine or its own network`);
  }
  if (new Set(list).size !== list.length) e.push("network names a host twice");
}

function schemas(d: Obj, e: string[]): void {
  for (const field of ["input_schema", "output_schema"] as const) {
    const s = d[field];
    if (!isObj(s)) { e.push(`${field} must be an object`); continue; }
    if (canonicalJson(s).length > OUTSIDE_LIMITS.schema_chars) { e.push(`${field} is longer than ${OUTSIDE_LIMITS.schema_chars} characters`); continue; }
    for (const issue of lintPortableSchema(s, field)) e.push(misplaced(withoutName(issue), issue.path));
  }
}

/** The lint's message without the property name some of them start with: the author chose it, at any length, and the place names it. */
function withoutName({ path, message }: { path: string; message: string }): string {
  const at = ".properties.";
  for (let i = path.indexOf(at); i >= 0; i = path.indexOf(at, i + 1)) {
    const name = path.slice(i + at.length);
    if (message.startsWith(`${name} `)) return `a property of this name${message.slice(name.length)}`;
  }
  return message;
}

function fixtures(list: unknown, e: string[]): void {
  if (!Array.isArray(list) || list.length === 0 || list.length > OUTSIDE_LIMITS.fixtures) {
    e.push(`fixtures must hold 1 to ${OUTSIDE_LIMITS.fixtures} examples, each with a name, an input and the expected result`);
    return;
  }
  const seen = new Set<unknown>();
  list.forEach((x: unknown, i) => {
    const where = `fixtures[${i}]`;
    if (!isObj(x)) { e.push(`${where} must be an object`); return; }
    fields(x, ["name", "input", "expected"], where, e);
    if (typeof x.name !== "string" || !RE.FIXTURE_NAME.test(x.name)) e.push(`${where}.name must be lowercase a to z, digits, - and _, at most 60 characters`);
    else if (seen.has(x.name)) e.push(`${where}: the name ${quoted(x.name)} is used twice`);
    seen.add(x.name);
  });
}

/**
 * Text is cleaned where it is shown. A property name that cleaning would change
 * is refused instead, so describe() shows every name as it was written and two
 * different ones never become the same.
 */
function changedKeys(v: unknown, at: string, e: string[]): void {
  if (Array.isArray(v)) v.forEach((x, i) => changedKeys(x, `${at}[${i}]`, e));
  else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      const where = at ? `${at}.${cleanText(k, 40)}` : cleanText(k, 40);
      if (cleanText(k, OUTSIDE_LIMITS.shown) !== k) {
        e.push(misplaced(`a property name may have no character that cannot be seen, no white space but one space between words, and at most ${OUTSIDE_LIMITS.shown} characters`, where));
      }
      changedKeys(x, where, e);
    }
  }
}
