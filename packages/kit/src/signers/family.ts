// SIGNER builder. What a signer states about itself, and the questions the kit asks of it.
/**
 * A signer's description is self-declared. It is read here in one place, so
 * that a missing fact always comes out as "not stated" and never as an enforced
 * control, and so that every refusal names the signer and what it supports.
 */
import type { ActionContext, AnySigner, Signer, SignerControl, SignerDescription, SignerFamily, SignerFamilyFacts, SignerOperation, SignerSubmitter } from "../types.js";
import type { OdaChain } from "../spec/index.js";

export const NOT_STATED = "not stated";
type NotStated = typeof NOT_STATED;

/** A signer's facts with every gap filled by "not stated". */
export type StatedSigner = {
  kind: string;
  /** What it can be asked to do, per family. From the methods it has, narrowed by what it states. */
  families: Partial<Record<SignerFamily, {
    operations: Partial<Record<SignerOperation, SignerSubmitter | NotStated>>;
    account: "stated" | NotStated;
  }>>;
  enforces: readonly SignerControl[] | NotStated;
  checks: readonly string[] | NotStated;
  approval: "each_action" | "none" | NotStated;
};

/** The method behind each operation. An operation not listed for a family does not exist there. */
const METHODS = {
  evm: { send_transaction: "sendTransaction", sign_typed_data: "signTypedData" },
  solana: { send_transaction: "sendSolanaTransaction", sign_transaction: "signSolanaTransaction" },
} as const satisfies Record<SignerFamily, Partial<Record<SignerOperation, keyof Signer>>>;

const FAMILIES = Object.keys(METHODS) as SignerFamily[];
const FAMILY_NAMES: Record<SignerFamily, string> = { evm: "EVM", solana: "Solana" };
const OPERATION_NAMES: Record<SignerOperation, string> = {
  send_transaction: "send a transaction",
  sign_transaction: "sign a transaction without sending it",
  sign_typed_data: "sign typed data",
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** The description when there is one that can be read. A field of another shape counts as absent. */
function descriptionOf(signer: AnySigner): SignerDescription {
  const d: unknown = signer.signerDescription;
  return isObject(d) ? (d as SignerDescription) : {};
}

/** undefined = it states nothing about its families; null = it states them, and this is not one. */
function familyFacts(signer: AnySigner, family: SignerFamily): SignerFamilyFacts | null | undefined {
  const families: unknown = descriptionOf(signer).families;
  if (!isObject(families)) return undefined;
  const facts = families[family];
  return isObject(facts) ? (facts as SignerFamilyFacts) : null;
}

/**
 * Attaches a description to a signer this package builds. Not enumerable, so a
 * spread copy (`{ ...cdpSigner(o), sendTransaction: mine }`) does not carry
 * it: the copy is another signer, and it has stated nothing yet.
 */
export function described<S extends AnySigner>(signer: S, description: SignerDescription): S {
  return Object.defineProperty(signer, "signerDescription", { value: description, enumerable: false, configurable: true, writable: true });
}

/**
 * Whether the signer can be asked for `operation`: it has the method, and its
 * description, when it lists families or operations, lists this one. Returns
 * who submits the result, or null when it cannot.
 */
export function submitterOf(signer: AnySigner, family: SignerFamily, operation: SignerOperation): SignerSubmitter | NotStated | null {
  const method = (METHODS[family] as Partial<Record<SignerOperation, keyof Signer>>)[operation];
  if (!method || typeof (signer as Partial<Signer>)[method] !== "function") return null;
  const facts = familyFacts(signer, family);
  if (facts === null) return null;
  const operations: unknown = facts?.operations;
  if (!isObject(operations)) return NOT_STATED;
  const by = Object.hasOwn(operations, operation) ? operations[operation] : undefined;
  if (by === undefined || by === null) return null;
  return by === "signer" || by === "kit" || by === "elsewhere" ? by : NOT_STATED;
}

/** What a signer states about itself, with "not stated" wherever it says nothing. */
export function describeSigner(signer: AnySigner): StatedSigner {
  const d = descriptionOf(signer);
  const families: StatedSigner["families"] = {};
  for (const family of FAMILIES) {
    const operations: Partial<Record<SignerOperation, SignerSubmitter | NotStated>> = {};
    for (const operation of Object.keys(METHODS[family]) as SignerOperation[]) {
      const by = submitterOf(signer, family, operation);
      if (by !== null) operations[operation] = by;
    }
    const stated = familyFacts(signer, family);
    if (stated || Object.keys(operations).length > 0) {
      families[family] = { operations, account: typeof stated?.account === "function" ? "stated" : NOT_STATED };
    }
  }
  return {
    kind: String(signer.kind),
    families,
    enforces: Array.isArray(d.enforces) ? d.enforces : NOT_STATED,
    checks: Array.isArray(d.checks) ? d.checks : NOT_STATED,
    approval: d.approval === "each_action" || d.approval === "none" ? d.approval : NOT_STATED,
  };
}

/** One line for a refusal: "EVM (send a transaction, sign typed data)". */
export function supportsText(signer: AnySigner): string {
  const parts = Object.entries(describeSigner(signer).families).flatMap(([family, f]) => {
    const operations = Object.keys(f.operations) as SignerOperation[];
    return operations.length === 0 ? [] : [`${FAMILY_NAMES[family as SignerFamily]} (${operations.map((o) => OPERATION_NAMES[o]).join(", ")})`];
  });
  return parts.length === 0 ? "nothing the kit can use" : parts.join("; ");
}

/** The signer as an EVM signer, or null when it has no EVM account. EVM-only code asks this before it uses one. */
export function evmSigner(signer: AnySigner | null | undefined): Signer | null {
  if (!signer || typeof signer.address !== "function" || familyFacts(signer, "evm") === null) return null;
  return signer as Signer;
}

/**
 * The end of a "no sender" message for an action that needs an EVM account: empty
 * when no signer is configured, else the signer's name and what it supports.
 */
export function noEvmAccount(ctx: Pick<ActionContext, "configuredSigner">): string {
  const s = ctx.configuredSigner;
  return s && !evmSigner(s) ? `. The configured signer "${s.kind}" has no EVM account; it supports: ${supportsText(s)}` : "";
}

/** The account a signer STATES for a family, or null when it states none. */
export async function statedAccount(signer: AnySigner, family: SignerFamily, chain: OdaChain): Promise<string | null> {
  const facts = familyFacts(signer, family);
  return typeof facts?.account === "function" ? facts.account(chain) : null;
}

/** True when the signer states that its EVM account is the address of its key. */
export function accountIsKey(signer: AnySigner): boolean {
  return familyFacts(signer, "evm")?.account_is_key === true;
}
