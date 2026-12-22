/**
 * What an unsigned payload is for, read from the payload itself.
 * Internal: not re-exported by any entry point of the package.
 */
import { allowlistPermits } from "../spec/index.js";
import type { Refusal, SatoPolicy, UnsignedPayload } from "../spec/index.js";
import { BNB_NETWORKS, x402Chain } from "../actions/x402_prepare.js";
import { TEST_CHAIN_IDS, boundTypedDataChainId } from "../signers/shared.js";
import { EVM_CHAIN_IDS } from "../actions/_util.js";
import { OPT_IN_LIMIT, chainLabel, chainNetwork, isChainName, optInMessage } from "./chain-network.js";

/**
 * The network a payload is for. execute asks this just before it hands a
 * payload to a signer, so the answer never comes from a policy or from a fact
 * recorded at prepare. A value that is missing, unknown, or disagrees with
 * another in the same payload counts as mainnet.
 */
export function payloadNetwork(u: UnsignedPayload): "mainnet" | "testnet" {
  // Some signers send by chain name (CDP) and some by chain id (OWS, viem), so both must name a test chain.
  const namesTestChain = (chain: string, id: number) => chainNetwork(chain) === "testnet" && TEST_CHAIN_IDS.has(id);
  switch (u.kind) {
    case "evm_tx":
      return namesTestChain(u.chain, u.chain_id) ? "testnet" : "mainnet";
    case "typed_data": {
      // null: the signature is bound to no chain id, so it is not tied to a testnet (a Safe below 1.3.0 has none).
      const id = boundTypedDataChainId(u);
      return id !== null && TEST_CHAIN_IDS.has(id) && namesTestChain(u.chain, u.chain_id) ? "testnet" : "mainnet";
    }
    case "solana_tx":
      // A Solana transaction does not carry its cluster; `chain` is what the signer and RPC are chosen by.
      return chainNetwork(u.chain);
    case "x402_payment":
      return chainNetwork(x402Chain(u.network) ?? u.network);
    default:
      return "mainnet";
  }
}

const BNB = "bnb";
const BNB_ID = 56n;
const FORK_ID = 31337n;

/** A chain id written as a number, a bigint, or a decimal or hex string; null when it is none of these. */
function chainId(v: unknown): bigint | null {
  try {
    return BigInt(v as string);
  } catch {
    return null;
  }
}

const isBnbName = (v: unknown): boolean => BNB_NETWORKS.has(String(v).toLowerCase()) || chainId(v) === BNB_ID;

/** Every chain name and chain id a payload carries, each as it is written there. */
function chainsNamed(u: UnsignedPayload): { names: unknown[]; ids: unknown[] } {
  switch (u.kind) {
    case "evm_tx":
      return { names: [u.chain], ids: [u.chain_id] };
    case "typed_data": {
      // As written, not as bound: viem leaves a string chainId out of the signature, but it still names the chain.
      const id = u.domain?.chainId;
      return { names: [u.chain], ids: id === undefined || id === null ? [u.chain_id] : [u.chain_id, id] };
    }
    case "x402_payment":
      return { names: [u.network], ids: [] };
    default:
      return { names: [(u as { chain?: unknown }).chain], ids: [] };
  }
}

/**
 * The refusal for a payload that names BNB Chain, or null. `reported` is the
 * chain in the action's own facts, which nothing makes an action fill in
 * truthfully, so whether the payload is for BNB Chain is read from the payload.
 *
 * - `allow_chains` does not list bnb: refused.
 * - The payload also names another chain: refused. Some signers send by name and
 *   some by id, so the kit cannot tell where it would go.
 * - `reported` is another chain: refused. The token, contract, recipient and
 *   amount limits are looked up under the reported chain.
 */
export function bnbPayloadRefusal(policy: Pick<SatoPolicy, "allow_chains">, reported: string, u: UnsignedPayload): Refusal | null {
  const { names, ids } = chainsNamed(u);
  if (!names.some(isBnbName) && !ids.some((id) => chainId(id) === BNB_ID)) return null;
  const list = policy.allow_chains;
  const refuse = (limit: string, observed: string, message: string): Refusal => ({ rule: "chain_allowlist", limit, observed, message });
  if (!Array.isArray(list)) return refuse("allow_chains must be a list", BNB, `The payload is for ${chainLabel(BNB)}, and the policy's allow_chains is missing or not a list.`);
  if (list.length === 0) return refuse(OPT_IN_LIMIT, BNB, optInMessage(BNB));
  if (!allowlistPermits(list, BNB)) return refuse(list.join(","), BNB, `The payload is for ${chainLabel(BNB)}, which is not in allow_chains.`);
  const others = [...names.filter((n) => !isBnbName(n)), ...ids.filter((id) => chainId(id) !== BNB_ID && chainId(id) !== FORK_ID)].map(String);
  if (others.length > 0) {
    return refuse(BNB, others.join(","), `The payload names more than one chain: ${chainLabel(BNB)} and ${others.join(", ")}. The kit cannot tell which one it is for.`);
  }
  if (String(reported).toLowerCase() !== BNB) {
    return refuse(BNB, String(reported), `The payload is for ${chainLabel(BNB)}, and the action reports the chain ${reported}. The policy's token, contract, recipient and amount limits would be read for the wrong chain.`);
  }
  return null;
}

const CHAIN_BY_ID: ReadonlyMap<bigint, string> = new Map(Object.entries(EVM_CHAIN_IDS).map(([chain, id]) => [BigInt(id), chain]));

/** The kit's own name for a chain written as a name, an x402 network id or a chain id; null when the kit does not know it. */
function knownChain(v: unknown): string | null {
  const written = String(v);
  const name = written.toLowerCase();
  if (isChainName(name)) return name;
  if (isBnbName(v)) return BNB;
  const id = writtenId(v);
  return (id === null ? undefined : CHAIN_BY_ID.get(id)) ?? x402Chain(written) ?? x402Chain(name);
}

/** The chain id a value is, also when it is written as an x402 network id (eip155:8453). */
const writtenId = (v: unknown): bigint | null => chainId(/^eip155:(\d+)$/.exec(String(v).toLowerCase())?.[1] ?? v);

/**
 * The refusal for a payload that names a chain other than the one the action
 * reports, or that names two, or null. `bnbPayloadRefusal` for every chain the
 * kit knows, without the allow_chains part: the evaluator reads that list
 * against the reported chain, which this holds to the payload's own.
 *
 * Two spellings of one chain agree. 31337 names no chain: a local fork keeps
 * the forked chain's name. A name or id the kit does not know is not the known
 * chain an action reports, so it is refused too. When the REPORT is a chain the
 * kit does not know, there is nothing to hold the payload to.
 */
export function chainMismatchRefusal(reported: string, u: UnsignedPayload): Refusal | null {
  const { names, ids } = chainsNamed(u);
  const present = (v: unknown) => v !== undefined && v !== null && writtenId(v) !== FORK_ID;
  // Each name and id with the words for it in a message, cut because an action can write anything there.
  const cut = (v: unknown) => String(v).slice(0, 40);
  const written = [
    ...names.filter(present).map((v) => ({ v, says: cut(v) })),
    ...ids.filter(present).map((v) => ({ v, says: `chain id ${cut(v)}` })),
  ];
  const named = [...new Set(written.map((w) => knownChain(w.v)).filter((c) => c !== null))];
  const refuse = (limit: string, observed: string, message: string): Refusal => ({ rule: "chain_allowlist", limit, observed, message });
  if (named.length > 1) {
    return refuse(named[0]!, named.slice(1).join(","), `The payload names more than one chain: ${named.map(chainLabel).join(", ")}. The kit cannot tell which one it is for.`);
  }
  const facts = knownChain(reported);
  if (facts === null) return null;
  const report = `and the action reports the chain ${chainLabel(facts)}. The policy's token, contract, recipient and amount limits would be read for the wrong chain.`;
  if (named.length === 1 && named[0] !== facts) return refuse(named[0]!, facts, `The payload is for ${chainLabel(named[0]!)}, ${report}`);
  const unknown = written.find((w) => knownChain(w.v) === null);
  return unknown ? refuse(cut(unknown.v), facts, `The payload names ${unknown.says}, which is not a chain the kit knows, ${report}`) : null;
}

/** The payload kinds the kit has rules for. The type below fails tsc when the contract gains one. */
const KINDS = { evm_tx: true, solana_tx: true, typed_data: true, x402_payment: true } as const satisfies Record<UnsignedPayload["kind"], true>;

/**
 * Why a payload cannot be judged, or null. No rule of the kit reads another
 * kind, so it would reach the signer without a simulation and without a chain
 * check. An action written in JavaScript, or cast past the type, can return one.
 */
export function unknownKindReason(u: unknown): string | null {
  const kind = typeof u === "object" && u !== null ? (u as { kind?: unknown }).kind : undefined;
  if (typeof kind === "string" && Object.hasOwn(KINDS, kind)) return null;
  const what = typeof kind === "string" ? `the payload kind "${kind.slice(0, 40)}"` : "a payload with no kind";
  return `the kit has no rules for ${what}. Kinds it knows: ${Object.keys(KINDS).join(", ")}`;
}
