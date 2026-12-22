/**
 * Which asset a "<chain>:<token>" names. The one place that decides it for
 * max_per_trade: the pre-flight and the signer-policy compilers all ask here, so
 * a cap holds however the policy, the caller or an action spells the asset and
 * its chain.
 *
 * It knows the chains' own coins and the tokens in actions/_stablecoins.ts. Any
 * other symbol is only ever itself: nothing here guesses which contract it means.
 * On an EVM chain the wrapped coin is another token (WETH is not ETH). SOL and
 * its wrapped mint are one asset, because the kit's own swap names SOL by that mint.
 *
 * allow_tokens is not read here on purpose. There, one asset under more
 * spellings would let more trades through.
 *
 * Pure: tables and text.
 */
import { BASE_WETH, SOLANA_STABLECOINS, STABLECOINS } from "../actions/_stablecoins.js";
import { WSOL_MINT } from "../solana/wsol.js";
import { knownChain } from "./known-chain.js";

/** The symbols of each EVM chain's own coin. A chain missing here has none the kit knows, so a new chain must be added. */
const NATIVE_SYMBOLS: Record<string, readonly string[]> = {
  ethereum: ["ETH"],
  sepolia: ["ETH"],
  base: ["ETH"],
  "base-sepolia": ["ETH"],
  arbitrum: ["ETH"],
  "arbitrum-sepolia": ["ETH"],
  optimism: ["ETH"],
  "optimism-sepolia": ["ETH"],
  polygon: ["POL", "MATIC"],
  bnb: ["BNB"],
};

/** The two addresses that venues and wallets write for a chain's own coin. Neither is a token contract. */
const NATIVE_PLACEHOLDERS: readonly string[] = ["0x0000000000000000000000000000000000000000", "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"];
const NATIVE_ID = NATIVE_PLACEHOLDERS[1]!;

/** On Polygon the chain's own coin also answers as a token at this address: moving it there moves POL. */
const POLYGON_NATIVE_CONTRACT = "0x0000000000000000000000000000000000001010";

/**
 * One text for every casing. Lower case alone keeps a few letters apart that
 * upper case joins (a dotless i), and both comparisons were used before.
 */
const fold = (s: string): string => s.toLowerCase().toUpperCase().toLowerCase();

/** The symbols of the chain's own coin, none for a chain that is not one of the kit's EVM chains. */
export function nativeSymbols(chain: string): readonly string[] {
  return Object.hasOwn(NATIVE_SYMBOLS, chain) ? NATIVE_SYMBOLS[chain]! : [];
}

/** Whether `token` stands for the chain's own coin: its symbol there, or one of the two placeholder addresses. EVM chains only. */
export function isNativeSpelling(chain: string, token: string): boolean {
  const symbols = nativeSymbols(fold(chain));
  const t = fold(token);
  return symbols.length > 0 && (NATIVE_PLACEHOLDERS.includes(t) || symbols.some((s) => fold(s) === t));
}

/** Other names of an asset -> the name it is known by, both folded. */
const SAME: ReadonlyMap<string, string> = new Map([
  ...[...Object.entries(STABLECOINS), ...Object.entries(SOLANA_STABLECOINS)].flatMap(([chain, tokens]) =>
    Object.entries(tokens).map(([address, t]) => [`${chain}:${t.symbol}`, `${chain}:${address}`])),
  ["base:WETH", `base:${BASE_WETH}`],
  ["solana:SOL", `solana:${WSOL_MINT}`],
  ["solana-devnet:SOL", `solana-devnet:${WSOL_MINT}`],
  [`polygon:${POLYGON_NATIVE_CONTRACT}`, `polygon:${NATIVE_ID}`],
].map(([a, b]) => [fold(a!), fold(b!)] as const));

/**
 * The asset a chain and a token name, as one text: equal for two pairs exactly
 * when they name one asset. The chain can be written in any way that
 * known-chain.ts reads (base, eip155:8453, 8453); any other stays as it is
 * written. It is asked before it is folded, because Solana's network ids have
 * capitals, and once more after.
 */
export function assetOn(chain: unknown, token: unknown): string {
  const folded = fold(String(chain));
  const c = knownChain(chain) ?? knownChain(folded) ?? folded;
  const t = fold(String(token));
  const s = `${c}:${t}`;
  return isNativeSpelling(c, t) ? `${c}:${NATIVE_ID}` : SAME.get(s) ?? s;
}

/** The asset a policy key "<chain>:<token>" names. */
export function assetOf(entry: string): string {
  const i = entry.indexOf(":");
  return i < 0 ? fold(entry) : assetOn(entry.slice(0, i), entry.slice(i + 1));
}

/** Whether an asset from assetOf is an EVM chain's own coin. */
export function isNativeAsset(asset: string): boolean {
  return asset.endsWith(`:${NATIVE_ID}`) && isNativeSpelling(asset.slice(0, asset.indexOf(":")), NATIVE_ID);
}
