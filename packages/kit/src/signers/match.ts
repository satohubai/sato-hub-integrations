// SIGNER builder. Is this the account the intent was prepared for, and is what came back a result of that payload?
/**
 * execute asks the first before it hands a payload to a signer, and the second
 * after. A failure of the second is an ordinary Error, so execute keeps the send
 * counted: something may have been signed or sent. No message here quotes what a
 * signer or an RPC returned, which could be anything.
 *
 * `u` is always execute's own copy. The signer is given another one, so an edit
 * it makes to its payload is never read back here as what was asked for.
 */
import { compactSignatureToSignature, hashTypedData, parseCompactSignature, recoverAddress, serializeSignature } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import type { UnsignedEvmTx, UnsignedSolanaTx, UnsignedTypedData } from "../spec/index.js";
import type { AnySigner, SignedSolanaTx, Signer } from "../types.js";
import { base58Decode, base58Encode, fromBase64, isEd25519KeyPair, splitTransaction, verifySolanaSignature } from "../solana/codec.js";
import { accountIsKey, statedAccount } from "./family.js";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
/** 32 bytes: a transaction hash, or a private key. */
const BYTES_32_RE = /^0x[0-9a-fA-F]{64}$/;
/** 65 bytes, or the 64-byte compact form (EIP-2098). */
const TYPED_DATA_SIGNATURE_RE = /^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/;
/** Any whole number of bytes: a contract account's signature (ERC-1271, ERC-6492), or a Safe owner's. */
const BYTES_RE = /^0x(?:[0-9a-fA-F]{2})+$/;
/** 64 KiB, as `0x` and hex. An ERC-6492 signature carries the calldata that deploys its account, which is far shorter. */
const MAX_SIGNATURE_CHARS = 2 + 2 * 65_536;

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;

/** The requested transaction in parts, or null when the kit cannot read it. */
const parts = (u: UnsignedSolanaTx) => splitTransaction(fromBase64(u.transaction_base64));

/** Solana signatures an operator can look up after a mismatch. Each is known to be 64 bytes of base58. */
export type LookupFields = {
  /** What the signer or the RPC returned, which does not match what the kit asked for or sent. */
  unmatched_signature?: string;
  /** The signature of the transaction the kit itself sent, when the RPC then named another. */
  sent_signature?: string;
};

/** A return of the right shape that does not match. The fields carry it; the message never does. */
class UnmatchedReturnError extends Error {
  constructor(message: string, readonly fields: LookupFields) {
    super(message);
    this.name = "UnmatchedReturnError";
  }
}

/** The lookup fields of an error raised here. Empty for any other error: a signer's own can carry anything. */
export const lookupFields = (e: unknown): LookupFields => (e instanceof UnmatchedReturnError ? { ...e.fields } : {});

// ── before the signer is called ─────────────────────────────────────────────────

const ACCOUNT_WAIT_MS = 3_000;

/** An answer the send can do without: null when it fails, or has not come after ACCOUNT_WAIT_MS. */
async function ifAnswered(answer: Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ACCOUNT_WAIT_MS); });
  try {
    return await Promise.race([answer, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Refuses a transaction prepared for another account. A signer that states its
 * account is held to it. One that does not is asked for its `address`, and an
 * answer that is no address proves nothing, so it is let through as before,
 * unless `ifUnknown` gives an error: then that is thrown.
 *
 * Returns every account known for the signer, for evmHash. All of them are read
 * here, so that nothing is asked of the signer once a transaction is out. One
 * that is not compared with `from` is waited for a few seconds only.
 */
export async function assertEvmAccount(signer: AnySigner, u: UnsignedEvmTx, intentId: string, ifUnknown?: () => Error | null): Promise<string[]> {
  const chain = u.chain as never;
  const from = u.from ?? null;
  const askOwn = async (): Promise<unknown> => (typeof signer.address === "function" ? signer.address(chain) : null);
  let stated: unknown;
  let own: unknown;
  if (from === null) {
    [stated, own] = await Promise.all([ifAnswered(statedAccount(signer, "evm", chain)), ifAnswered(askOwn())]);
  } else {
    stated = await statedAccount(signer, "evm", chain);
    own = await (stated === null ? askOwn().catch(() => null) : ifAnswered(askOwn()));
  }
  const ownAddress = typeof own === "string" && ADDRESS_RE.test(own) ? own : null;
  const account = stated === null ? ownAddress : stated;
  if (from !== null && account !== null && String(account).toLowerCase() !== from.toLowerCase()) {
    throw new Error(`intent ${intentId} is for account ${from}, but the configured signer's account is ${String(account)}`);
  }
  const refusal = typeof account === "string" && ADDRESS_RE.test(account) ? null : ifUnknown?.() ?? null;
  if (refusal) throw refusal;
  return [from, stated, ownAddress].filter((a) => typeof a === "string");
}

/** Refuses typed data that names another signer, by the signer's `address` and by the account it states. */
export async function assertTypedDataSigner(signer: Signer, u: UnsignedTypedData): Promise<void> {
  const chain = u.chain as never;
  for (const account of [await signer.address(chain), await statedAccount(signer, "evm", chain)]) {
    if (account !== null && account.toLowerCase() !== u.signer.toLowerCase()) {
      throw new Error(`typed_data names signer ${u.signer}, but the configured signer is ${account}`);
    }
  }
}

/**
 * Refuses a Solana payload whose fee payer is not the account the signer
 * states, or not the one inside its own bytes. Returns whether the signer
 * states an account.
 */
export async function assertSolanaAccount(signer: AnySigner, u: UnsignedSolanaTx, intentId: string): Promise<boolean> {
  const payer = parts(u)?.signers[0];
  if (payer !== undefined && payer !== u.fee_payer) {
    throw new Error(`intent ${intentId} names fee_payer ${u.fee_payer}, but the fee payer inside its transaction is ${payer}`);
  }
  const account = await statedAccount(signer, "solana", u.chain as never);
  if (account !== null && account !== u.fee_payer) {
    throw new Error(`intent ${intentId} is for account ${u.fee_payer}, but the configured signer's account is ${account}`);
  }
  return account !== null;
}

/**
 * Refuses a payload the kit cannot read, on the route where the kit sends what
 * the signer signed: it could not tell whether that is the transaction asked for.
 */
export function assertReadableTransaction(u: UnsignedSolanaTx, intentId: string): void {
  if (parts(u) === null) {
    throw new Error(`intent ${intentId}: the kit cannot read its Solana transaction (it reads legacy and v0), so it could not check what the signer signs before sending it`);
  }
}

// ── after the signer has returned ───────────────────────────────────────────────

/**
 * Refuses 32 bytes that are the private key of one of `accounts`. What passes
 * goes on a receipt or to the Safe service, and shape cannot tell a key from a
 * hash. The address it gives can: no hash gives the signer's own.
 */
function assertNotPrivateKey(value: string, accounts: readonly string[], expected: string): void {
  if (!BYTES_32_RE.test(value)) return;
  let address: string;
  try {
    address = privateKeyToAddress(value as `0x${string}`).toLowerCase();
  } catch {
    return; // zero, or above the curve's order: nobody's key
  }
  if (accounts.some((a) => a.toLowerCase() === address)) throw new Error(`the signer returned its private key, not ${expected}`);
}

/**
 * The transaction hash. A hash alone cannot show which transaction it is for, so
 * only its shape is checked, and that it is no key of `accounts` (see assertEvmAccount).
 */
export function evmHash(returned: unknown, accounts: readonly string[]): string {
  const hash = field(returned, "tx_hash");
  if (typeof hash !== "string" || !BYTES_32_RE.test(hash)) throw new Error("the signer returned no 32-byte transaction hash");
  assertNotPrivateKey(hash, accounts, "a transaction hash");
  return hash;
}

/**
 * 64 bytes of base58. A Solana secret key has that shape too, and what passes here
 * goes on a receipt or an error's lookup fields, so a key pair is refused by what it is.
 */
function solanaSignature(value: unknown, from: string): string {
  let bytes: Uint8Array = new Uint8Array();
  try {
    if (typeof value === "string" && value.length <= 88) bytes = base58Decode(value);
  } catch {
    // not base58
  }
  if (bytes.length !== 64) throw new Error(`${from} returned no 64-byte base58 transaction signature`);
  if (isEd25519KeyPair(bytes)) throw new Error(`${from} returned a key pair, not a signature`);
  return value as string;
}

/**
 * The signature of a transaction the signer sent. When the signer states its
 * account, it is also checked to be the fee payer's over the requested message.
 * One that states nothing may have changed the transaction before it signed
 * (a newer blockhash), which 0.1.1 allowed, so only the shape is checked. So it
 * is for a payload the kit cannot read.
 */
export function sentSignature(accountStated: boolean, u: UnsignedSolanaTx, returned: unknown): string {
  const signature = solanaSignature(field(returned, "signature"), "the signer");
  const asked = accountStated ? parts(u) : null;
  if (asked && !verifySolanaSignature(u.fee_payer, asked.message, base58Decode(signature))) {
    throw new UnmatchedReturnError("the signer returned a signature that is not the fee payer's signature of the requested transaction", { unmatched_signature: signature });
  }
  return signature;
}

/**
 * A signed transaction the kit is about to send: the message asked for, with the
 * fee payer's own signature on it. assertReadableTransaction came first.
 */
export function signedTransaction(u: UnsignedSolanaTx, returned: unknown): SignedSolanaTx {
  const signature = solanaSignature(field(returned, "signature"), "the signer");
  const unmatched = (message: string) => new UnmatchedReturnError(`${message}; the kit did not send it`, { unmatched_signature: signature });
  const transaction_base64 = field(returned, "transaction_base64");
  if (typeof transaction_base64 !== "string" || transaction_base64 === "") throw unmatched("the signer returned no signed transaction");
  const asked = parts(u);
  const signed = splitTransaction(fromBase64(transaction_base64));
  if (!asked || !signed) throw unmatched("the signer returned bytes that are not a signed transaction");
  if (!Buffer.from(signed.message).equals(asked.message)) throw unmatched("the signer returned a different transaction from the one requested");
  const own = signed.signatures[0]!;
  if (!verifySolanaSignature(u.fee_payer, asked.message, own)) throw unmatched("the returned transaction does not carry the fee payer's signature");
  if (base58Encode(own) !== signature) throw unmatched("the signer returned a signature that is not the one on its transaction");
  return { transaction_base64, signature };
}

/** What the RPC answered to a send: it must name the transaction the kit sent. */
export function rpcSignature(answered: unknown, signed: SignedSolanaTx): string {
  const named = solanaSignature(answered, "the RPC");
  if (named !== signed.signature) {
    throw new UnmatchedReturnError("the RPC answered with the signature of another transaction", { unmatched_signature: named, sent_signature: signed.signature });
  }
  return signed.signature;
}

/** The hash viem and any EIP-712 wallet agree on, or null when they may not. */
function agreedHash(u: UnsignedTypedData): `0x${string}` | null {
  // viem leaves a string chainId out unless EIP712Domain is declared; a wallet may include it.
  if (typeof u.domain?.chainId === "string" && u.types?.EIP712Domain === undefined) return null;
  try {
    return hashTypedData({ domain: u.domain, types: u.types, primaryType: u.primaryType, message: u.message } as never);
  } catch {
    return null;
  }
}

/** The 65-byte form of a 64-byte (EIP-2098) signature; any other comes back as it is. */
export function compactToFull(signature: `0x${string}`): `0x${string}` {
  return signature.length === 130 ? serializeSignature(compactSignatureToSignature(parseCompactSignature(signature))) : signature;
}

/**
 * A typed-data signature. For a signer that states its account is its key, it is
 * 64 or 65 bytes (a Safe takes other lengths) and is also checked to recover to
 * `u.signer`. Any other signer's account may be a contract, whose signature has
 * no fixed length and recovers to nothing, so only whole bytes are asked for,
 * and that they are not the account's own key. `u.signer` is every account known
 * for the signer: assertTypedDataSigner refused any other.
 */
export async function typedDataSignature(signer: AnySigner, u: UnsignedTypedData, returned: unknown): Promise<`0x${string}`> {
  const isKey = accountIsKey(signer);
  const shape = isKey && !u.submit ? TYPED_DATA_SIGNATURE_RE : BYTES_RE;
  if (typeof returned !== "string" || returned.length > MAX_SIGNATURE_CHARS || !shape.test(returned)) throw new Error("the signer returned no typed-data signature");
  assertNotPrivateKey(returned, [u.signer], "a typed-data signature");
  const signature = returned as `0x${string}`;
  const hash = isKey ? agreedHash(u) : null;
  if (hash !== null) {
    let by: string | null = null;
    try {
      by = await recoverAddress({ hash, signature: compactToFull(signature) });
    } catch {
      // not a signature of anything
    }
    if (by?.toLowerCase() !== u.signer.toLowerCase()) throw new Error(`the signer returned a signature that is not ${u.signer}'s signature of the requested typed data`);
  }
  return signature;
}
