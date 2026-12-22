// A contract picks its revert text and a server its answer, so the code that cleans
// error messages runs on text a stranger chose. It must not take minutes over it,
// remove words the stranger named, or throw what it was cleaning. The limit below is
// generous: each cost it guards against was minutes. Every key here is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpRequestError, RpcRequestError } from "viem";
import { parseBridgeInput } from "../src/actions/_bridge.js";
import { UncertainSendError, doorMessage, redactText, sendErrorDetails, withReadable, withoutAddresses } from "../src/send-errors.js";
import { base58Encode } from "../src/solana/codec.js";

const KEY = "madeUpPathKey_ZzYyXxWw99";
const RPC = `https://rpc.example/v2/${KEY}`;
const LENGTH = 300_000;
const LIMIT_MS = 1_000;

const fill = (s: string): string => s.repeat(Math.ceil(LENGTH / s.length)).slice(0, LENGTH);

function inTime<T>(what: string, run: () => T): T {
  const start = performance.now();
  const out = run();
  const ms = performance.now() - start;
  assert.ok(ms < LIMIT_MS, `${what} took ${Math.round(ms)} ms`);
  return out;
}

/** An error with this short message, caused by a request to the made-up RPC. */
const said = (shortMessage: string): Error => Object.assign(new Error("full", { cause: new HttpRequestError({ url: RPC }) }), { shortMessage });

test("300,000 characters of any shape are cleaned in under a second", () => {
  const shapes: Record<string, string> = {
    letters: "a", "scheme characters": "a1+.-", digits: "1", dots: ".", "a colon after each letter": "a:", "colons and slashes": "://", "empty URLs": "a:// ",
    "hex one short of a run": `${"0".repeat(31)}g`, "0x again and again": "0x", "data one short of a run": `${"Z".repeat(99)} `,
    "the address, one short": `${RPC.slice(0, -1)} `, "the host": "rpc.example", "the kept path, one short": "/made-up/policy.jso ", "percent codes": "%41",
    "base58, 64 bytes each": `${base58Encode(new Uint8Array(64).fill(255))} `, "base58, one long run": "z", "base58, the most places a key can start": `${"2".repeat(99)} `,
    "base58, between kept strings": `${"2".repeat(99)} /made-up/policy.json `, "base58, zero bytes": `${"1".repeat(99)} `, "base58, one short of a run": `${"z".repeat(79)} `,
  };
  const kept = "/made-up/policy.json";
  for (const [name, shape] of Object.entries(shapes)) {
    const text = fill(shape);
    inTime(name, () => doorMessage(said(text)));
    inTime(`${name}, with a kept string`, () => doorMessage(withReadable(said(text), kept)));
    inTime(`${name}, as a provider's output`, () => withoutAddresses(text, [RPC]));
  }
});

test("a URL is still taken out right after a long run, and what stood before it stays", () => {
  for (const run of [fill("a"), fill("a1+.-"), "9".repeat(50), "a".repeat(50)]) {
    const out = inTime("a run and a URL", () => doorMessage(Object.assign(new Error("x"), { shortMessage: `${run}${RPC} end` })));
    assert.ok(!out.includes(KEY) && !out.includes("rpc.example"));
    assert.match(out, /\[url removed\] end$/);
  }
  assert.equal(redactText(`1.${RPC}, (${RPC}) -wss://x.example/k`), "1.[url removed] ([url removed] -[url removed]");
  assert.equal(redactText(`-${RPC}`, [RPC]), `-${RPC}`);
});

test("50,000 'URL: ...' lines in an error's own words cost nothing and hide no key", () => {
  const lines = Array.from({ length: 50_000 }, (_, i) => `URL: x${i}`).join("\n");
  const e = new Error(`${lines}\nthe node said bad ${KEY}`, { cause: new HttpRequestError({ url: RPC }) });
  const out = inTime("URL lines", () => doorMessage(e));
  assert.ok(!out.includes(KEY));
  assert.match(out, /URL: x49999\nthe node said bad \[rpc address removed\]$/);
});

test("a stranger's text cannot choose the words that are removed", () => {
  const may = "it may have been sent";
  assert.equal(doorMessage(Object.assign(new Error("reverted\nURL: sent\nURL: been"), { shortMessage: may })), may);
  // A server's answer is not an address either, whatever fields it has.
  const answer = new RpcRequestError({ body: {}, url: RPC, error: { code: 3, message: "URL: sent", url: "sent" } as never });
  assert.equal(doorMessage(Object.assign(new Error("x", { cause: answer }), { shortMessage: may })), may);
  // An offchain lookup (ERC-3668) asks a gateway the contract names, and viem puts that address in `url`.
  const lookup = (cause: Error) => Object.assign(new Error("x", { cause }), { name: "OffchainLookupError", shortMessage: `${may}. ${KEY}` });
  assert.equal(doorMessage(lookup(new HttpRequestError({ url: "https://sent./have" }))), `${may}. ${KEY}`);
  // The call that follows the gateway's answer goes to the RPC again, inside an error of its own.
  assert.equal(doorMessage(lookup(new Error("call", { cause: new HttpRequestError({ url: RPC }) }))), `${may}. [rpc address removed]`);
});

test("cleaning that fails gives a fixed sentence, never an error with an address in it", () => {
  const fixed = "the error's text could not be cleaned, so it is not shown";
  const long = `https://shop.example/${fill("x")}?key=${KEY}`; // too long for a pattern
  assert.equal(doorMessage(withReadable(new Error(`${long} answered HTTP 200`), long)), fixed);
  const odd = Object.defineProperty(new Error("x"), "url", { get: () => { throw new Error(RPC); } });
  assert.equal(doorMessage(odd), fixed);
  assert.equal(doorMessage(Object.create(null)), fixed);
  assert.equal(withoutAddresses("text", { [Symbol.iterator]: () => { throw new Error(RPC); } }), fixed);
  // An address of any length is not made into a pattern.
  assert.equal(withoutAddresses(`at ${long} it failed`, [long]), "at [rpc address removed] it failed");
  // A send error keeps what matters.
  for (const cause of [odd, said(fill("a"))]) {
    const e = inTime("a send error", () => new UncertainSendError("intent_1", cause, null, odd));
    assert.match(doorMessage(e), /intent intent_1 reached the signer and may have been sent; it stays counted/);
    assert.equal(sendErrorDetails(e)?.code, "uncertain_send");
  }
});

test("a key the server repeats decoded is taken out too, and malformed percent codes do not throw", () => {
  const says = (url: string, text: string) => withoutAddresses(text, [url]);
  assert.equal(says("https://rpc.example/v2/madeUp%2FKey%2B0123456789", "bad madeUp/Key+0123456789 and madeUp%2FKey%2B0123456789"), "bad [rpc address removed] and [rpc address removed]");
  assert.equal(says("https://user:made%40Up%3APass!@rpc.example/", "bad made@Up:Pass!"),"bad [rpc address removed]");
  assert.equal(says("https://rpc.example/v2/madeUp%zzKey%2F0123456789%", "bad madeUp%zzKey/0123456789%, madeUp%zzKey%2F0123456789%"), "bad [rpc address removed], [rpc address removed]");
  assert.equal(says("https://rpc.example/v2/%E0%A4%A_madeUpKey01234", "fine"), "fine");
});

test("a same-chain bridge names swap.prepare only as something trade mode has", () => {
  assert.throws(
    () => parseBridgeInput({ from_chain: "base", to_chain: "base" }, "bridge.quote", false),
    /a same-chain trade is swap\.quote \(or, in trade mode, swap\.prepare\)$/,
  );
});
