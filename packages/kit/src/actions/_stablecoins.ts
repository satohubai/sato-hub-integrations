// ACTIONS builder. The tokens the kit knows, as tables only: swap.preview reads
// them without loading swap.prepare, and policy/asset.ts without loading an
// action. A max_per_trade key may use a symbol here for its address (README,
// "Honest limits"), so a new row also widens what a cap covers.
import type { SolanaCluster } from "../types.js";

/**
 * Stablecoins per swap chain (address lowercased -> symbol, decimals). Used only
 * when the venue returned no USD figure. ASSUMPTION stated wherever it is used:
 * one unit of the stablecoin is valued at 1 USD. A token is found by chain and
 * address, never by symbol, because the same symbol has other decimals on
 * another chain (USDT and USDC have 18 on BNB Chain, which is not listed here).
 * base-sepolia is no swap chain: x402 payments use its USDC.
 */
export const STABLECOINS: Record<string, Record<string, { symbol: string; decimals: number }>> = {
  ethereum: {
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": { symbol: "USDC", decimals: 6 },
    "0xdac17f958d2ee523a2206206994597c13d831ec7": { symbol: "USDT", decimals: 6 },
    "0x6b175474e89094c44da98b954eedeac495271d0f": { symbol: "DAI", decimals: 18 },
  },
  base: {
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": { symbol: "USDC", decimals: 6 },
    "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2": { symbol: "USDT", decimals: 6 },
    "0x50c5725949a6f0c72e6c4a641f24049a917db0cb": { symbol: "DAI", decimals: 18 },
  },
  arbitrum: {
    "0xaf88d065e77c8cc2239327c5edb3a432268e5831": { symbol: "USDC", decimals: 6 },
    "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9": { symbol: "USDT", decimals: 6 },
    "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1": { symbol: "DAI", decimals: 18 },
  },
  optimism: {
    "0x0b2c639c533813f4aa9d7837caf62653d097ff85": { symbol: "USDC", decimals: 6 },
    "0x94b008aa00579c1307b0ef2c499ad98a8ce58e58": { symbol: "USDT", decimals: 6 },
    "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1": { symbol: "DAI", decimals: 18 },
  },
  polygon: {
    "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359": { symbol: "USDC", decimals: 6 },
    "0xc2132d05d31c914a87c6611c10748aeb04b58e8f": { symbol: "USDT", decimals: 6 },
    "0x8f3cf7ad23cd3cadbd9735aff958023239c6a063": { symbol: "DAI", decimals: 18 },
  },
  "base-sepolia": {
    "0x036cbd53842c5426634e7929541ec2318f3dcf7e": { symbol: "USDC", decimals: 6 },
  },
};

/**
 * Stablecoin mints per cluster, used only when no venue returned a USD
 * figure. ASSUMPTION stated wherever it is used: 1 unit = 1 USD.
 * Mainnet: Circle USDC and Tether USDT. Devnet: Circle's devnet USDC.
 */
export const SOLANA_STABLECOINS: Record<SolanaCluster, Record<string, { symbol: string; decimals: number }>> = {
  solana: {
    EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: "USDC", decimals: 6 },
    Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: "USDT", decimals: 6 },
  },
  "solana-devnet": {
    "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU": { symbol: "USDC", decimals: 6 },
  },
};

/** Wrapped ETH on Base. */
export const BASE_WETH = "0x4200000000000000000000000000000000000006";
