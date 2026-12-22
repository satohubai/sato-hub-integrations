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

/** The EVM chains the core actions touch, with their chain ids. */
export const EVM_CHAIN_IDS = {
  ethereum: 1,
  sepolia: 11155111,
  base: 8453,
  "base-sepolia": 84532,
  arbitrum: 42161,
  "arbitrum-sepolia": 421614,
  optimism: 10,
  "optimism-sepolia": 11155420,
  polygon: 137,
  bnb: 56,
} as const satisfies Partial<Record<OdaChain, number>>;

/**
 * Chains added to the kit after a release in which an empty `allow_chains`
 * already meant any chain. Such a policy never named them, so an empty list
 * does not include them: the owner adds the name to `allow_chains`. Read by the
 * pre-flight and by the signer-policy compilers.
 */
export const OPT_IN_CHAINS: ReadonlySet<string> = new Set<OdaChain>(["bnb"]);

/** How a refusal names a chain: "BNB Chain (bnb)" for bnb, whose id says little on its own, else the id. */
export function chainLabel(chain: string): string {
  return chain === "bnb" ? "BNB Chain (bnb)" : chain;
}

/** The limit a refusal names when an empty `allow_chains` meets an opt-in chain, and its message. */
export const OPT_IN_LIMIT = `any except ${[...OPT_IN_CHAINS].join(",")}`;
export function optInMessage(chain: string): string {
  return `allow_chains is empty, which does not include ${chainLabel(chain)}. To allow it, list "${chain}" in allow_chains with every other chain you use; a list that is not empty allows only the chains on it.`;
}

/** Whether the kit knows a chain by this exact name. */
export function isChainName(chain: string): chain is OdaChain {
  return Object.hasOwn(CHAIN_NETWORKS, chain);
}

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
