/**
 * Which network an unsigned payload is for, read from the payload itself.
 * Internal: not re-exported by any entry point of the package.
 *
 * execute asks this just before it hands a payload to a signer, so the answer
 * never comes from a policy or from a fact recorded at prepare. A value that is
 * missing, unknown, or disagrees with another in the same payload counts as
 * mainnet.
 */
import type { UnsignedPayload } from "../spec/index.js";
import { x402Chain } from "../actions/x402_prepare.js";
import { TEST_CHAIN_IDS, boundTypedDataChainId } from "../signers/shared.js";
import { chainNetwork } from "./chain-network.js";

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
