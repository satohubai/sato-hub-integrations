// SIGNER builder. Helpers shared by the signer adapters. No runtime dependencies.
import type { UnsignedEvmTx } from "../spec/index.js";
import { publicMessage } from "../send-errors.js";
import { EVM_CHAIN_IDS } from "../actions/_util.js";
import type { EvmChain } from "../actions/_util.js";

/**
 * Chain ids of the mainnets the kit knows. A signer built for fork/testnet use
 * refuses these unless it was explicitly constructed for mainnet.
 * ethereum 1, optimism 10, bnb 56, polygon 137, base 8453, arbitrum 42161.
 */
export const MAINNET_CHAIN_IDS: ReadonlySet<number> = new Set([1, 10, 56, 137, 8453, 42161]);

export function isMainnetChainId(id: number): boolean {
  return MAINNET_CHAIN_IDS.has(id);
}

/**
 * The only chain ids a fork/testnet signer signs for: a local fork (31337),
 * ethereum sepolia, base sepolia, arbitrum sepolia, optimism sepolia. An
 * allowlist, so a mainnet the kit has never heard of is refused too.
 */
export const TEST_CHAIN_IDS: ReadonlySet<number> = new Set([31337, 11155111, 84532, 421614, 11155420]);

/**
 * The chain id a typed-data signature is really bound to, or null when it is
 * bound to none. viem puts chainId into the signed domain only when it is a
 * number or a bigint, or when an explicit EIP712Domain type lists it; any other
 * chainId is left out without an error, and the signature is then valid on
 * every chain.
 */
export function boundTypedDataChainId(td: { domain: Record<string, unknown>; types: Record<string, unknown> }): number | null {
  const raw = td.domain?.chainId;
  if (raw === undefined || raw === null) return null;
  const declared = td.types?.EIP712Domain;
  const inDomain = declared === undefined
    ? typeof raw === "number" || typeof raw === "bigint"
    : Array.isArray(declared) && declared.some((f: { name?: unknown; type?: unknown }) => f?.name === "chainId" && f.type === "uint256");
  if (!inDomain) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * Thrown by a signer ONLY when it can prove nothing was signed or sent: for
 * example a person declined before the inner signer was called. The kit then
 * releases the intent's USD from the daily total and records the receipt as
 * `refused`. Any other error thrown after the payload reached the signer
 * leaves the send's state uncertain, and the kit keeps it counted. The kit
 * honours it only from the signer call itself, not from the Safe Transaction
 * Service POST or an RPC send that follows a signature.
 */
export class SignerNotSentError extends Error {
  readonly notSent = true as const;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SignerNotSentError";
  }
}

/** True when `e` is a signer's proof that nothing was signed or sent (see SignerNotSentError). */
export function isProvenNotSent(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { notSent?: unknown }).notSent === true;
}

/**
 * Runs the checks a signer makes BEFORE its signing call. Any error in here
 * proves nothing was signed, so it leaves as a SignerNotSentError (its message
 * redacted, the original on `cause`). One that says `notSent: false` leaves as it
 * came: the kit throws it when an earlier try of the same payload may have been
 * sent. Never put the signing call itself, or anything after it, inside.
 */
export async function beforeSigning<T>(checks: () => T | Promise<T>): Promise<T> {
  try {
    return await checks();
  } catch (e) {
    if (isProvenNotSent(e) || (e as { notSent?: unknown } | null | undefined)?.notSent === false) throw e;
    throw new SignerNotSentError(publicMessage(e), { cause: e });
  }
}

/**
 * Runs what a signer does AFTER it has signed (the RPC send). Whatever that
 * throws, a signature exists, so no error leaves here as a "not sent" proof:
 * one that claims to be is rethrown as a plain Error (its message redacted, the
 * original on `cause`), and the kit keeps the send counted.
 */
export async function afterSigning<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (e) {
    if (!isProvenNotSent(e)) throw e;
    throw new Error(publicMessage(e), { cause: e });
  }
}

/**
 * What the kit asks once more before `payload` is signed and before what was
 * signed is sent: the owner's stop, and before signing the intent's expiry too.
 * The kit asks itself just before it calls the signer. A signer of this package
 * that then waits (for a person, or an RPC) asks again. The checks travel beside
 * the payload object, so the Signer interface stays as it is and a signer from
 * elsewhere sees nothing new. A wrapper that hands on a copy loses them.
 */
export type LastChecks = {
  /** Throws a "not sent" proof, or once beforeSending was asked for this payload an error that is not one. */
  beforeSigning(): Promise<void>;
  /** Throws an error that is not one: a signature exists. */
  beforeSending(): Promise<void>;
};

const lastChecksOf = new WeakMap<object, LastChecks>();

/** Marks `payload` with the checks and gives it back. */
export function withLastChecks<T extends object>(payload: T, checks: LastChecks | undefined): T {
  if (checks) lastChecksOf.set(payload, checks);
  return payload;
}

/** The checks of a payload the kit handed over; undefined for any other. */
export function lastChecks(payload: object): LastChecks | undefined {
  return typeof payload === "object" && payload !== null ? lastChecksOf.get(payload) : undefined;
}

type RpcRequest = (args: any) => Promise<any>;

/**
 * For a viem wallet client, which signs and broadcasts in one call: `request`
 * asks the last check before a broadcast, and `sending` throws that check's own
 * error in place of the one viem wraps around it.
 */
export function askBeforeBroadcast(request: RpcRequest, checks: LastChecks | undefined): { request: RpcRequest; sending<T>(send: () => Promise<T>): Promise<T> } {
  let stopped: { error: unknown } | null = null;
  return {
    async request(args) {
      if (checks && String(args?.method).startsWith("eth_send")) {
        await checks.beforeSending().catch((error: unknown) => { stopped = { error }; throw error; });
      }
      return request(args);
    },
    async sending(send) {
      try {
        return await send();
      } catch (e) {
        throw stopped ? (stopped as { error: unknown }).error : e;
      }
    },
  };
}

const HEX_RE =/^0x[0-9a-fA-F]*$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/** Checks the unsigned tx shape before any signer sees it. Throws with a plain message. */
export function assertUnsignedEvmTx(tx: UnsignedEvmTx): void {
  if (!tx || tx.kind !== "evm_tx") throw new Error("signer: expected an unsigned evm_tx");
  if (!Number.isSafeInteger(tx.chain_id) || tx.chain_id <= 0) throw new Error("signer: chain_id must be a positive integer");
  if (!ADDR_RE.test(tx.to)) throw new Error("signer: `to` is not a 20-byte hex address");
  if (!HEX_RE.test(tx.data) || tx.data.length % 2 !== 0) throw new Error("signer: `data` is not 0x-prefixed hex");
  if (!/^\d+$/.test(tx.value)) throw new Error("signer: `value` must be wei as a decimal string");
}

/**
 * Refuses a transaction whose chain name and chain_id are for different chains.
 * Every EVM signer calls it, because some go by the name (CDP) and some by the
 * id (OWS, viem). A name the kit does not know has no id to compare. 31337 is a
 * local fork, which keeps the forked chain's name.
 */
export function assertChainNameMatchesId(tx: Pick<UnsignedEvmTx, "chain" | "chain_id">): void {
  const known = Object.hasOwn(EVM_CHAIN_IDS, tx.chain) ? EVM_CHAIN_IDS[tx.chain as EvmChain] : null;
  if (known !== null && tx.chain_id !== known && tx.chain_id !== 31337) {
    throw new Error(`signer: the transaction names ${tx.chain}, whose chain id is ${known}, and has chain_id ${tx.chain_id}`);
  }
}

/** Refuses when the tx names a `from` other than the signer's own address. */
export function assertFromMatches(tx: UnsignedEvmTx, address: string): void {
  if (tx.from !== null && tx.from.toLowerCase() !== address.toLowerCase()) {
    throw new Error(`signer: tx.from ${tx.from} is not this signer's address ${address}`);
  }
}
