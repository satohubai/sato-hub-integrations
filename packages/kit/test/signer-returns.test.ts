// What execute accepts back from a signer, form by form: long contract-account
// signatures, the compact form, a chain id written as a string, a v0 Solana
// transaction with lookup tables, and what an operator can look up afterwards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  AccountRole, address, appendTransactionMessageInstruction, blockhash, compileTransaction, compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { parseSignature, serializeCompactSignature, signatureToCompactSignature } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createKitMcpServer } from "../src/mcp/server.js";
import { sendErrorDetails } from "../src/send-errors.js";
import type { UncertainSendError } from "../src/send-errors.js";
import { humanApprove, solanaLocalSigner } from "../src/signers/index.js";
import { base58Decode, base58Encode, fromBase64, isEd25519KeyPair, readTransaction, splitTransaction, toBase64 } from "../src/solana/codec.js";
import type { UnsignedSolanaTx, UnsignedTypedData } from "../src/spec/index.js";
import type { AnySigner, SignedSolanaTx, Signer, SolanaRpcProvider, SolanaSigner } from "../src/types.js";
import { BLOCKHASH, PRIVATE_URL, evmTx, firstSignature, kitWith, note, refusedReleased, solanaTx, uncertain } from "./signer-conformance.js";
import { policy } from "./kit-fixtures.js";
import { ADDR, SOL_SIG, inTemp, stubSigner } from "./spend-fixtures.js";

const run = async (kit: ReturnType<typeof kitWith>) => kit.execute({ intent_id: (await kit.prepare("test.conform", {})).intent_id });

// ── typed data: a contract account's signature ──────────────────────────────────

/** An EVM signer whose typed-data signature is `signature`. States only what `evm` says. */
const typedSigner = (signature: unknown, evm?: object, account: string = ADDR): Signer => ({
  kind: "ows", testOnly: true,
  address: async () => account as `0x${string}`,
  sendTransaction: async () => assert.fail("not used"),
  signTypedData: async () => signature as `0x${string}`,
  ...(evm ? { signerDescription: { families: { evm } } } : {}),
});
/** An ERC-6492 signature of a few hundred bytes: wrapped factory data, then the magic suffix. */
const LONG = `0x${"ab".repeat(416)}${"6492".repeat(16)}` as const;

test("a contract account's typed-data signature of any length is recorded as it came", () => inTemp(async (dir) => {
  const states: Record<string, object | undefined> = { nothing: undefined, "an account": { account: async () => ADDR }, "not its key": { account_is_key: false } };
  for (const [what, evm] of Object.entries(states)) {
    for (const signature of [LONG, `0x${"ab".repeat(96)}`, "0x01", `0x${"00".repeat(65_536)}`]) {
      const kit = kitWith(join(dir, what, String(signature.length)), typedSigner(signature, evm), note(ADDR));
      const r = await run(kit);
      assert.deepEqual([r.status, r.typed_data_signature === signature], ["executed", true], `${what}: ${signature.length}`);
      assert.equal((await kit.receipts.read()).at(-1)!.typed_data_signature === signature, true);
      assert.equal((await kit.receipts.verify()).ok, true);
    }
  }
  const approved = humanApprove(typedSigner(LONG), async () => true);
  assert.equal((await run(kitWith(join(dir, "approved"), approved, note(ADDR)))).typed_data_signature, LONG);
}));

test("a typed-data signature that is empty, no whole number of bytes, not hex or too long is an uncertain send", () => inTemp(async (dir) => {
  for (const [i, signature] of ["0x", "0xabc", "0xzz", "abcd", PRIVATE_URL, `${LONG}\n`, `0x${"00".repeat(65_537)}`, undefined].entries()) {
    await uncertain(kitWith(join(dir, String(i)), typedSigner(signature), note(ADDR)), String(signature).slice(0, 20));
  }
}));

test("a signer that states its account is its key is still held to 64 or 65 bytes", () => inTemp(async (dir) => {
  await uncertain(kitWith(dir, typedSigner(LONG, { account_is_key: true }), note(ADDR)), "a long signature from a key");
}));

// ── typed data: compact form, and a chain id written as a string ────────────────

const compact = (signature: `0x${string}`) => serializeCompactSignature(signatureToCompactSignature(parseSignature(signature)));
const KEYED = { account_is_key: true };

test("a 64-byte compact signature (EIP-2098) recovers to the account, and one over other data does not", () => inTemp(async (dir) => {
  const key = privateKeyToAccount(generatePrivateKey());
  // Both recovery bits, whichever way a given signature falls.
  const seen = new Set<number>();
  for (let n = 1; seen.size < 2 && n < 40; n++) {
    const asked = note(key.address, String(n));
    const full = await key.signTypedData(asked as never);
    const signature = compact(full);
    assert.equal(signature.length, 130);
    seen.add(parseSignature(full).yParity);
    const r = await run(kitWith(join(dir, String(n)), typedSigner(signature, KEYED, key.address), asked));
    assert.deepEqual([r.status, r.typed_data_signature], ["executed", signature]);
  }
  assert.equal(seen.size, 2);
  const other = compact(await key.signTypedData(note(key.address, "999") as never));
  const e = await uncertain(kitWith(join(dir, "other"), typedSigner(other, KEYED, key.address), note(key.address)), "compact, other data");
  assert.match(e.message, /signature of the requested typed data/);
}));

test("a chainId written as a string: compared when EIP712Domain declares it, else held to the shape only", () => inTemp(async (dir) => {
  const key = privateKeyToAccount(generatePrivateKey());
  const plain = note(key.address);
  const asText: UnsignedTypedData = { ...plain, domain: { ...plain.domain, chainId: "84532" } };
  const declared: UnsignedTypedData = { ...asText, types: { ...plain.types, EIP712Domain: [{ name: "name", type: "string" }, { name: "chainId", type: "uint256" }] } };
  const good = await key.signTypedData(plain as never); // what a wallet that reads the text as a number signs
  const other = await key.signTypedData(note(key.address, "2") as never);

  const kit = (name: string, signature: string, u: UnsignedTypedData) => kitWith(join(dir, name), typedSigner(signature, KEYED, key.address), u);
  assert.equal((await run(kit("declared", good, declared))).typed_data_signature, good);
  await uncertain(kit("declared-other", other, declared), "declared, over other data");
  // viem leaves an undeclared string chainId out of the hash and other wallets do not, so nothing can be concluded.
  assert.equal((await run(kit("undeclared", good, asText))).typed_data_signature, good);
  assert.equal((await run(kit("undeclared-other", other, asText))).typed_data_signature, other);
}));

// ── a v0 Solana transaction with a lookup table ─────────────────────────────────

const TABLE = base58Encode(new Uint8Array(32).fill(21));
const LOOKED_UP = [31, 32, 33].map((n) => base58Encode(new Uint8Array(32).fill(n)));
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

/** A v0 transaction that reads `account` through a lookup table. */
function v0(feePayer: string, account = LOOKED_UP[1]!): UnsignedSolanaTx {
  const message = compressTransactionMessageUsingAddressLookupTables(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(address(feePayer), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(BLOCKHASH), lastValidBlockHeight: 100n }, m),
      (m) => appendTransactionMessageInstruction({ programAddress: address(MEMO), accounts: [{ address: address(account), role: AccountRole.WRITABLE }], data: Uint8Array.of(1, 2) }, m),
    ),
    { [address(TABLE)]: LOOKED_UP.map((a) => address(a)) } as never,
  );
  return solanaTx(feePayer, 1n, { transaction_base64: getBase64EncodedWireTransaction(compileTransaction(message as never)) });
}

const sendRpc = (sent: string[]): SolanaRpcProvider => () => ({ async request(method, params) {
  assert.equal(method, "sendTransaction");
  sent.push(params[0] as string);
  return firstSignature(params[0] as string);
} });
/** Signs with a real throwaway key, after `edit` chose what to sign. */
async function signOnly(edit: (tx: UnsignedSolanaTx) => UnsignedSolanaTx = (tx) => tx) {
  const local = solanaLocalSigner({ generate: true });
  const signer: SolanaSigner = { kind: "solana-local", testOnly: true, signSolanaTransaction: async (tx) => local.signSolanaTransaction(edit(tx)) };
  return { signer, account: await local.publicKey(), local };
}

test("splitTransaction reads a v0 transaction with a lookup table: its signers, its slots and the whole message", async () => {
  const { account, local } = await signOnly();
  const u = v0(account);
  const wire = fromBase64(u.transaction_base64);
  assert.equal(readTransaction(wire).version, 0);
  assert.ok(!readTransaction(wire).account_keys.includes(LOOKED_UP[1]!), "the account is named through the table, not in the message");
  const p = splitTransaction(wire)!;
  assert.deepEqual(p.signers, [account]);
  assert.deepEqual(p.signatures, [new Uint8Array(64)]);
  assert.deepEqual(p.message, wire.slice(65), "the version byte and the lookup table are part of what is signed");
  const signed = splitTransaction(fromBase64((await local.signSolanaTransaction(u)).transaction_base64))!;
  assert.deepEqual(signed.message, p.message);
  // Another version, and a message cut inside its keys, are not read.
  const v1 = wire.slice();
  v1[65] = 0x81;
  assert.equal(splitTransaction(v1), null);
  assert.equal(splitTransaction(wire.slice(0, 90)), null);
});

test("sign-only Solana, v0: the kit sends the transaction it asked for, and not one that uses another entry of the same table", () => inTemp(async (dir) => {
  const same: string[] = [];
  const good = await signOnly();
  const r = await run(kitWith(join(dir, "same"), good.signer, v0(good.account), { solanaRpc: sendRpc(same) }));
  assert.deepEqual([r.status, same.length, r.signature], ["executed", 1, firstSignature(same[0]!)]);

  const other: string[] = [];
  const bad = await signOnly((tx) => v0(tx.fee_payer, LOOKED_UP[2]!));
  const e = await uncertain(kitWith(join(dir, "other"), bad.signer, v0(bad.account), { solanaRpc: sendRpc(other) }), "another table entry");
  assert.match(e.message, /a different transaction from the one requested/);
  assert.deepEqual(other, []);
}));

// ── a payload the kit cannot read ───────────────────────────────────────────────

test("sign-only Solana: a payload the kit cannot read is refused before the signer is called, and the USD is free again", () => inTemp(async (dir) => {
  const { account } = await signOnly();
  const wire = fromBase64(solanaTx(account).transaction_base64);
  const v1 = Uint8Array.from([...wire.slice(0, 65), 0x81, ...wire.slice(65)]);
  const unreadable = { empty: "", "one byte": "AA==", "cut short": toBase64(wire.slice(0, 80)), "another version": toBase64(v1) };
  for (const [i, [what, transaction_base64]] of Object.entries(unreadable).entries()) {
    const reached: string[] = [];
    const signer: SolanaSigner = {
      kind: "solana-local", testOnly: true,
      signSolanaTransaction: async () => { reached.push(what); return { transaction_base64: "AA==", signature: SOL_SIG }; },
    };
    const kit = kitWith(join(dir, String(i)), signer, solanaTx(account, 1n, { transaction_base64 }), { solanaRpc: () => ({ async request() { reached.push("rpc"); return SOL_SIG; } }) });
    await refusedReleased(kit, reached, /cannot read .*transaction/);
  }
}));

// ── what an operator can look up afterwards ─────────────────────────────────────

type Unmatched = UncertainSendError;

test("a well-formed Solana signature that does not match is on the error as a field, not in its message", () => inTemp(async (dir) => {
  const stated = (over: Partial<SolanaSigner>, account: string): SolanaSigner => ({
    kind: "solana-local", testOnly: true, signerDescription: { families: { solana: { account: async () => account } } }, ...over,
  });
  const { local, account } = await signOnly();
  const other = await local.signSolanaTransaction(solanaTx(account, 2n));
  const good = await local.signSolanaTransaction(solanaTx(account));
  const cases: Array<[string, SolanaSigner, SolanaRpcProvider | undefined]> = [
    ["a sending signer", stated({ sendSolanaTransaction: async () => ({ signature: other.signature }) }, account), undefined],
    ["another transaction", stated({ signSolanaTransaction: async () => other }, account), sendRpc([])],
    ["bytes that are no transaction", stated({ signSolanaTransaction: async () => ({ transaction_base64: "AA==", signature: other.signature }) }, account), sendRpc([])],
    ["no transaction", stated({ signSolanaTransaction: async () => ({ signature: other.signature }) as SignedSolanaTx }, account), sendRpc([])],
    ["a signature that is not the transaction's", stated({ signSolanaTransaction: async () => ({ ...good, signature: other.signature }) }, account), sendRpc([])],
  ];
  for (const [i, [what, signer, solanaRpc]] of cases.entries()) {
    const e = await uncertain(kitWith(join(dir, String(i)), signer, solanaTx(account), { solanaRpc }), what) as Unmatched;
    assert.deepEqual([e.unmatched_signature, e.sent_signature], [other.signature, undefined], what);
    assert.ok(!e.message.includes(other.signature), e.message);
  }
  // The RPC named another transaction: both are worth looking up, the one it named and the one the kit sent.
  const e = await uncertain(kitWith(join(dir, "rpc"), stated({ signSolanaTransaction: async () => good }, account), solanaTx(account), { solanaRpc: () => ({ async request() { return other.signature; } }) }), "rpc") as Unmatched;
  assert.deepEqual([e.unmatched_signature, e.sent_signature], [other.signature, good.signature]);
  assert.ok(!e.message.includes(other.signature) && !e.message.includes(good.signature), e.message);
}));

test("a return of the wrong shape, and a field a signer puts on its own error, are never attached", () => inTemp(async (dir) => {
  const { account } = await signOnly();
  const throwing = async (): Promise<never> => { throw Object.assign(new Error("lost"), { unmatched_signature: PRIVATE_URL, sent_signature: PRIVATE_URL }); };
  const cases: Array<[string, AnySigner, Parameters<typeof kitWith>[2]]> = [
    ["a URL as a signature", { kind: "solana-local", testOnly: true, sendSolanaTransaction: async () => ({ signature: PRIVATE_URL }) }, solanaTx(account)],
    ["a URL as a hash", stubSigner([], { sendTransaction: async () => ({ tx_hash: PRIVATE_URL as never }) }), evmTx(null)],
    ["the signer's own field", { kind: "solana-local", testOnly: true, sendSolanaTransaction: throwing }, solanaTx(account)],
    ["the signer's own field, EVM", stubSigner([], { sendTransaction: throwing }), evmTx(null)],
  ];
  for (const [i, [what, signer, u]] of cases.entries()) {
    const e = await uncertain(kitWith(join(dir, String(i)), signer, u), what);
    assert.equal("unmatched_signature" in e || "sent_signature" in e, false, what);
  }
}));

test("a returned Solana secret key is refused by what it is, and appears nowhere", () => inTemp(async (dir) => {
  // A throwaway pair, in the 64-byte form Solana wallets export: the seed, then the public key.
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const bytes = new Uint8Array(Buffer.concat([Buffer.from(jwk.d!, "base64url"), Buffer.from(jwk.x!, "base64url")]));
  const secret = base58Encode(bytes);
  assert.equal(bytes.length, 64);
  const { local, account } = await signOnly();
  const good = await local.signSolanaTransaction(solanaTx(account));
  const signer = (over: Partial<SolanaSigner>, stated = true): SolanaSigner => ({
    kind: "solana-local", testOnly: true, ...(stated ? { signerDescription: { families: { solana: { account: async () => account } } } } : {}), ...over,
  });
  const cases: Array<[string, SolanaSigner, SolanaRpcProvider | undefined, string]> = [
    ["a sending signer", signer({ sendSolanaTransaction: async () => ({ signature: secret }) }), undefined, "the signer"],
    ["a sending signer that states nothing", signer({ sendSolanaTransaction: async () => ({ signature: secret }) }, false), undefined, "the signer"],
    ["a signer that only signs", signer({ signSolanaTransaction: async () => ({ ...good, signature: secret }) }), sendRpc([]), "the signer"],
    ["no transaction with it", signer({ signSolanaTransaction: async () => ({ signature: secret }) as SignedSolanaTx }), sendRpc([]), "the signer"],
    ["the RPC", signer({ signSolanaTransaction: async () => good }), () => ({ async request() { return secret; } }), "the RPC"],
  ];
  // In every spelling, and the seed alone too.
  const spellings = [secret, base58Encode(bytes.slice(0, 32)), Buffer.from(bytes).toString("hex"), Buffer.from(bytes.slice(0, 32)).toString("hex"), jwk.d!, Buffer.from(bytes).toString("base64")];
  const clean = (what: string, text: string) => { for (const s of spellings) assert.equal(text.includes(s), false, `${what}: the key was repeated`); };

  const printed: string[] = [];
  const real = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  for (const k of Object.keys(real) as Array<keyof typeof real>) console[k] = (...a: unknown[]) => { printed.push(inspect(a, { depth: null })); };
  try {
    for (const [i, [what, s, solanaRpc, from]] of cases.entries()) {
      const at = join(dir, String(i));
      const kit = kitWith(at, s, solanaTx(account), { solanaRpc });
      const e = await uncertain(kit, what) as Unmatched;
      assert.ok(e.message.includes(`${from} returned a key pair, not a signature`), `${what}: ${e.message.replaceAll(secret, "[key]")}`);
      assert.equal("unmatched_signature" in e || "sent_signature" in e, false, what);
      clean(what, inspect(e, { depth: null, showHidden: true }) + String(e.stack));
      clean(what, JSON.stringify([sendErrorDetails(e), await kit.receipts.read()]));

      // The same through the MCP server.
      const mcpKit = kitWith(join(at, "mcp"), s, solanaTx(account), { solanaRpc });
      const server = createKitMcpServer(mcpKit, { policy, actions: [] });
      const client = new Client({ name: "test", version: "0.0.0" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      await client.connect(b);
      const { intent_id } = await mcpKit.prepare("test.conform", {});
      const r = await client.callTool({ name: "execute", arguments: { intent_id } });
      assert.equal(r.isError, true, what);
      clean(what, JSON.stringify(r));
      await client.close();
      await server.close();
    }
    // Every file the kit wrote: receipts, intents, locks.
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    assert.ok(files.length > cases.length);
    for (const f of files) clean(f.name, f.name + readFileSync(join(f.parentPath, f.name), "utf8"));
  } finally {
    Object.assign(console, real);
  }
  clean("console", printed.join("\n"));

  // Only a true pair is one: a real signature is not, nor is the key with another public half.
  assert.equal(isEd25519KeyPair(bytes), true);
  assert.equal(isEd25519KeyPair(base58Decode(good.signature)), false);
  assert.equal(isEd25519KeyPair(bytes.map((b, i) => (i === 63 ? b ^ 1 : b))), false);
  assert.equal(isEd25519KeyPair(bytes.slice(0, 32)), false);
}));

test("the lookup fields survive a failed receipt that cannot be written",() => inTemp(async (dir) => {
  const { local, account } = await signOnly();
  const other = await local.signSolanaTransaction(solanaTx(account, 2n));
  const signer: SolanaSigner = { kind: "solana-local", testOnly: true, signerDescription: { families: { solana: { account: async () => account } } }, sendSolanaTransaction: async () => ({ signature: other.signature }) };
  const kit = kitWith(dir, signer, solanaTx(account));
  const { intent_id } = await kit.prepare("test.conform", {});
  const append = kit.receipts.append.bind(kit.receipts);
  kit.receipts.append = async (r) => { if (r.status === "failed") throw new Error("disk full"); return append(r); };
  const e = await kit.execute({ intent_id }).then(() => assert.fail("expected a rejection"), (x: unknown) => x as Unmatched);
  assert.equal(e.unmatched_signature, other.signature);
}));
