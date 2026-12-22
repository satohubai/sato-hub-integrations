/**
 * Which network a chain is on, and the network fact a prepare action records.
 * Internal: not re-exported by any entry point of the package.
 *
 * The pre-flight refuses a mainnet intent unless the policy's network is
 * mainnet. It can only do that when the fact names the network of the chain
 * the payload targets, so a fact is never copied from the policy.
 */
import type { OdaChain, PolicyNetwork } from "../spec/index.js";

/** Every ODA chain, classified. A chain added to ODA_CHAINS and not here fails tsc. */
const CHAIN_NETWORKS = {
  ethereum: "mainnet",
  sepolia: "testnet",
  base: "mainnet",
  "base-sepolia": "testnet",
  arbitrum: "mainnet",
  "arbitrum-sepolia": "testnet",
  optimism: "mainnet",
  "optimism-sepolia": "testnet",
  polygon: "mainnet",
  solana: "mainnet",
  "solana-devnet": "testnet",
  bnb: "mainnet",
} as const satisfies Record<OdaChain, "mainnet" | "testnet">;

/** The network a chain is on. A chain that is not in the table counts as mainnet. */
export function chainNetwork(chain: string): "mainnet" | "testnet" {
  return Object.hasOwn(CHAIN_NETWORKS, chain) ? CHAIN_NETWORKS[chain as OdaChain] : "mainnet";
}

/**
 * The network fact for an EVM intent that touches `chains`. Solana and x402
 * intents have no fork mode and record `chainNetwork(chain)` instead.
 *
 * - policy `fork`: `fork`. Fork mode uses mainnet chain names against a local
 *   node, so the chain name does not say where the payload goes.
 * - otherwise: `mainnet` when any of the chains is a mainnet, else `testnet`.
 */
export function networkFact(policyNetwork: PolicyNetwork, ...chains: [string, ...string[]]): PolicyNetwork {
  if (policyNetwork === "fork") return "fork";
  return chains.some((c) => chainNetwork(c) === "mainnet") ? "mainnet" : "testnet";
}
