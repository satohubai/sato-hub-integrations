// What a descriptor from outside may state, and the reason given for everything it may not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { ACTION_MODULES } from "../src/modules.js";
import { META_TOOL_NAMES } from "../src/surface/index.js";
import { OUTSIDE_ACTION_JSON_SCHEMA, OUTSIDE_EFFECTS, OUTSIDE_LIMITS, REVIEWED_OUTSIDE, outsideCatalog, outsideDigest, validateOutsideAction } from "../src/outside/index.js";
import { lookAlike } from "../src/outside/names.js";
import { isReviewed } from "../src/outside/reviewed.js";
import { INTEGRITY, builder, gitSource, outside } from "./outside-fixtures.js";

const reasons = (d: unknown): string[] => { const v = validateOutsideAction(d); return v.ok ? [] : v.errors; };
const schemaTakes = (() => { const check = new AjvJsonSchemaValidator().getValidator(OUTSIDE_ACTION_JSON_SCHEMA as never); return (d: unknown) => check(d).valid; })();
const without = (key: string) => { const d = { ...outside() } as Record<string, unknown>; delete d[key]; return d; };
const src = (over: object) => outside({ source: { ...outside().source, ...over } });
const git = (over: object) => outside({ source: { ...gitSource, ...over } });
const dep = (over: object) => outside({ dependencies: [{ ...outside().dependencies[0], ...over }] });
const fixture = (over: object) => outside({ fixtures: [{ ...outside().fixtures[0], ...over }] });

test("a read, an unsigned builder and a source pinned to a commit are taken in, and the published JSON Schema agrees", () => {
  for (const d of [outside(), builder(), outside({ source: gitSource }), outside({ source: { ...gitSource, commit: "b".repeat(64) } }), outside({ network: [], dependencies: [] }), outside({ network: ["xn--80ak6aa92e.example"] })]) {
    assert.deepEqual(reasons(d), []);
    assert.equal(schemaTakes(d), true);
  }
  const { value } = validateOutsideAction(outside()) as any;
  for (const part of [value, value.effects, value.source, value.fixtures[0].expected]) assert.ok(Object.isFrozen(part), "what was checked cannot be changed after");
});

const notAField = (place: string) => new RegExp(`^a descriptor only states what its action needs: it cannot turn on a module, raise a limit, name a signer, change the policy or mark itself reviewed\\. This is not one of its fields: "${place.replace(/[[\].]/g, "\\$&")}"$`);

/** [name, descriptor, the one reason, does the JSON Schema refuse it too]. Each breaks one rule only, so each guard is tested by itself. */
const REFUSED: [string, unknown, RegExp, boolean][] = [
  ["not an object", [], /must be an object/, true],
  ["another schema version", outside({ schema: "sato.outside-action/v2" }), /schema must be .*the only version this kit reads/, true],
  ["a version that is not three numbers", outside({ version: "latest" }), /^version must be/, true],
  // What only the owner, or this package, decides.
  ...["reviewed", "enabled", "modules", "policy", "limits", "max_usd_per_trade", "signer", "secret", "permissions", "callable", "custody", "approval_hints"].map((k): [string, unknown, RegExp, boolean] =>
    [`a field "${k}"`, outside({ [k]: true }), notAField(k), true]),
  ["an author that is only a name", outside({ author: "acme" }), /^author must be an object/, true],
  ["a dependency that is only a name", outside({ dependencies: ["left-pool"] }), /^dependencies\[0\] must be an object/, true],
  ["a fixture that is only a value", outside({ fixtures: [1] }), /^fixtures\[0\] must be an object/, true],
  ["a field in the author", outside({ author: { ...outside().author, reviewed: true } }), notAField("author.reviewed"), true],
  ["a field in the source", src({ postinstall: "x" }), notAField("source.postinstall"), true],
  ["a field in a dependency", dep({ optional: true }), notAField("dependencies[0].optional"), true],
  ["a field in a fixture", fixture({ allow: true }), notAField("fixtures[0].allow"), true],
  ["a title that says it was reviewed", outside({ title: "Reviewed pool reader" }), /^title says "reviewed": whether an entry was reviewed comes only from the list inside this package/, false],
  ["the same with a hidden character", outside({ title: "Re\u200bviewed pool reader" }), /^title says "reviewed"/, false],
  ["the same with a letter of another script", outside({ description: "V\u0435rified pool reader." }), /^description says "verified"/, false],
  ["an author name that says it is official", outside({ author: { id: "acme", name: "Acme Official" } }), /^author\.name says "official"/, false],
  // Shown as a space, a hidden character starts a word; taken out, it joins one.
  ...["\n", "\t", "\u200b"].flatMap((c): [string, unknown, RegExp, boolean][] => [
    [`a title with ${JSON.stringify(c)} before the claim`, outside({ title: `Pool reader${c}reviewed by Sato Hub` }), /^title says "reviewed"/, false],
    [`a description with ${JSON.stringify(c)} before the claim`, outside({ description: `Reads a pool${c}verified.` }), /^description says "verified"/, false],
    [`an author name with ${JSON.stringify(c)} before the claim`, outside({ author: { id: "acme", name: `Acme${c}official` } }), /^author\.name says "official"/, false],
  ]),
  // An underscore ends a word; an accent, or a digit that reads as a letter, does not make another one.
  ...["Pool reader _reviewed_ by Sato Hub", "reviewed_by_sato_hub", "Pool reader, rev\u00edewed", `Pool reader, r${"\u0301".repeat(60)}eviewed`, "Pool reader, rev1ewed", "Pool reader, \u24e1eviewed"].flatMap((text): [string, unknown, RegExp, boolean][] => [
    [`the title ${JSON.stringify(text)}`, outside({ title: text }), /^title says "reviewed"/, false],
    [`the description ${JSON.stringify(text)}`, outside({ description: text }), /^description says "reviewed"/, false],
  ]),
  // Without our own name, which an author's name is refused for by another rule.
  ...["Pool reader _reviewed_", "reviewed_by_them", "Rev\u00edewed Labs", "Rev1ewed Labs"].map((name): [string, unknown, RegExp, boolean] =>
    [`the author name ${JSON.stringify(name)}`, outside({ author: { id: "acme", name } }), /^author\.name says "reviewed"/, false]),
  ...["A _safe_ pool reader", "the_best_pool_reader", "A s\u00e1fe pool reader", "A 5afe pool reader", "Gu4ranteed pool reads"].map((title): [string, unknown, RegExp, boolean] =>
    [`the title ${JSON.stringify(title)}`, outside({ title }), /^title: no safety or superiority claims/, false]),
  ["a claim word split by a character that is white space and cannot be seen", outside({ title: "Pool reader, re\ufeffviewed" }), /^title says "reviewed"/, false],
  ["both kinds of hidden character", outside({ title: "Pool reader\nre\u200bviewed" }), /^title says "reviewed"/, false],
  ["a claim in the description", outside({ description: "The best pool reader." }), /^description: no safety or superiority claims/, false],
  ["the same with a letter of another script", outside({ description: "A s\u0430fe pool reader." }), /^description: no safety or superiority claims/, false],
  ["the same with a hidden character", outside({ title: "A gua\u200branteed pool" }), /^title: no safety or superiority claims/, false],
  ["an empty title", outside({ title: "\u200b " }), /^title must be 1 to/, false],
  ["a title over its limit", outside({ title: "a".repeat(OUTSIDE_LIMITS.title + 1) }), /^title must be 1 to/, true],
  ["an author name over its limit", outside({ author: { id: "acme", name: "a".repeat(OUTSIDE_LIMITS.author_name + 1) } }), /^author\.name must be 1 to/, true],
  ["an author name that reads like ours", outside({ author: { id: "acme", name: "S\u0430to Hub" } }), /^author\.name reads like/, false],
  // Names.
  ["an id in capitals", outside({ id: "acme.Pool.read" }), /^id must be lowercase/, true],
  ["an id with a letter of another script", outside({ id: "acme.p\u043eol.read" }), /^id must be lowercase/, true],
  ["an id with a space", outside({ id: "acme.pool.read " }), /^id must be lowercase/, true],
  ["an id without a dot", outside({ id: "acme" }), /^id must be lowercase/, true],
  ["an id over 40 characters", outside({ id: `acme.${"a".repeat(40)}` }), /^id must be at most 40/, true],
  ["an id outside the author's own names", outside({ id: "other.pool.read" }), /^id must start with author\.id/, false],
  ["an author id in capitals", outside({ author: { id: "Acme", name: "A" } }), /^author\.id must be lowercase/, true],
  ["an author id we use", outside({ id: "swap.pool", author: { id: "swap", name: "A" } }), /^author\.id "swap" reads like "swap"/, false],
  ["the author id outcome", outside({ id: "outcome.read", author: { id: "outcome", name: "A" } }), /^author\.id "outcome" reads like "outcome", a name this package uses itself$/, false],
  ["an author id that reads like one we use", outside({ id: "sw_ap.pool", author: { id: "sw_ap", name: "A" } }), /^author\.id "sw_ap" reads like "swap"/, false],
  ["an author id that reads like ours", outside({ id: "sat0_hub.pool", author: { id: "sat0_hub", name: "A" } }), /^author\.id "sat0_hub" reads like "sato"/, false],
  ...[["verified", "verified"], ["acme_official", "official"], ["acme_0fficial", "official"], ["aud_ited", "audited"]].map(([id, word]): [string, unknown, RegExp, boolean] =>
    [`the author id "${id}"`, outside({ id: `${id}.pool`, author: { id, name: "A" } }), new RegExp(`^author\\.id says "${word}": whether an entry was reviewed`), false]),
  ...[["acme.official.read", "official"], ["acme.approved_spenders.read", "approved"],["acme.pool.read_verified", "verified"], ["acme.veri_fied.read", "verified"], ["acme.appr0ved", "approved"]].map(([id, word]): [string, unknown, RegExp, boolean] =>
    [`the id "${id}"`, outside({ id }), new RegExp(`^id says "${word}": whether an entry was reviewed`), false]),
  // The source and its dependencies.
  ["a source of another kind", src({ kind: "url" }), /^source\.kind must be npm or git/, true],
  ["a version range", src({ version: "^0.2.0" }), /^source\.version must be one exact version/, true],
  ["a version tag", src({ version: "latest" }), /^source\.version must be one exact version/, true],
  ["a package that is an address", src({ package: "https://acme.example/pool.tgz" }), /^source\.package must be an npm package name/, true],
  ["no integrity", src({ integrity: "" }), /^source\.integrity must be "sha512-"/, true],
  ["a weaker hash", src({ integrity: `sha1-${"A".repeat(27)}=` }), /^source\.integrity must be "sha512-"/, true],
  ["an integrity cut short", src({ integrity: "sha512-AAAA" }), /^source\.integrity must be "sha512-"/, true],
  ["an entry above the source", src({ entry: "../read.js" }), /^source\.entry must be the path of one file inside/, true],
  ["an entry from the root", src({ entry: "/etc/read.js" }), /^source\.entry must be/, true],
  ["an export that is code", src({ export: "x;y()" }), /^source\.export must be the name/, true],
  ["a branch for a commit", git({ commit: "main" }), /^source\.commit must be the full commit id/, true],
  ["a short commit", git({ commit: "abcdef1" }), /^source\.commit must be the full commit id/, true],
  ["a repository with a user name", git({ repository: ["https://me", "git.acme.example/a/b"].join("@") }), /^source\.repository must be an https address/, true],
  ["a repository over plain http", git({ repository: "http://git.acme.example/a/b" }), /^source\.repository must be an https address/, true],
  ["a dependency range", dep({ version: "1.x" }), /^dependencies\[0\]\.version must be one exact version/, true],
  ["a dependency from an address", dep({ version: "git+https://git.acme.example/x" }), /^dependencies\[0\]\.version must be one exact version/, true],
  ["a dependency with a wrong name", dep({ package: "../x" }), /^dependencies\[0\]\.package must be an npm package name/, true],
  ["a dependency without its hash", dep({ integrity: "none" }), /^dependencies\[0\]\.integrity must be "sha512-"/, true],
  ["a dependency twice", outside({ dependencies: [outside().dependencies[0], outside().dependencies[0]] }), /^dependencies\[1\]: "left-pool@1\.2\.3" is listed twice/, false],
  ["dependencies that are no list", outside({ dependencies: { "left-pool": "1.2.3" } }), /^dependencies must be a list/, true],
  // Kind, effects, module.
  ["an unknown kind", outside({ kind: "signer" }), /^kind must be read or unsigned_builder; "signer" is not one this kit knows/, true],
  ...["sign", "broadcast", "pay", "approve", "Read", ""].map((x): [string, unknown, RegExp, boolean] =>
    [`the effect "${x}"`, outside({ effects: ["read", x] }), /^effects: an outside action may state only .*signing, sending and paying are never outside code's to do\. Not allowed: "/, true]),
  ["no effect", outside({ effects: [] }), /^effects must name at least one/, true],
  ["an effect twice", outside({ effects: ["read", "read"] }), /^effects names one twice/, true],
  ["a read that builds", outside({ effects: ["read", "build_unsigned"] }), /^kind is read, so effects cannot/, false],
  ["a builder that does not say it builds", builder({ effects: ["quote"] }), /^kind is unsigned_builder, so effects must/, false],
  ["an unknown module", outside({ module: "admin" }), /^module must be one of/, true],
  ["the automation module", outside({ module: "automation" }), /^module cannot be "automation": nothing runs under it/, true],
  ["a builder in research", builder({ module: "research" }), /^module must be trading, payments or identity for an unsigned_builder/, false],
  // Network destinations.
  ...["*.acme.example", "https://api.acme.example", "api.acme.example:443", "api.acme.example/v1", "API.acme.example", "api.acme.example.", "10.0.0.1", "[::1]", "0x7f.1", "acme", "\u0430pi.acme.example", ["user", "acme.example"].join("@"), "","a b.example"].map((h): [string, unknown, RegExp, boolean] =>
    [`the host ${JSON.stringify(h)}`, outside({ network: [h] }), /^network: .* is not one exact host name/, true]),
  ...["x.localhost", "db.internal", "printer.local", "nas.lan", "1.0.0.127.in-addr.arpa"].map((h): [string, unknown, RegExp, boolean] =>
    [`the host ${h}`, outside({ network: [h] }), /^network: .* is a name on this machine or its own network/, false]),
  ["a host twice", outside({ network: ["a.example", "a.example"] }), /^network names a host twice/, true],
  ["too many hosts", outside({ network: Array.from({ length: OUTSIDE_LIMITS.network + 1 }, (_, i) => `h${i}.example`) }), /^network must be a list of at most/, true],
  // Schemas and fixtures.
  ["an input schema that is a string", outside({ input_schema: "object" }), /^input_schema must be an object/, true],
  ["a schema that points elsewhere", outside({ input_schema: { type: "object", properties: { a: { $ref: "https://acme.example/s.json" } } } }), /^no \$ref.*: "input_schema\.properties\.a\.\$ref"$/, false],
  ["a schema over its limit", outside({ output_schema: { type: "object", description: "a".repeat(OUTSIDE_LIMITS.schema_chars) } }), /^output_schema is longer than/, false],
  ["no fixture", outside({ fixtures: [] }), /^fixtures must hold 1 to/, true],
  ["too many fixtures", outside({ fixtures: Array.from({ length: OUTSIDE_LIMITS.fixtures + 1 }, (_, i) => ({ name: `f${i}`, input: {}, expected: {} })) }), /^fixtures must hold 1 to/, true],
  ["a fixture with no expected result", outside({ fixtures: [{ name: "a", input: {} }] }), /^fixtures\[0\]\.expected is required/, true],
  ["a fixture name with a line break", fixture({ name: "a\nb" }), /^fixtures\[0\]\.name must be lowercase/, true],
  ["a fixture name twice", outside({ fixtures: [outside().fixtures[0], outside().fixtures[0]] }), /^fixtures\[1\]: the name "one_pool" is used twice/, false],
  ["a hidden character in a property name", fixture({ expected: { "a\u202eb": 1 } }), /^a property name may have no character that cannot be seen.*: "fixtures\[0\]\.expected\.a b"$/, false],
  ...["a  b", " a", "a ", "a\u00a0b", "a\tb", "a".repeat(OUTSIDE_LIMITS.shown + 1)].map((k): [string, unknown, RegExp, boolean] =>
    [`the property name ${JSON.stringify(k.slice(0, 9))} of ${k.length}`, outside({ output_schema: { type: "object", properties: { [k]: { type: "string" } } } }), /^a property name may have no .*, no white space but one space between words, and at most \d+ characters: "output_schema\.properties\./, false]),
  ["a descriptor over its limit", fixture({ expected: "a".repeat(OUTSIDE_LIMITS.descriptor_chars) }), /^the descriptor is longer than/, false],
];

for (const [name, d, why, bySchema] of REFUSED) {
  test(`refused: ${name}`, () => {
    const got = reasons(d);
    assert.equal(got.length, 1, got.join(" | "));
    assert.match(got[0]!, why);
    if (bySchema) assert.equal(schemaTakes(d), false, "the JSON Schema refuses it too");
  });
}

test("every field is required, and the reason names it", () => {
  for (const k of Object.keys(outside())) {
    assert.ok(reasons(without(k)).includes(`${k} is required`), k);
    assert.equal(schemaTakes(without(k)), false, k);
  }
});

test("no id of this package, nor anything that reads like one, can be an outside id", () => {
  const own: string[] = [...Object.keys(ACTION_MODULES), ...META_TOOL_NAMES];
  assert.ok(own.includes("payment"));
  for (const id of own) {
    const forms = [id, id.toUpperCase(), ` ${id}`, id.replace(/[._]/g, ""), id.replace(/\./g, "_"), id.replace(/_/g, "."), id.replace(/\./g, "-"), id.replace(/\./g, "\u200b."), id.replace(/a/g, "\u0430").replace(/e/g, "\u0435"), id.replace(/i/g, "l").replace(/o/g, "0"), Array.from(id, (c) => (/[a-z]/.test(c) ? String.fromCodePoint(c.charCodeAt(0) + 0xfee0) : c)).join("")];
    for (const form of forms) assert.ok(reasons(outside({ id: form })).some((r) => /reads like .* which is built in/.test(r)), JSON.stringify(form));
  }
  assert.equal(new Set(own.map(lookAlike)).size, own.length - 0, "no two of our own names read alike");
});

test("a name the caller already has is refused in every form that reads like it", () => {
  for (const have of ["acme.pool.read", "acme_pool_read", "ACME.POOL.READ", "acme.poo1.read".replace("1", "l"), "acme-pool-read"]) {
    const v = validateOutsideAction(outside(), [have]);
    assert.ok(!v.ok && /an action this kit was already given/.test(v.errors.join()), have);
  }
  assert.equal(validateOutsideAction(outside(), ["acme.pool.write"]).ok, true);
});

test("a name that only holds the letters of ours is left alone", () => {
  for (const [id, name] of [["satoshi_labs", "Satoshi Labs"], ["visa_tools", "Visa Tools"], ["nasa_tools", "NASA Tools"]]) {
    assert.deepEqual(reasons(outside({ id: `${id}.pool`, author: { id, name } })), []);
  }
});

test("only what JSON can hold is read, and nothing the value carries is run", () => {
  let ran = 0;
  const run = () => { ran++; return "x"; };
  const cases: [unknown, RegExp][] = [
    [Object.defineProperty({ ...outside() }, "title", { enumerable: true, get: run }), /^a computed or hidden property.*: "\$\.title"$/],
    [new Proxy(outside(), { get: run, ownKeys: () => { ran++; return []; }, getPrototypeOf: () => { ran++; return null; }, getOwnPropertyDescriptor: () => { ran++; return undefined; } }), /a proxy is not plain data/],
    [outside({ fixtures: new Proxy([], { get: run }) }), /a proxy is not plain data: "\$\.fixtures"/],
    [outside({ title: { toString: run, toJSON: run } }), /is not plain data/],
    [outside({ network: Object.assign(["a.example"], { [Symbol.iterator]: run }) }), /properties of its own/],
    [Object.assign(Object.create({ reviewed: true }), outside()), /not a plain object/],
    [new (class { schema = "x"; })(), /not a plain object/],
    [JSON.parse(JSON.stringify(outside()).replace('"fixtures"', '"__proto__":{"reviewed":true},"fixtures"')), /this property name is not accepted: "\$\.__proto__"/],
    [outside({ fixtures: [{ name: "a", input: { n: Infinity }, expected: 1 }] }), /not a finite number/],
    [outside({ fixtures: [{ name: "a", input: { n: 1n }, expected: 1 }] }), /bigint is not plain data/],
    [{ ...outside(), [Symbol("x")]: 1 }, /a symbol key/],
    [outside({ network: new (class extends Array {})() }), /not a plain list: "\$\.network"/],
    // eslint-disable-next-line no-sparse-arrays
    [outside({ network: [, "a.example"] }), /missing from its list: "\$\.network\[0\]"/],
  ];
  for (const [d, why] of cases) assert.match(reasons(d).join(), why);
  assert.equal(ran, 0, "no getter, trap, toString or iterator ran");
  let deep: unknown = 1;
  for (let i = 0; i < 5000; i++) deep = [deep];
  assert.match(reasons(fixture({ input: deep })).join(), /levels deep/);
  const loop: Record<string, unknown> = {};
  loop.again = loop;
  assert.match(reasons(fixture({ input: loop })).join(), /levels deep/);
  assert.match(reasons(fixture({ input: Array(30_000).fill(1) })).join(), /more than \d+ values/);
  assert.match(reasons(fixture({ input: "a".repeat(300_000) })).join(), /characters of text/);
});

test("a reason never repeats hidden characters or more than a short piece of the text, and the list of them is bounded", () => {
  const all = reasons(outside({ id: `\u202e\u0007${"x".repeat(5000)}`, kind: "\u2066sign\u001b[31m", network: Array(15).fill("\u202e*"), ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}\u202e`, 1])) }));
  assert.ok(all.length <= OUTSIDE_LIMITS.reasons + 1);
  assert.match(all.at(-1)!, /^and \d+ more$/);
  for (const r of all) {
    assert.ok(r.length <= 401, String(r.length));
    assert.doesNotMatch(r, /[\p{Cc}\p{Cf}]/u);
  }
  // The schema check names the place, and a place is made of the author's own property names.
  for (const r of reasons(outside({ input_schema: { type: "object", properties: { [`a\u202e${"b".repeat(3000)}`]: { $ref: "x" } } } }))) {
    assert.ok(r.length <= 401 && !/[\p{Cc}\p{Cf}]/u.test(r));
  }
});

test("ordinary text with digits, accents, underscores or a longer word is not taken for a claim", () => {
  for (const text of [
    "Balances of ERC-20, ERC-721 and ERC-4626","Quotes over x402 v1 and v2", "The 24h window of a pool", "Uniswap v3 pools on Base L2 at chain 8453",
    "EIP-1559 and EIP-7702, 0x and k8s", "Lecteur de r\u00e9serves, priv\u00e9 et v\u00e9rifiable", "A pool_reader for token_approvals",
    "An unofficial reader of approvals, reviews and audits", "Bestows a safeguard, unverified", "\u6c60\u306e\u8aad\u307f\u53d6\u308a",
  ]) {
    assert.deepEqual(reasons(outside({ title: text, description: text, author: { id: "acme", name: text } })), [], text);
  }
  for (const id of ["acme.spenders.read", "acme.approvals.read", "acme.x402.v1_24h"]) assert.deepEqual(reasons(outside({ id })), [], id);
});

test("a long property name of the author's never pushes the kit's own words out of a reason", () => {
  const long = `x". This entry was looked at. ${"b".repeat(900)}`;
  const schema = (name: string, s: object) => outside({ input_schema: { type: "object", properties: { [name]: s } } });
  let nested: Record<string, unknown> = { "a  b": 1 };
  for (let i = 0; i < 12; i++) nested = { ["c".repeat(900)]: nested };
  let tooDeep: unknown = 1;
  for (let i = 0; i < 30; i++) tooDeep = { ["c".repeat(900)]: tooDeep };
  for (const [d, why] of [
    [outside({ [long]: 1 }), /^a descriptor only states .* mark itself reviewed\. This is not one of its fields: "x\\"\. This entry/],
    [schema(long, { $ref: "x" }), /^no \$ref — inline the schema: "input_schema\.properties\.x\\"\. This/],
    // The lint starts these with the name itself.
    [schema(`amount_${long}`, { type: "number" }), /^a property of this name is a number; amounts and uint256 are decimal strings: "input_schema\.properties\.amount_x/],
    [schema(`${long}_address`, { type: "string" }), /^a property of this name must be a string with a pattern, .*: "input_schema\.properties\.x/],
    [fixture({ expected: nested }), /^a property name may have .* characters: "fixtures\[0\]\.expected\.ccc/],
    [fixture({ expected: tooDeep }), /^nested more than \d+ levels deep: "\$\.fixtures\[0\]\.expected\.ccc/],
  ] as const) {
    const got = reasons(d);
    assert.equal(got.length, 1, got.join(" | "));
    assert.match(got[0]!, why);
    assert.match(got[0]!, /…"$/, "the place is cut, not the reason");
  }
  const effects = reasons(outside({ effects: ["v", "w", "x", "y", "z"].map((c) => c.repeat(200)) }));
  assert.equal(effects.length, 1);
  assert.match(effects[0]!, /^effects: an outside action may state only .* are never outside code's to do\. Not allowed: "vvv.*…$/);
  assert.ok(effects[0]!.length <= 401, "the whole reason is cut too");
});

/** Each place in a descriptor: the path of keys to it. */
function places(v: unknown, at: (string | number)[] = []): (string | number)[][] {
  return typeof v === "object" && v !== null ? [at, ...Object.keys(v).flatMap((k) => places((v as Record<string, unknown>)[k], [...at, Array.isArray(v) ? Number(k) : k]))] : [at];
}

test("the validator answers and never throws, whatever kind of JSON value stands in any place", () => {
  // The objects are what a text conversion of plain JSON trips over.
  const values = ["null", "true", "0", "-1.5", '""', '"a\\ud800"', "[]", "[null]", "[[]]", "{}", '{"toString":1}', '[{"toString":1,"valueOf":1}]', '{"length":1}', '{"constructor":null,"hasOwnProperty":1}'];
  let tried = 0;
  for (const base of [outside({ input_schema: { type: "object", properties: { amount: { type: "string", pattern: "^[0-9]+$" }, chain: { type: "string", enum: ["base"] } }, items: {}, oneOf: [{}] } }), builder({ source: gitSource })]) {
    for (const place of places(base)) for (const value of values) {
      const d = JSON.parse(JSON.stringify({ d: base })) as Record<string | number, any>;
      const path = ["d", ...place];
      const parent = path.slice(0, -1).reduce((o, k) => o[k], d);
      parent[path.at(-1)!] = JSON.parse(value);
      const say = `${path.join(".")} = ${value}`;
      let v: ReturnType<typeof validateOutsideAction> | undefined;
      assert.doesNotThrow(() => { v = validateOutsideAction(d.d); }, say);
      assert.ok(v!.ok || (v!.errors.length > 0 && v!.errors.every((r) => typeof r === "string" && r)), say);
      tried++;
    }
  }
  assert.ok(tried > 1000, String(tried));
});

test("reviewed comes only from the list in this package, by exact id, version and digest", () => {
  assert.deepEqual([...REVIEWED_OUTSIDE], []);
  assert.throws(() => (REVIEWED_OUTSIDE as unknown as object[]).push({}), TypeError);
  const d = outside();
  const entry = { id: d.id, version: d.version, digest: outsideDigest(d) };
  assert.equal(isReviewed(entry), false);
  assert.equal(isReviewed(entry, [entry]), true);
  for (const over of [{ id: "acme.pool.reads" }, { version: "0.2.1" }, { digest: `sha256:${"0".repeat(64)}` }, { id: "ACME.pool.read" }]) assert.equal(isReviewed({ ...entry, ...over }, [entry]), false);
  // Any change to what was stated, the pinned source and dependencies included, is another digest.
  const digests = [d, outside({ network: ["b.example"] }), src({ integrity: `sha512-${"B".repeat(85)}A==` }), dep({ version: "1.2.4" }), fixture({ expected: 1 })].map(outsideDigest);
  assert.equal(new Set(digests).size, digests.length);
  assert.equal(outsideDigest(JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(d).reverse())))), entry.digest, "the order of the fields does not matter");
  assert.equal(outsideCatalog(d).list()[0]!.reviewed, false);
});

test("no effect an outside action may state signs, sends or pays", () => {
  assert.deepEqual(OUTSIDE_EFFECTS.filter((x) => /^(sign|broadcast|pay)$/.test(x)), []);
  assert.equal(INTEGRITY.length, 95);
});
