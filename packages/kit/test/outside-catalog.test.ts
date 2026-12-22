// Discovery and the fixture check: descriptors in, plain data out.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OUTSIDE_FILE_MAX_BYTES, OUTSIDE_LIMITS,OUTSIDE_MAX_ENTRIES, checkFixtures, outsideCatalog, readOutsideFile } from "../src/outside/index.js";
import { builder, outside } from "./outside-fixtures.js";

const TMP = mkdtempSync(join(tmpdir(), "sato-kit-outside-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

test("an entry is listed and described as not callable, with the reason, and the author's part is marked", () => {
  const c = outsideCatalog([outside(), builder()]);
  assert.deepEqual(c.refused, []);
  assert.deepEqual(c.list().map((x) => [x.id, x.callable, x.reviewed]), [["acme.pool.read", false, false], ["acme.pool.join", false, false]]);
  for (const x of c.list()) assert.match(x.why_not, /does not run outside code/);
  assert.deepEqual(c.list("JOIN").map((x) => x.id), ["acme.pool.join"]);
  const d = c.describe("acme.pool.read")!;
  assert.equal(d.callable, false);
  assert.deepEqual(d.stated_by_author.source, outside().source);
  assert.deepEqual(d.stated_by_author.fixture_names, ["one_pool"]);
  assert.equal(c.describe("acme_pool_read"), null, "described by its exact id only");
  // Nothing a caller holds can be called or changed.
  for (const v of [...Object.values(d), ...Object.values(c.list()[0]!)]) assert.notEqual(typeof v, "function");
  assert.throws(() => { (c.list()[0] as { callable: boolean }).callable = true; }, TypeError);
  assert.throws(() => { (c as { refusal: unknown }).refusal = () => null; }, TypeError);
});

test("the author's text is bounded and has no control or direction-changing character when it is shown", () => {
  const d = outside({ description: `Reads.\u202e\u0000\n\u001b[2J\u2066 ${"a".repeat(980)}`, title: "Read\u200b\u202e a\r\npool", author: { id: "acme", name: "Ac\u2067me" }, output_schema: { type: "object", description: `x\u202e${"b".repeat(5000)}` } });
  const c = outsideCatalog(d);
  const shown = JSON.stringify([c.list(), c.describe("acme.pool.read")]);
  assert.doesNotMatch(shown, /[\p{Cc}\p{Cf}]|\\u00|\\n|\\r/u);
  assert.doesNotMatch(shown, /b{1001}/);
  assert.equal(c.list()[0]!.title, "Read a pool");
});

test("one malformed descriptor is refused by itself: the others are still listed, and a name that is not text is no entry", () => {
  const odd = JSON.parse('{"package":{"toString":1},"version":{"toString":1},"integrity":""}');
  const c = outsideCatalog([outside(), builder({ dependencies: [odd, odd] })]);
  assert.deepEqual(c.list().map((x) => x.id), ["acme.pool.read"]);
  assert.deepEqual(c.refused.map((r) => r.at), [1]);
  assert.match(c.refused[0]!.reasons.join(), /dependencies\[1\]\.package must be an npm package name; it is a value of type object/);
  assert.doesNotMatch(c.refused[0]!.reasons.join(), /listed twice/);
  assert.equal(c.refusal(odd.package), null);
  assert.equal(c.describe(odd.package), null);
  for (const query of [null, 1, {}, odd.package, ["acme"]] as never[]) assert.deepEqual(c.list(query), []);
  assert.equal(c.list(undefined).length, 1);
});

test("a revoked proxy, alone or in a list, is one refusal and no exception", () => {
  for (const target of [{}, []]) {
    const { proxy, revoke } = Proxy.revocable(target, {});
    revoke();
    for (const [supplied, listed] of [[proxy, 0], [[outside(), proxy], 1]] as const) {
      const c = outsideCatalog(supplied);
      assert.equal(c.list().length, listed);
      assert.equal(c.refused.length, 1);
      assert.match(c.refused[0]!.reasons.join(), /a proxy is not plain data/);
    }
  }
});

test("describe() shows every property name of a schema as it was written", () => {
  const properties = { "two words": { type: "string" }, ["n".repeat(OUTSIDE_LIMITS.shown)]: { type: "string" }, "": { type: "string" } };
  const c = outsideCatalog(outside({ input_schema: { type: "object", properties } }));
  assert.deepEqual(c.describe("acme.pool.read")!.stated_by_author.input_schema.properties, properties);
});

test("a second entry whose id reads like the first is left out and named, whatever its version", () => {
  const c = outsideCatalog([outside(), outside({ version: "9.0.0" }), outside({ id: "acme.poolread" }), outside({ id: "acme.p00l.read" })]);
  assert.equal(c.list().length, 1);
  assert.equal(c.list()[0]!.version, "0.2.0");
  assert.deepEqual(c.refused.map((r) => r.at), [1, 2, 3]);
  for (const r of c.refused) assert.match(r.reasons.join(), /reads like/);
});

test("a list is read without running anything on it, and it has a limit", () => {
  let ran = 0;
  const list = [outside()];
  Object.defineProperty(list, 1, { enumerable: true, get() { ran++; return builder(); } });
  assert.deepEqual(outsideCatalog(list).refused.map((r) => r.at), [1]);
  assert.deepEqual(outsideCatalog(new Proxy([outside()], { get() { ran++; return undefined; } })).list(), []);
  assert.equal(ran, 0);
  assert.throws(() => outsideCatalog(Array(OUTSIDE_MAX_ENTRIES + 1).fill(outside())), /at most/);
});

test("only a bounded JSON file on this machine is read", async () => {
  const put = (name: string, text: string) => { writeFileSync(join(TMP, name), text); return name; };
  assert.equal((await readOutsideFile(put("one.json", JSON.stringify(outside())), TMP)).list().length, 1);
  mkdirSync(join(TMP, "dir.json"));
  execFileSync("mkfifo", [join(TMP, "pipe.json")]);
  const marker = "do-not-repeat-this-text";
  for (const [path, why] of [
    ["https://acme.example/a.json", /is an address, not a file/],
    ["file:///a.json", /is an address, not a file/],
    ["data:application/json,1.json", /is an address, not a file/],
    [put("code.js", "globalThis.ran = 1"), /must be a \.json file/],
    ["", /has no name/],
    ["none.json", /could not be read \(ENOENT\)/],
    ["dir.json", /not a regular file/],
    ["pipe.json", /not a regular file/],
    [put("bad.json", `{${marker}`), /is not valid JSON/],
    [put("many.json", JSON.stringify(Array(OUTSIDE_MAX_ENTRIES + 1).fill(1))), /"many\.json": at most/],
    [put("big.json"," ".repeat(OUTSIDE_FILE_MAX_BYTES + 1)), /is larger than/],
  ] as const) {
    await assert.rejects(readOutsideFile(path, TMP), (e: Error) => {
      assert.equal(e.name, "OutsideFileError");
      assert.match(e.message, why);
      return !e.message.includes(marker);
    }, path);
  }
});

test("a supplied result is compared with the fixtures as data, and nothing the author wrote runs", () => {
  const good = { one_pool: { hops: [1, 2], reserve: "10" } };
  assert.deepEqual(checkFixtures(outside(), good), { ok: true, checks: [{ ok: true, fixture: "one_pool" }] });
  const why = (results: unknown, d: unknown = outside()) => {
    const r = checkFixtures(d, results as Record<string, unknown>);
    assert.equal(r.ok, false);
    return r.checks.flatMap((c) => (c.ok ? [] : c.reasons)).join(" | ");
  };
  assert.match(why({}), /no result was supplied/);
  assert.match(why({ one_pool: { reserve: 10, hops: [1, 2] } }), /\$\.reserve: expected "10", got 10/);
  assert.match(why({ one_pool: { reserve: "10", hops: [2, 1] } }), /\$\.hops\[0\]: expected 1, got 2/);
  assert.match(why({ one_pool: { reserve: "10" } }), /\$\.hops: missing/);
  assert.match(why({ one_pool: { reserve: "10", hops: [1, 2], extra: 1 } }), /\$\.extra: not expected/);
  assert.match(why({ one_pool: { reserve: "10", hops: { 0: 1, 1: 2 } } }), /expected a list, got a object/);
  assert.match(why({ one_pool: null }), /got null/);
  assert.match(why({ ...good, other: 1 }), /has no fixture of this name/);
  assert.match(why([]), /results must be an object/);
  assert.match(why(good, outside({ kind: "signer" })), /the descriptor is refused/);
  let ran = 0;
  assert.match(why({ one_pool: { get reserve() { ran++; return "10"; }, hops: [1, 2] } }), /computed or hidden property/);
  assert.match(why({ one_pool: { ...good.one_pool, toJSON: () => { ran++; return good.one_pool; } } }), /not plain data/);
  assert.equal(ran, 0);
  assert.equal(Object.hasOwn(Object.prototype, "reserve"), false);
  // A fixture named like an inherited property is not matched by the inherited one.
  assert.match(why({}, outside({ fixtures: [{ name: "constructor", input: {}, expected: {} }] })), /no result was supplied/);
});
