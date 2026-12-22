/**
 * Which chain a text or a number names, for every way of writing it that the
 * kit reads: its own names, x402 (CAIP-2) network ids and chain ids. The check
 * of a payload against the reported chain and the lookup of a max_per_trade cap
 * both ask here, so a chain that passes the one is found by the other.
 * Internal: not re-exported by any entry point of the package.
 *
 * Pure tables and text, and no import of an action, so the pre-flight loads none.
 */
import type { OdaChain } from "../spec/index.js";
import { EVM_CHAIN_IDS, isChainName } from "./chain-network.js";

/** x402 network ids → ODA chains. v1 used names; v2 uses CAIP-2. */
const NETWORKS: Record<string, OdaChain> = {
  base: "base",
  "base-sepolia": "base-sepolia",
  "eip155:8453": "base",
  "eip155:84532": "base-sepolia",
  ethereum: "ethereum",
  "eip155:1": "ethereum",
  "eip155:11155111": "sepolia",
  sepolia: "sepolia",
  polygon: "polygon",
  "eip155:137": "polygon",
  arbitrum: "arbitrum",
  "eip155:42161": "arbitrum",
  optimism: "optimism",
  "eip155:10": "optimism",
  solana: "solana",
  "solana-devnet": "solana-devnet",
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "solana",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1": "solana-devnet",
};

/** The chains the kit prepares an x402 payment on. */
export const X402_CHAINS: readonly OdaChain[] = [...new Set(Object.values(NETWORKS))];

/** The ODA chain an x402 network id names, or null when the kit does not know the id. */
export function x402Chain(network: string): OdaChain | null {
  return Object.hasOwn(NETWORKS, network) ? NETWORKS[network]! : null;
}

/** Network ids a seller may use for BNB Chain. The kit prepares no x402 payment there: the installed x402 packages list no asset for it. */
export const BNB_NETWORKS: ReadonlySet<string> = new Set(["eip155:56", "bsc", "bnb"]);

export const BNB = "bnb";
export const BNB_ID = 56n;

/** A chain id written as a number, a bigint, or a decimal or hex string; null when it is none of these. */
export function chainId(v: unknown): bigint | null {
  try {
    return BigInt(v as string);
  } catch {
    return null;
  }
}

/** The chain id a value is, also when it is written as an x402 network id (eip155:8453). */
export const writtenId = (v: unknown): bigint | null => chainId(/^eip155:(\d+)$/.exec(String(v).toLowerCase())?.[1] ?? v);

export const isBnbName = (v: unknown): boolean => BNB_NETWORKS.has(String(v).toLowerCase()) || chainId(v) === BNB_ID;

const CHAIN_BY_ID: ReadonlyMap<bigint, string> = new Map(Object.entries(EVM_CHAIN_IDS).map(([chain, id]) => [BigInt(id), chain]));

/** The kit's own name for a chain written as a name, an x402 network id or a chain id; null when the kit does not know it. */
export function knownChain(v: unknown): string | null {
  const written = String(v);
  const name = written.toLowerCase();
  if (isChainName(name)) return name;
  if (isBnbName(v)) return BNB;
  const id = writtenId(v);
  return (id === null ? undefined : CHAIN_BY_ID.get(id)) ?? x402Chain(written) ?? x402Chain(name);
}
