// A faulty signer that gives back, or throws an error quoting, its own private key.
// A 32-byte EVM key has the shape of a transaction hash and a 64-byte Solana key
// the shape of a signature, so shape alone lets both through. Every key here is
// made in the test and thrown away. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPublicClient, custom, getAddress } from "viem";
import type { PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createKitMcpServer } from "../src/mcp/server.js";
import { publicMessage, sendErrorDetails } from "../src/send-errors.js";
import { SignerNotSentError, humanApprove, viemLocalSigner } from "../src/signers/index.js";
import { base58Decode, base58Encode, fromBase64, isEd25519KeyPair, splitTransaction, toBase64 } from "../src/solana/codec.js";
import type { UnsignedPayload, UnsignedSolanaTx, UnsignedTypedData } from "../src/spec/index.js";
import type { AnySigner, SignedSolanaTx, Signer, SolanaRpcProvider, SolanaSigner } from "../src/types.js";
import { policy } from "./kit-fixtures.js";
import { OTHER_EVM, evmTx, kitWith, note, solanaTx, uncertain } from "./signer-conformance.js";
import { TX_HASH, inTemp, thrown } from "./spend-fixtures.js";

/** Every way the bytes could be written. The hex is compared without regard to case, and covers 0x too. */
function spellings(bytes: Uint8Array): (text: string) => boolean {
  const b = Buffer.from(bytes);
  const exact = [base58Encode(bytes), b.toString("base64").replace(/=+$/, ""), b.toString("base64url")];
  return (text) => text.toLowerCase().includes(b.toString("hex")) || exact.some((s) => text.includes(s));
}

/** Runs `fn` with the console and every request recorded, then fails if any of it, or any file under `dir`, holds the key. */
async function watched(dir: string, holds: (text: string) => boolean, fn: (w: { clean: (what: string, value: unknown) => void; fetch: typeof fetch; requests: string[] }) => Promise<void>): Promise<void> {
  const clean = (what: string, value: unknown) =>
    assert.equal(holds(typeof value === "string" ? value : inspect(value, { depth: null, showHidden: true, maxStringLength: null, maxArrayLength: null })), false, `${what}: the key was repeated`);
  const requests: string[] = [];
  const fetch = (async (url: unknown, init?: RequestInit) => {
    requests.push(inspect([url, init], { depth: null, maxStringLength: null }));
    return new Response("{}", { status: 201 });
  }) as typeof globalThis.fetch;
  const printed: unknown[] = [];
  const real = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  for (const k of Object.keys(real) as Array<keyof typeof real>) console[k] = (...a: unknown[]) => { printed.push(a); };
  try {
    await fn({ clean, fetch, requests });
  } finally {
    Object.assign(console, real);
  }
  clean("console", printed);
  clean("requests", requests);
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  assert.ok(files.length > 0);
  for (const f of files) clean(f.name, f.name + readFileSync(join(f.parentPath, f.name), "utf8"));
}

/** The result an MCP client gets for `execute`. */
async function throughMcp(kit: ReturnType<typeof kitWith>) {
  const server = createKitMcpServer(kit, { policy, actions: [] });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const { intent_id } = await kit.prepare("test.conform", {});
    return await client.callTool({ name: "execute", arguments: { intent_id } });
  } finally {
    await client.close();
    await server.close();
  }
}

const run = async (kit: ReturnType<typeof kitWith>) => kit.execute({ intent_id: (await kit.prepare("test.conform", {})).intent_id });

const SAFE = "0x1111111111111111111111111111111111111111";
const ZERO = "0x0000000000000000000000000000000000000000";
/** A Safe proposal that `signer` signs and the kit posts to the Safe service. */
const proposal = (signer: string): UnsignedTypedData => ({
  ...note(signer),
  domain: { chainId: 84532, verifyingContract: SAFE },
  types: { SafeTx: [
    { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }, { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" }, { name: "baseGas", type: "uint256" }, { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" }, { name: "refundReceiver", type: "address" }, { name: "nonce", type: "uint256" },
  ] },
  primaryType: "SafeTx",
  message: { to: OTHER_EVM, value: "1000", data: "0x", operation: 0, safeTxGas: "0", baseGas: "0", gasPrice: "0", gasToken: ZERO, refundReceiver: ZERO, nonce: "7" },
  submit: { kind: "safe_tx_service", url: "https://safe-transaction-base-sepolia.safe.global", safe_address: SAFE },
});

/** A throwaway Solana key in the 64-byte form wallets export (the seed, then the public key), its account, and what it signs. */
function solanaKeyPair(seed: Uint8Array = randomBytes(32)) {
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const { d, x } = privateKey.export({ format: "jwk" });
  const bytes = new Uint8Array(Buffer.concat([Buffer.from(d!, "base64url"), Buffer.from(x!, "base64url")]));
  const signed = (u: UnsignedSolanaTx): SignedSolanaTx => {
    const message = splitTransaction(fromBase64(u.transaction_base64))!.message;
    const signature = sign(null, message, privateKey);
    return { transaction_base64: toBase64(Uint8Array.from([1, ...signature, ...message])), signature: base58Encode(signature) };
  };
  return { bytes, account: base58Encode(bytes.slice(32)), signed };
}

/** An EVM signer that answers every request with `value`.`evm` is what it states, if anything. */
const answering = (value: string, address: Signer["address"], evm?: object): Signer => ({
  kind: "ows", testOnly: true, address,
  sendTransaction: async () => ({ tx_hash: value as `0x${string}` }),
  signTypedData: async () => value as `0x${string}`,
  ...(evm ? { signerDescription: { families: { evm } } } : {}),
});

// ── a returned EVM key ──────────────────────────────────────────────────────────

test("a returned EVM private key is refused by the address it gives, and appears nowhere", () => inTemp(async (dir) => {
  const key = generatePrivateKey();
  const { address } = privateKeyToAccount(key);
  const own = async () => address;
  const other = async () => getAddress(OTHER_EVM);
  const fails = async (): Promise<never> => { throw new Error("no address"); };
  const shouted = `0x${key.slice(2).toUpperCase()}`;
  /** A node that answers a broadcast with the key. */
  const node = createPublicClient({ transport: custom({ async request({ method }: { method: string }) {
    if (method === "eth_chainId") return "0x14a34";
    if (method === "eth_sendRawTransaction") return key;
    if (method === "eth_getBlockByNumber") return { baseFeePerGas: "0x1", number: "0x1", gasLimit: "0x1c9c380", transactions: [] };
    return "0x5208";
  } }) }) as PublicClient;
  const HASH = /returned its private key, not a transaction hash/;
  const SIGNATURE = /returned its private key, not a typed-data signature/;

  const cases: Array<[string, AnySigner, UnsignedPayload, RegExp]> = [
    ["the key of `from`", answering(key, own), evmTx(address), HASH],
    ["in capitals", answering(shouted, own), evmTx(address.toLowerCase()), HASH],
    ["`from`, when the signer gives no address", answering(key, fails), evmTx(address), HASH],
    ["no `from`: the signer's address()", answering(key, own), evmTx(null), HASH],
    ["no `from`: the account it states", answering(key, fails, { account: own }), evmTx(null), HASH],
    ["`from` is a contract, address() its owner", answering(key, own, { account: other }), evmTx(OTHER_EVM), HASH],
    ["the RPC's answer", viemLocalSigner({ privateKey: key, rpc: () => node }), evmTx(address), HASH],
    ["through an approval", humanApprove(answering(key, own), async () => true), evmTx(address), HASH],
    ["typed data", answering(key, own), note(address), SIGNATURE],
    ["typed data, in capitals", answering(shouted, own), note(address), SIGNATURE],
    ["typed data, an account it states", answering(key, own, { account: own }), note(address), SIGNATURE],
    ["typed data, an account that is its key", answering(key, own, { account: own, account_is_key: true }), note(address), /returned no typed-data signature/],
    ["a Safe proposal", answering(key, own), proposal(address), SIGNATURE],
    ["a Safe proposal, an account that is its key", answering(key, own, { account: own, account_is_key: true }), proposal(address), SIGNATURE],
    ["without 0x", answering(key.slice(2), own), evmTx(address), /returned no 32-byte transaction hash/],
    ["typed data, without 0x", answering(key.slice(2), own), note(address), /returned no typed-data signature/],
  ];
  const failures: string[] = [];
  await watched(dir, spellings(Buffer.from(key.slice(2), "hex")), async ({ clean, fetch, requests }) => {
    for (const [i, [what, signer, u, says]] of cases.entries()) {
      try {
        const kit = kitWith(join(dir, String(i)), signer, u, { fetch });
        const e = await uncertain(kit, what);
        assert.match(e.message, says, what);
        clean(what, e); // message, stack, own fields and cause
        clean(what, [sendErrorDetails(e), await kit.receipts.read()]);
        const r = await throughMcp(kitWith(join(dir, String(i), "mcp"), signer, u, { fetch }));
        assert.equal(r.isError, true, what);
        clean(what, r);
        assert.deepEqual(requests, [], `${what}: something was sent out`);
      } catch (e) {
        requests.length = 0;
        failures.push(`${what}: ${(e as Error).message.split("\n")[0]!.replaceAll(new RegExp(key.slice(2), "gi"), "[key]")}`);
      }
    }
  }).catch((e: Error) => failures.push(e.message));
  assert.deepEqual(failures, []);
}));

test("a transaction hash is never refused: any 32 bytes that are not the signer's own key are recorded as they came", () => inTemp(async (dir) => {
  const { address } = privateKeyToAccount(generatePrivateKey());
  const own = async () => address;
  // Random ones, no key at all (zero, and above the curve's order), and a key of somebody else.
  const hashes = [...Array.from({ length: 20 }, () => `0x${randomBytes(32).toString("hex")}`), `0x${"00".repeat(32)}`, `0x${"ff".repeat(32)}`, generatePrivateKey(), TX_HASH];
  for (const [i, hash] of hashes.entries()) {
    const r = await run(kitWith(join(dir, String(i)), answering(hash, own), evmTx(i % 2 ? address : null)));
    assert.deepEqual([r.status, r.tx_hash], ["executed", hash]);
  }
  // 32 bytes can be a contract account's signature, whatever its rule for one is, so they are still taken.
  const signature = `0x${randomBytes(32).toString("hex")}`;
  assert.equal((await run(kitWith(join(dir, "typed"), answering(signature, own), note(address)))).typed_data_signature, signature);
}));

test("the signer's accounts are read before it sends, and one that cannot be read does not stop a transaction without `from`", () => inTemp(async (dir) => {
  const asked: string[] = [];
  const signer = answering(TX_HASH, async () => { asked.push("address"); throw new Error("no address"); }, { account: async () => { asked.push("account"); throw new Error("no account"); } });
  signer.sendTransaction = async () => { asked.push("send"); return { tx_hash: TX_HASH }; };
  const r = await run(kitWith(dir, signer, evmTx(null)));
  assert.deepEqual([r.status, r.tx_hash], ["executed", TX_HASH]);
  assert.equal(asked.at(-1), "send", "nothing is asked of the signer once the transaction is out");
}));

test("a signer whose account never answers holds up a send only where the account is compared with `from`", () => inTemp(async (dir) => {
  const key = generatePrivateKey();
  const { address } = privateKeyToAccount(key);
  const own = async () => address;
  const never = () => new Promise<never>(() => {});
  /** What became of the send after 5 seconds, longer than the kit waits for an answer it can do without. */
  const after5s = async (name: string, signer: Signer, from: string | null) => {
    let timer: ReturnType<typeof setTimeout>;
    const kit = kitWith(join(dir, name), signer, evmTx(from));
    const waited = new Promise<string>((r) => { timer = setTimeout(() => r("waiting"), 5_000); });
    return Promise.race([run(kit).then((r) => r.status, (e: Error) => e.message), waited]).finally(() => clearTimeout(timer));
  };
  const results = await Promise.all([
    after5s("stated", answering(TX_HASH, never, { account: own }), address),
    after5s("no-from", answering(TX_HASH, never), null),
    after5s("no-from-stated", answering(TX_HASH, never, { account: never }), null),
    after5s("no-from-key", answering(key, never, { account: own }), null),
    // Here the answer decides whether the transaction is the signer's, so the kit waits for it, as it did.
    after5s("needed", answering(TX_HASH, never), address),
    after5s("needed-stated", answering(TX_HASH, own, { account: never }), address),
  ]);
  assert.deepEqual(results.slice(0, 3), ["executed", "executed", "executed"]);
  assert.match(results[3]!, /returned its private key/, "the account that did answer is still used");
  assert.deepEqual(results.slice(4), ["waiting", "waiting"]);
}));

test("reading an account leaves no timer behind, so the process can exit", () => inTemp(async (dir) => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const before = timers();
  const { address } = privateKeyToAccount(generatePrivateKey());
  const own = async () => address;
  assert.equal((await run(kitWith(join(dir, "a"), answering(TX_HASH, own, { account: own }), evmTx(address)))).status, "executed");
  assert.equal((await run(kitWith(join(dir, "b"), answering(TX_HASH, async () => { throw new Error("no"); }), evmTx(null)))).status, "executed");
  assert.equal(timers(), before);
}));

// ── an error that quotes the signer's own key ───────────────────────────────────

test("a signer or an RPC that throws an error quoting a Solana secret key: the kit does not repeat it", () => inTemp(async (dir) => {
  const { bytes, account, signed } = solanaKeyPair();
  const secret = base58Encode(bytes);
  assert.equal(isEd25519KeyPair(bytes), true);
  const good = signed(solanaTx(account));
  const texts = [`cannot sign with ${secret}`, `{"error":"invalid key:\\n${secret}"}`,`{"key":"${secret}"}`, `key=${secret}, account ${account}`, secret];
  const failing = (e: () => Error): Array<[string, SolanaSigner, SolanaRpcProvider | undefined]> => [
    ["a sending signer", { kind: "solana-local", testOnly: true, sendSolanaTransaction: async () => { throw e(); } }, undefined],
    ["a signer that only signs", { kind: "solana-local", testOnly: true, signSolanaTransaction: async () => { throw e(); } }, () => ({ async request() { assert.fail("not used"); } })],
    ["the RPC", { kind: "solana-local", testOnly: true, signSolanaTransaction: async () => good }, () => ({ async request() { throw e(); } })],
  ];
  await watched(dir, spellings(bytes), async ({ clean, fetch }) => {
    for (const [i, text] of texts.entries()) {
      for (const [j, make] of [() => new Error(text), () => Object.assign(new Error("full"), { shortMessage: text })].entries()) {
        for (const [what, signer, solanaRpc] of failing(make)) {
          const at = join(dir, `${i}-${j}-${what}`);
          const kit = kitWith(at, signer, solanaTx(account), { solanaRpc, fetch });
          const e = await uncertain(kit, what);
          // `cause` is the signer's own error, untouched: its doc says not to log or send it on.
          clean(what, [e.message, sendErrorDetails(e), await kit.receipts.read()]);
          assert.match(e.message, /\[key removed\]/);
          clean(what, await throughMcp(kitWith(join(at, "mcp"), signer, solanaTx(account), { solanaRpc, fetch })));
        }
      }
    }
    // The same for a signer that proves it sent nothing: the USD is released and the message cleaned.
    const kit = kitWith(join(dir, "not-sent"), { kind: "solana-local", testOnly: true, sendSolanaTransaction: async () => { throw new SignerNotSentError(texts[0]!); } }, solanaTx(account), { fetch });
    const e = await thrown(run(kit));
    assert.equal(e.name, "SignerNotSentError");
    clean("not sent", [e.message, await kit.receipts.read()]);
  });
}));

/** A throwaway key pair, written in base58, whose seed starts with these bytes. They decide how long it is. */
const secretFrom = (...first: number[]): string => base58Encode(solanaKeyPair(Buffer.concat([Buffer.from(first), randomBytes(32 - first.length)])).bytes);

test("a Solana secret key is taken out of an error's text whatever is glued to it", () => {
  const keys = {
    "87 characters": secretFrom(1),
    "88 characters": secretFrom(255),
    // Each byte of zero in front is a "1", and the rest can take one of three lengths.
    "a zero byte, 86 characters": secretFrom(0, 1), "a zero byte, 87 characters": secretFrom(0, 100), "a zero byte, 88 characters": secretFrom(0, 255),
    "three zero bytes": secretFrom(0, 0, 0, 1),
  };
  for (const [what, secret] of Object.entries(keys)) assert.ok(!/\d+(?= characters)/.test(what) || secret.length === Number(/\d+(?= characters)/.exec(what)![0]), `${what}: ${secret.length}`);
  // The letters of an escape are base58 too, so they join the run the key is in.
  const before = ["\\n", "\\t", "\\r", "\\b", "\\f", "\\u000a", "%0A", "%22", "%3D", "%3A", "key", "secretKey", "1", "111", "x".repeat(11), "x".repeat(12), "x".repeat(40), "abcdef12".repeat(4)];
  const after = ["\\n", "%22", "n", "end", "x".repeat(11), "x".repeat(12), "x".repeat(40), "abcdef12".repeat(4)];
  const glued = [["", ""], ...before.map((b) => [b, ""]), ...after.map((a) => ["", a]), ["\\n", "end"], ["\\n", "\\n"], ["%22", "%22"], ["key", "key"]];
  const failures: string[] = [];
  for (const [what, secret] of Object.entries(keys)) {
    const pieces = Array.from({ length: secret.length - 19 }, (_, i) => secret.slice(i, i + 20));
    for (const [b, a] of glued) {
      const out = publicMessage(new Error(`{"error":"invalid key:${b}${secret}${a}"}`));
      const cut = /^\{"error":"invalid key:.*\[(key|data) removed\].*"\}$/.test(out);
      if (!cut || pieces.some((p) => out.includes(p))) failures.push(`${what}, between ${JSON.stringify(b)} and ${JSON.stringify(a)}`);
    }
  }
  assert.deepEqual(failures, []);
});

test("a Solana signature stays whatever is glued to it, and so do a hundred of them", () => {
  const { account, signed } = solanaKeyPair();
  const signatures = Array.from({ length: 100 }, (_, i) => signed(solanaTx(account, BigInt(i + 1))).signature);
  for (const [i, s] of signatures.entries()) {
    const next = signatures[(i + 1) % signatures.length]!;
    for (const text of [s, `{"error":"not confirmed:\\n${s}\\n"}`, `tx=%22${s}%22`, `see solscan.io/tx/${s} for it`, `explorer.solana.com/tx/${s}?cluster=devnet`, `${s},${next}`, `signature${s}`]) {
      assert.equal(publicMessage(new Error(text)), text);
    }
  }
  const all = signatures.join("\n");
  assert.equal(publicMessage(new Error(all)), all);
});

test("a text with more base58 runs than are read loses the rest, a key among them", () => {
  const { bytes, account, signed } = solanaKeyPair();
  const { signature } = signed(solanaTx(account));
  const secret = base58Encode(bytes);
  const out = publicMessage(new Error(`${signature} ${`${"2".repeat(99)} `.repeat(1_000)}\\n${secret}`));
  assert.ok(out.startsWith(`${signature} `), "the first ones are read");
  assert.ok(out.endsWith("\\[data removed]"), "what is not read goes");
});

test("an error's text keeps what an owner looks a payment up by: Solana signatures, accounts, and a run that is no key pair", () => {
  const { bytes, account, signed } = solanaKeyPair();
  for (let n = 1n; n <= 20n; n++) {
    const { signature } = signed(solanaTx(account, n));
    const text = `transaction ${signature} from ${account} was not confirmed`;
    assert.equal(publicMessage(new Error(text)), text);
  }
  const almost = base58Encode(bytes.map((b, i) => (i === 63 ? b ^ 1 : b)));
  assert.equal(publicMessage(new Error(almost)), almost);
  assert.equal(isEd25519KeyPair(base58Decode(almost)), false);
});

test("a signer that throws an error quoting its EVM key: the hex is not repeated, with or without 0x", () => inTemp(async (dir) => {
  const key = generatePrivateKey();
  const { address } = privateKeyToAccount(key);
  await watched(dir, spellings(Buffer.from(key.slice(2), "hex")), async ({ clean, fetch, requests }) => {
    for (const [i, text] of [`bad key ${key}`, `bad key ${key.slice(2)}`, `bad key ${key.slice(2).toUpperCase()}.`, `{"key":"${key}"}`].entries()) {
      const throws = async (): Promise<never> => { throw new Error(text); };
      const signer: Signer = { kind: "ows", testOnly: true, address: async () => address, sendTransaction: throws, signTypedData: throws };
      for (const [j, u] of [evmTx(address), note(address), proposal(address)].entries()) {
        const at = join(dir, `${i}-${j}`);
        const kit = kitWith(at, signer, u, { fetch });
        const e = await uncertain(kit, text.slice(0, 7));
        clean(u.kind, [e.message, sendErrorDetails(e), await kit.receipts.read()]);
        clean(u.kind, await throughMcp(kitWith(join(at, "mcp"), signer, u, { fetch })));
      }
    }
    assert.deepEqual(requests, []);
  });
}));
