// The Hub signature check: a port of the Sato Agent kit's src/hub-signature.js, held to the same rules on the same captured answers.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { HUB_JWKS_URL, HubSignatureError, PINNED_HUB_KEYS, resetHubKeyCache, verifyHubSignature } from "../src/hub/signature.js";
import { fakeFetch } from "./fixtures/actions-harness.js";
import type { Route } from "./fixtures/actions-harness.js";
import { FX, FX_PINNED, SIGNED_MS, forge, ownKey } from "./fixtures/preview-harness.js";

beforeEach(resetHubKeyCache);

const body = () => structuredClone(FX.answers.preview!.body);
const keys: Route = { match: (u) => u === HUB_JWKS_URL, body: FX.jwks };
const check = (b: any, over: Partial<Parameters<typeof verifyHubSignature>[1]> = {}, routes: Route[] = [keys]) => {
  const f = fakeFetch(routes);
  return { calls: f.calls, done: verifyHubSignature(b, { fetch: f.fetch, now: SIGNED_MS + 1000, maxAgeMs: 120_000, userAgent: "ua/1", pinned: FX_PINNED, ...over }) };
};
const refused = (code: string) => (e: unknown) => e instanceof HubSignatureError && e.code === code;

test("a captured answer holds, and one changed character does not", async () => {
  assert.deepEqual(await check(body()).done, { kid: "1030df4c", signed_at: body().meta.signature.signed_at });
  for (const change of [
    (b: any) => { b.expected_out = "2512345678901235"; },
    (b: any) => { b.meta.added = 1; },
    (b: any) => { b.extra = null; },
    (b: any) => { b.meta.signature.signed_at = new Date(SIGNED_MS + 1).toISOString(); },
    (b: any) => { b.meta.signature.sig = b.meta.signature.sig.slice(0, 40); },
    (b: any) => { b.meta.signature.alg = "none"; },
    (b: any) => { b.meta.signature.kid = 5; },
  ]) {
    const b = body();
    change(b);
    await assert.rejects(check(b).done, refused("bad_signature"), String(change));
  }
});

test("no signature block is its own refusal", async () => {
  for (const b of [{}, { meta: null }, { meta: {} }, { meta: { signature: "x" } }]) await assert.rejects(check(b).done, refused("missing_signature"));
});

test("a key this version does not hold is refused before any network call, and its id is not repeated", async () => {
  for (const kid of ["deadbeef", "__proto__", "constructor"]) {
    const b = body();
    b.meta.signature.kid = kid;
    const c = check(b);
    await assert.rejects(c.done, (e: any) => refused("unknown_kid")(e) && !e.message.includes(kid));
    assert.equal(c.calls.length, 0);
  }
});

test("a published key with other bytes than the pinned one, or a pinned label that is not its key's hash, is refused", async () => {
  const other = ownKey();
  const swapped = { match: keys.match, body: { keys: [{ ...FX.jwks.keys[0], x: other.x }] } };
  await assert.rejects(check(body(), {}, [swapped]).done, refused("unknown_kid"));
  resetHubKeyCache();
  const mislabelled = forge(body(), () => {}, { key: { ...other, kid: "00000000" } });
  await assert.rejects(check(mislabelled, { pinned: { "00000000": other.x } }, [{ match: keys.match, body: { keys: [{ kty: "OKP", crv: "Ed25519", kid: "00000000", x: other.x }] } }]).done, refused("unknown_kid"));
});

test("when the key list cannot be had, the pinned key decides", async () => {
  for (const down of [{ ...keys, status: 503 }, { ...keys, body: { nope: 1 } }, { ...keys, body: { keys: [], pad: "x".repeat(70_000) } }, { match: () => false }] as Route[]) {
    resetHubKeyCache();
    assert.equal((await check(body(), {}, [down]).done).kid, "1030df4c");
    const b = body();
    b.expected_out = "1";
    await assert.rejects(check(b, {}, [down]).done, refused("bad_signature"));
  }
});

test("too old and dated ahead are only said once the signature held", async () => {
  await assert.rejects(check(body(), { now: SIGNED_MS + 121_000 }).done, refused("stale"));
  await assert.rejects(check(body(), { now: SIGNED_MS - 31_000 }).done, refused("future"));
  assert.ok(await check(body(), { now: SIGNED_MS - 29_000 }).done);
  const b = body();
  b.expected_out = "1";
  await assert.rejects(check(b, { now: SIGNED_MS + 999_000 }).done, refused("bad_signature"));
});

test("an answer nested too deeply to write out is a bad signature, not a crash", async () => {
  const b = body();
  b.deep = JSON.parse("[".repeat(50_000) + "]".repeat(50_000));
  await assert.rejects(check(b).done, refused("bad_signature"));
});

test("the key list is fetched once an hour, and once more for a key it lacks after a minute", async () => {
  const f = fakeFetch([keys]);
  const opts = { fetch: f.fetch, now: SIGNED_MS, maxAgeMs: 10 * 3_600_000, userAgent: "ua/1", pinned: FX_PINNED };
  await verifyHubSignature(body(), opts);
  await verifyHubSignature(body(), { ...opts, now: SIGNED_MS + 59 * 60_000 });
  assert.equal(f.calls.length, 1);
  await verifyHubSignature(body(), { ...opts, now: SIGNED_MS + 61 * 60_000 });
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[0]!.headers, { accept: "application/json", "user-agent": "ua/1" });

  resetHubKeyCache();
  const empty = fakeFetch([{ match: keys.match, body: { keys: [] } }]);
  const lacking = { ...opts, fetch: empty.fetch };
  await assert.rejects(verifyHubSignature(body(), lacking), refused("unknown_kid"));
  await assert.rejects(verifyHubSignature(body(), { ...lacking, now: SIGNED_MS + 30_000 }), refused("unknown_kid"));
  assert.equal(empty.calls.length, 1, "no second fetch within a minute");
  assert.ok(await verifyHubSignature(body(), { ...opts, now: SIGNED_MS + 61_000 }), "the new list has it");
});

test("the pinned production key's label is the hash of the key", async () => {
  const { createHash } = await import("node:crypto");
  for (const [kid, x] of Object.entries(PINNED_HUB_KEYS)) assert.equal(createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex").slice(0, 8), kid);
});
