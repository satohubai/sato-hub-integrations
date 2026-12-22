// One set of checks that every signer must pass, whatever holds its key. Call
// signerConformance(subject) with a stubbed wallet; see signer-conformance.test.ts.
// Offline: keys are generated in the test, and RPCs and accounts are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { recoverTypedDataAddress } from "viem";
import { createKit } from "../src/kit.js";
import { fileIntentStore } from "../src/intent/index.js";
import { fileReceiptLog } from "../src/receipts/index.js";
import { UncertainSendError } from "../src/send-errors.js";
import { describeSigner, isProvenNotSent } from "../src/signers/index.js";
import type { StatedSigner } from "../src/signers/index.js";
import { statedAccount } from "../src/signers/family.js";
import { base58Decode, base58Encode, compileUnsignedLegacyTx, fromBase64, splitTransaction, systemTransferIx, toBase64, verifySolanaSignature } from "../src/solana/codec.js";
import type { UnsignedEvmTx, UnsignedPayload, UnsignedSolanaTx, UnsignedTypedData } from "../src/spec/index.js";
import type { AnySigner, PrepareAction, Signer, SignerFamily, SolanaRpcProvider } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, policy, rpc } from "./kit-fixtures.js";
import { inTemp, thrown } from "./spend-fixtures.js";

export const BLOCKHASH = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
export const OTHER_EVM = "0x00000000000000000000000000000000000000A1";
export const OTHER_SOL = base58Encode(new Uint8Array(32).fill(9));
/** Something a broken signer could return that must not reach an error text. */
export const PRIVATE_URL = "https://rpc.example/v2/very-private-key";

export const evmTx = (from: string | null, over: Partial<UnsignedEvmTx> = {}): UnsignedEvmTx => ({
  kind: "evm_tx", chain: "base-sepolia", chain_id: 84532, from, to: "0x000000000000000000000000000000000000dEaD", data: "0x", value: "1", ...over,
});
export const note = (signer: string, n = "1"): UnsignedTypedData => ({
  kind: "typed_data", chain: "base-sepolia", chain_id: 84532, signer, domain: { name: "x", chainId: 84532 },
  types: { Note: [{ name: "n", type: "uint256" }] }, primaryType: "Note", message: { n }, submit: null,
});
export const solanaTx = (feePayer: string, lamports = 1n, over: Partial<UnsignedSolanaTx> = {}): UnsignedSolanaTx => ({
  kind: "solana_tx", chain: "solana-devnet", fee_payer: feePayer, recent_blockhash: BLOCKHASH, last_valid_block_height: 100,
  transaction_base64: toBase64(compileUnsignedLegacyTx(feePayer, BLOCKHASH, [systemTransferIx(feePayer, OTHER_SOL, lamports)])), ...over,
});

/** The first signature of a signed transaction, as an RPC would name it. */
export const firstSignature = (wire: string): string => base58Encode(splitTransaction(fromBase64(wire))!.signatures[0]!);

export type Made = {
  signer: AnySigner;
  /** The account the generated key belongs to. */
  account: string;
  /** One entry each time the wallet or its RPC was asked to sign or send. */
  reached: string[];
};

export type SignerSubject = {
  name: string;
  family: SignerFamily;
  make(): Promise<Made>;
  /** What describeSigner must return for it. */
  states: StatedSigner;
};

/** A kit whose only action returns `unsigned` for 60 USD, under a 100 USD day cap and durable stores. */
export function kitWith(dir: string, signer: AnySigner, unsigned: UnsignedPayload, o: { solanaRpc?: SolanaRpcProvider; facts?: string; fetch?: typeof fetch } = {}) {
  const chain = (o.facts ?? (unsigned as { chain: string }).chain) as never;
  const act: PrepareAction<object> = {
    descriptor: descriptor("test.conform", ["sign", "broadcast"]),
    async build() {
      return { params: {}, unsigned, facts: { action: "test.conform", chain, network: "testnet", usd_value: 60, usd_spent_today: 0 }, summary: "Conform", fee_disclosure: null };
    },
  };
  return createKit({
    policy: { ...policy, network: "testnet", max_usd_per_day: 100 }, rpc, secret: SECRET, clock: () => T0, signer, actions: [act],
    intents: fileIntentStore(join(dir, "intents")), receipts: fileReceiptLog(join(dir, "receipts.jsonl")),
    simulate: async () => okSim, simulateSolana: async () => okSim, solanaRpc: o.solanaRpc,
    fetch: o.fetch ?? ((async () => { throw new Error("no network in tests"); }) as typeof fetch),
  });
}
type TestKit = ReturnType<typeof kitWith>;

const statuses = async (kit: TestKit) => (await kit.receipts.read()).map((r) => r.status);
/** True when the 60 USD still count: a further 60 does not fit under 100. */
export const counted = async (kit: TestKit) => (await kit.prepare("test.conform", {})).policy.refusals.some((r) => r.rule === "max_usd_per_day");

async function prepared(kit: TestKit): Promise<string> {
  const p = await kit.prepare("test.conform", {});
  assert.equal(p.policy.ok, true, JSON.stringify(p.policy.refusals));
  return p.intent_id;
}

/** Refused before the intent is reserved: no signer call, no receipt but `prepared`, and it says so again next time. */
export async function refusedUnused(kit: TestKit, reached: readonly string[], message: RegExp): Promise<void> {
  const intent_id = await prepared(kit);
  for (let i = 0; i < 2; i++) assert.match((await thrown(kit.execute({ intent_id }))).message, message);
  assert.deepEqual(reached, []);
  assert.deepEqual(await statuses(kit), ["prepared"]);
}

/** Refused after the intent is reserved and before the signer is called: nothing sent, the USD is free again. */
export async function refusedReleased(kit: TestKit, reached: readonly string[], message: RegExp): Promise<void> {
  const e = await thrown(kit.execute({ intent_id: await prepared(kit) }));
  assert.match(e.message, message);
  assert.ok(!(e instanceof UncertainSendError));
  assert.deepEqual(reached, []);
  assert.deepEqual(await statuses(kit), ["prepared", "refused"]);
  assert.equal(await counted(kit), false);
}

/** An uncertain send: held, never called refused, never run again, and nothing the signer returned is quoted. */
export async function uncertain(kit: TestKit, what: string): Promise<Error> {
  const intent_id = await prepared(kit);
  const e = await thrown(kit.execute({ intent_id }));
  assert.ok(e instanceof UncertainSendError, `${what}: ${e.name}: ${e.message}`);
  assert.ok(!isProvenNotSent(e), what);
  assert.ok(!e.message.includes("very-private-key"), `${what}: ${e.message}`);
  assert.deepEqual(await statuses(kit), ["prepared", "failed"], what);
  assert.equal(await counted(kit), true, `${what}: the USD was released`);
  assert.match((await thrown(kit.execute({ intent_id }))).message, /already used/, what);
  return e;
}

/** The same signer, description included, with one method replaced. */
export function tamper(signer: AnySigner, methods: Record<string, unknown>): AnySigner {
  return Object.create(signer, Object.fromEntries(Object.entries(methods).map(([k, value]) => [k, { value, enumerable: true }]))) as AnySigner;
}

/** What a broken `send` can return. None of these names a transaction. */
const MALFORMED = (field: string): unknown[] => [
  undefined, null, "0x", {}, { [field]: null }, { [field]: "" }, { [field]: "0x12" }, { [field]: PRIVATE_URL }, { [field]: 7 },
];

const EVM_METHODS = ["address", "sendTransaction", "signTypedData"] as const;
const SOLANA_METHODS = ["signSolanaTransaction", "sendSolanaTransaction"] as const;

export function signerConformance(subject: SignerSubject): void {
  const { name, family } = subject;
  const check = (what: string, fn: (made: Made, dir: string) => Promise<void>) =>
    test(`${name}: ${what}`, () => inTemp(async (dir) => fn(await subject.make(), dir)));
  const own = (account: string): UnsignedPayload[] => (family === "evm" ? [evmTx(account), note(account)] : [solanaTx(account)]);
  const foreign = family === "evm" ? [evmTx(OTHER_EVM), note(OTHER_EVM)] : [solanaTx(OTHER_SOL)];

  check("states its facts, and the account it states is its key's", async ({ signer, account }) => {
    assert.deepEqual(describeSigner(signer), subject.states);
    assert.equal(await statedAccount(signer, family, family === "evm" ? "base-sepolia" : "solana-devnet"), account);
  });

  check("has no method for a family it does not serve", async ({ signer }) => {
    for (const m of family === "evm" ? SOLANA_METHODS : EVM_METHODS) assert.equal((signer as Partial<Signer>)[m], undefined, m);
  });

  check("a payload for its account is executed, and the receipt names what it signed", async ({ signer, account }, dir) => {
    for (const u of own(account)) {
      const kit = kitWith(join(dir, u.kind), signer, u);
      const r = await kit.execute({ intent_id: await prepared(kit) });
      assert.equal(r.status, "executed");
      if (u.kind === "evm_tx") assert.match(r.tx_hash!, /^0x[0-9a-f]{64}$/);
      if (u.kind === "typed_data") assert.equal(await recoverTypedDataAddress({ ...u, signature: r.typed_data_signature } as never), account);
      if (u.kind === "solana_tx") {
        assert.equal(verifySolanaSignature(account, splitTransaction(fromBase64(u.transaction_base64))!.message, base58Decode(r.signature!)), true);
      }
    }
  });

  check("wrong family: refused by name before anything is reserved", async ({ signer, reached }, dir) => {
    const wrong: UnsignedPayload[] = family === "evm" ? [solanaTx(OTHER_SOL)] : [evmTx(null), note(OTHER_EVM)];
    const supports = family === "evm" ? "EVM \\(send a transaction, sign typed data\\)" : "Solana \\(send a transaction, sign a transaction without sending it\\)";
    for (const u of wrong) {
      await refusedUnused(kitWith(join(dir, u.kind), signer, u), reached, new RegExp(`${u.kind}.*signer "${signer.kind}".*supports: ${supports}`));
    }
  });

  check("wrong account: refused before the signer is called, and the USD is free again", async ({ signer, account, reached }, dir) => {
    for (const u of foreign) await refusedReleased(kitWith(join(dir, u.kind), signer, u), reached, /names signer|is for account/);
    if (family === "solana") {
      // The label is this wallet; the bytes to sign are another's.
      await refusedReleased(kitWith(join(dir, "label"), signer, solanaTx(OTHER_SOL, 1n, { fee_payer: account })), reached, /fee payer inside its transaction is/);
    }
  });

  check("wrong chain: refused by the kit at prepare, and by the signer on its own", async ({ signer, account, reached }, dir) => {
    const wrong: Array<[UnsignedPayload, string]> = family === "evm"
      ? [[evmTx(account, { chain_id: 11155111 }), "base-sepolia"], [evmTx(account), "sepolia"], [note(account), "sepolia"]]
      : [[solanaTx(account, 1n, { chain: "solana" }), "solana-devnet"]];
    for (const [i, [u, facts]] of wrong.entries()) {
      const p = await kitWith(join(dir, String(i)), signer, u, { facts }).prepare("test.conform", {});
      assert.ok(p.policy.refusals.some((r) => r.rule === "chain_allowlist"), JSON.stringify(p.policy));
    }
    const direct = family === "evm"
      ? (signer as Signer).sendTransaction(evmTx(account, { chain_id: 11155111 }))
      : signer.sendSolanaTransaction!(solanaTx(account, 1n, { chain: "solana" }));
    assert.equal(isProvenNotSent(await thrown(direct)), true);
    assert.deepEqual(reached.filter((r) => !r.startsWith("asked:")), [], "a person may be asked first; the wallet is not");
  });

  check("a malformed or missing return is an uncertain send", async ({ signer, account }, dir) => {
    const methods = family === "evm" ? { sendTransaction: "tx_hash", signTypedData: null } : { sendSolanaTransaction: "signature" };
    for (const [method, field] of Object.entries(methods)) {
      const u = family === "solana" ? solanaTx(account) : method === "sendTransaction" ? evmTx(account) : note(account);
      const returns = field === null ? [undefined, null, "", "0x", "0x12", {}, 7, PRIVATE_URL] : MALFORMED(field);
      for (const [i, value] of returns.entries()) {
        await uncertain(kitWith(join(dir, method, String(i)), tamper(signer, { [method]: async () => value }), u), `${method} returned #${i}`);
      }
    }
  });

  check("a return for a different transaction is an uncertain send", async ({ signer, account }, dir) => {
    if (family === "evm") {
      const { kind: _k, submit: _s, chain: _c, chain_id: _i, signer: _o, ...other } = note(account, "2");
      const signature = await (signer as Signer).signTypedData(other);
      await uncertain(kitWith(dir, tamper(signer, { signTypedData: async () => signature }), note(account)), "a signature over other typed data");
    } else {
      const { signature } = await signer.signSolanaTransaction!(solanaTx(account, 2n));
      await uncertain(kitWith(dir, tamper(signer, { sendSolanaTransaction: async () => ({ signature }) }), solanaTx(account)), "a signature of another transaction");
    }
  });

  check("an error after the broadcast is an uncertain send", async ({ signer, account }, dir) => {
    for (const u of own(account)) {
      const method = u.kind === "evm_tx" ? "sendTransaction" : u.kind === "typed_data" ? "signTypedData" : "sendSolanaTransaction";
      const inner = (signer as unknown as Record<string, (x: unknown) => Promise<unknown>>)[method]!;
      const lost = async (x: unknown) => { await inner(x); throw new Error(`timeout at ${PRIVATE_URL}`); };
      await uncertain(kitWith(join(dir, u.kind), tamper(signer, { [method]: lost }), u), `${method} threw after sending`);
    }
  });
}
