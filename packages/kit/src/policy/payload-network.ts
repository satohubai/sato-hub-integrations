/**
 * What an unsigned payload is for, read from the payload itself.
 * Internal: not re-exported by any entry point of the package.
 */
import { allowlistPermits } from "../spec/index.js";
import type { Refusal, SatoPolicy, UnsignedPayload } from "../spec/index.js";
import { BNB_NETWORKS, x402Chain } from "../actions/x402_prepare.js";
import { TEST_CHAIN_IDS, boundTypedDataChainId } from "../signers/shared.js";
import { OPT_IN_LIMIT, chainLabel, chainNetwork, optInMessage } from "./chain-network.js";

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
