// SIGNER builder. Human-approve mode: wraps any signer behind an approval callback.
/**
 * `humanApprove(inner, approve)` asks `approve(summary)` before every signature
 * and refuses unless it resolves exactly `true`. A rejection, a thrown error or
 * any other value is a refusal. Enforcement of what gets signed still lives in
 * the inner signer; this wrapper adds a person to the loop.
 */
import type { OdaChain, UnsignedEvmTx, UnsignedSolanaTx } from "../spec/index.js";
import type { AnySigner, Signer, SolanaSigner, TypedDataInput } from "../types.js";
import { described } from "./family.js";
import { SignerNotSentError } from "./shared.js";

export type ApprovalSummary =
  | { kind: "evm_tx"; signer: Signer["kind"]; tx: UnsignedEvmTx }
  | { kind: "typed_data"; signer: Signer["kind"]; typed_data: TypedDataInput }
  | { kind: "solana_tx"; signer: Signer["kind"]; tx: UnsignedSolanaTx };

export type ApproveFn = (summary: ApprovalSummary) => Promise<boolean>;

/**
 * Thrown before the inner signer is called, so nothing was signed or sent: a
 * SignerNotSentError, and the kit releases the intent's USD.
 */
export class ApprovalRefusedError extends SignerNotSentError {
  constructor(what: string) {
    super(`human-approve: ${what} was not approved`);
    this.name = "ApprovalRefusedError";
  }
}

async function approved(approve: ApproveFn, s: ApprovalSummary): Promise<boolean> {
  try {
    return (await approve(s)) === true;
  } catch {
    return false;
  }
}

/**
 * The wrapper has the methods its inner signer has, and states what the inner
 * one states, plus `approval: "each_action"`. That says the callback is asked
 * each time; the kit cannot see who answers it. When the inner signer states
 * nothing, only the approval is stated.
 */
export function humanApprove(inner: Signer, approve: ApproveFn): Signer;
export function humanApprove(inner: SolanaSigner, approve: ApproveFn): SolanaSigner;
export function humanApprove(inner: AnySigner, approve: ApproveFn): AnySigner;
export function humanApprove(inner: AnySigner, approve: ApproveFn): AnySigner {
  if (!inner || typeof approve !== "function") throw new Error("humanApprove: inner signer and approve() are required");
  const evm = typeof inner.address === "function" ? (inner as Signer) : null;
  const evmMethods: Omit<Signer, "kind"> | Record<string, never> = evm === null ? {} : {
    address: (chain: OdaChain) => evm.address(chain),
    async sendTransaction(tx: UnsignedEvmTx) {
      if (!(await approved(approve, { kind: "evm_tx", signer: inner.kind, tx }))) throw new ApprovalRefusedError("transaction");
      return evm.sendTransaction(tx);
    },
    async signTypedData(td: TypedDataInput) {
      if (!(await approved(approve, { kind: "typed_data", signer: inner.kind, typed_data: td }))) {
        throw new ApprovalRefusedError("typed data");
      }
      return evm.signTypedData(td);
    },
  };
  const s = { kind: "human-approve", ...evmMethods } as AnySigner;
  // The optional Solana capabilities are exposed only when the inner signer has them, each behind approval.
  const innerSign = inner.signSolanaTransaction?.bind(inner);
  const innerSend = inner.sendSolanaTransaction?.bind(inner);
  if (innerSign) {
    s.signSolanaTransaction = async (tx: UnsignedSolanaTx) => {
      if (!(await approved(approve, { kind: "solana_tx", signer: inner.kind, tx }))) throw new ApprovalRefusedError("Solana transaction");
      return innerSign(tx);
    };
  }
  if (innerSend) {
    s.sendSolanaTransaction = async (tx: UnsignedSolanaTx) => {
      if (!(await approved(approve, { kind: "solana_tx", signer: inner.kind, tx }))) throw new ApprovalRefusedError("Solana transaction");
      return innerSend(tx);
    };
  }
  if (inner.nativePolicy) s.nativePolicy = inner.nativePolicy;
  if (inner.testOnly === true) s.testOnly = true;
  return described(s, { ...inner.signerDescription, approval: "each_action" });
}
