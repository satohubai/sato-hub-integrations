// SIGNER builder. Is this the account the intent was prepared for, and is what came back a result of that payload?
/**
 * execute asks the first before it hands a payload to a signer, and the second
 * after. A failure of the second is an ordinary Error, so execute keeps the send
 * counted: something may have been signed or sent. No message here quotes what a
 * signer or an RPC returned, which could be anything.
 */
import { compactSignatureToSignature, hashTypedData, parseCompactSignature, recoverAddress, serializeSignature } from "viem";
import type { UnsignedEvmTx, UnsignedSolanaTx, UnsignedTypedData } from "../spec/index.js";
import type { AnySigner, SignedSolanaTx, Signer } from "../types.js";
import { base58Decode, base58Encode, fromBase64, splitTransaction, verifySolanaSignature } from "../solana/codec.js";
import { accountIsKey, statedAccount } from "./family.js";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
/** 65 bytes, or the 64-byte compact form (EIP-2098). */
const TYPED_DATA_SIGNATURE_RE = /^0x(?:[0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/;
/** A Safe takes signatures of other lengths too, such as a contract owner's. */
const SAFE_SIGNATURE_RE = /^0x(?:[0-9a-fA-F]{2})+$/;

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;

/** The requested transaction in parts, or null when the kit cannot read it (then only shapes are checked). */
const parts = (u: UnsignedSolanaTx) => splitTransaction(fromBase64(u.transaction_base64));

// ── before the signer is called ─────────────────────────────────────────────────

/**
 * Refuses a transaction prepared for another account. A signer that states its
 * account is held to it. One that does not is asked for its `address`, and an
 * answer that is no address proves nothing, so it is let through as before.
 */
export async function assertEvmAccount(signer: AnySigner, u: UnsignedEvmTx, intentId: string): Promise<void> {
  if (u.from === null || u.from === undefined) return;
  let account: unknown = await statedAccount(signer, "evm", u.chain as never);
  if (account === null && typeof signer.address === "function") {
    account = await Promise.resolve().then(() => signer.address!(u.chain as never)).catch(() => null);
    if (typeof account !== "string" || !ADDRESS_RE.test(account)) return;
  }
  if (account !== null && String(account).toLowerCase() !== u.from.toLowerCase()) {
    throw new Error(`intent ${intentId} is for account ${u.from}, but the configured signer's account is ${String(account)}`);
  }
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

// ── after the signer has returned ───────────────────────────────────────────────

/** The transaction hash. A hash alone cannot show which transaction it is for, so only its shape is checked. */
export function evmHash(returned: unknown): string {
  const hash = field(returned, "tx_hash");
  if (typeof hash !== "string" || !TX_HASH_RE.test(hash)) throw new Error("the signer returned no 32-byte transaction hash");
  return hash;
}

function solanaSignature(value: unknown, from: string): string {
  let bytes = 0;
  try {
    if (typeof value === "string" && value.length <= 88) bytes = base58Decode(value).length;
  } catch {
    // not base58
  }
  if (bytes !== 64) throw new Error(`${from} returned no 64-byte base58 transaction signature`);
  return value as string;
}

/**
 * The signature of a transaction the signer sent. When the signer states its
 * account, it is also checked to be the fee payer's over the requested message.
 * One that states nothing may have changed the transaction before it signed
 * (a newer blockhash), which 0.1.1 allowed, so only the shape is checked.
 */
export function sentSignature(accountStated: boolean, u: UnsignedSolanaTx, returned: unknown): string {
  const signature = solanaSignature(field(returned, "signature"), "the signer");
  const asked = accountStated ? parts(u) : null;
  if (asked && !verifySolanaSignature(u.fee_payer, asked.message, base58Decode(signature))) {
    throw new Error("the signer returned a signature that is not the fee payer's signature of the requested transaction");
  }
  return signature;
}

/** A signed transaction the kit is about to send: the message asked for, with the fee payer's own signature on it. */
export function signedTransaction(u: UnsignedSolanaTx, returned: unknown): SignedSolanaTx {
  const signature = solanaSignature(field(returned, "signature"), "the signer");
  const transaction_base64 = field(returned, "transaction_base64");
  if (typeof transaction_base64 !== "string" || transaction_base64 === "") throw new Error("the signer returned no signed transaction");
  const asked = parts(u);
  if (asked) {
    const signed = splitTransaction(fromBase64(transaction_base64));
    if (!signed) throw new Error("the signer returned bytes that are not a signed transaction");
    if (!Buffer.from(signed.message).equals(asked.message)) throw new Error("the signer returned a different transaction from the one requested; the kit did not send it");
    const own = signed.signatures[0]!;
    if (!verifySolanaSignature(u.fee_payer, asked.message, own)) throw new Error("the returned transaction does not carry the fee payer's signature; the kit did not send it");
    if (base58Encode(own) !== signature) throw new Error("the signer returned a signature that is not the one on its transaction; the kit did not send it");
  }
  return { transaction_base64, signature };
}

/** What the RPC answered to a send: it must name the transaction the kit sent. */
export function rpcSignature(answered: unknown, signed: SignedSolanaTx): string {
  if (solanaSignature(answered, "the RPC") !== signed.signature) throw new Error("the RPC answered with the signature of another transaction");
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

/**
 * A typed-data signature. For a signer that states its account is its key, it
 * is also checked to recover to `u.signer`. A contract account's does not.
 */
export async function typedDataSignature(signer: AnySigner, u: UnsignedTypedData, returned: unknown): Promise<`0x${string}`> {
  const shape = u.submit ? SAFE_SIGNATURE_RE : TYPED_DATA_SIGNATURE_RE;
  if (typeof returned !== "string" || !shape.test(returned)) throw new Error("the signer returned no typed-data signature");
  const signature = returned as `0x${string}`;
  const hash = accountIsKey(signer) ? agreedHash(u) : null;
  if (hash !== null) {
    let by: string | null = null;
    try {
      by = await recoverAddress({ hash, signature: signature.length === 130 ? serializeSignature(compactSignatureToSignature(parseCompactSignature(signature))) : signature });
    } catch {
      // not a signature of anything
    }
    if (by?.toLowerCase() !== u.signer.toLowerCase()) throw new Error(`the signer returned a signature that is not ${u.signer}'s signature of the requested typed data`);
  }
  return signature;
}
