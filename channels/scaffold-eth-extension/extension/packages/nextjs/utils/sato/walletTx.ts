// Browser half of the Sato Kit glue: types and the one function that turns
// a reviewed intent into a wallet request. Imports only TYPES from the kit, so
// nothing from the kit's server code reaches the browser bundle.
import type { PreparedIntent, Refusal, SatoPolicy } from "@satohub/kit";

/** The `network` of the policy an intent was prepared under. The server reads it from policy.json. */
export type GuardedSwapNetwork = SatoPolicy["network"];

/** Chain id of the local node under `fork` (viem's `foundry` and `hardhat`; `anvil --chain-id 31337`). */
export const FORK_CHAIN_ID = 31337;

/** The local node, Sepolia, Base Sepolia, Arbitrum Sepolia, OP Sepolia. Any other chain counts as a mainnet. */
const TESTNET_CHAIN_IDS: readonly number[] = [FORK_CHAIN_ID, 11155111, 84532, 421614, 11155420];

export type GuardedSwapInput = {
  chain: string;
  sell_token: string;
  buy_token: string;
  sell_amount: string;
  taker: string;
  slippage_bps?: number;
  venue?: "sato" | "lifi" | "direct" | "0x";
};

export type GuardedSwapResult =
  | { ok: true; intent: PreparedIntent; network: GuardedSwapNetwork }
  | { ok: false; error: string; refusals?: Refusal[] };

export type WalletTx = { to: `0x${string}`; data: `0x${string}`; value: bigint; chainId: number };

/** The chain id the wallet is asked for, from the policy's network and the intent's own chain id. */
function walletChainId(
  network: GuardedSwapNetwork | null | undefined,
  chainId: number,
): { id: number } | { blocked: string } {
  // wagmi compares the wallet's chain with this id only when it is set and not 0.
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return { blocked: "the intent has no usable chain id" };
  if (network === "mainnet") return { id: chainId };
  // The intent carries the real chain's id; the local node answers to its own.
  if (network === "fork") return { id: FORK_CHAIN_ID };
  if (network === "testnet") {
    return TESTNET_CHAIN_IDS.includes(chainId)
      ? { id: chainId }
      : { blocked: `the policy's network is testnet and chain id ${chainId} is not a testnet` };
  }
  return { blocked: "the policy's network is missing or unknown" };
}

/**
 * The only way this extension turns an intent into a wallet request. Returns
 * { blocked: reason } — and the page shows the reason — unless the pre-flight
 * passed, the simulation succeeded, the intent has not expired and the policy's
 * network allows a chain id for it.
 */
export function walletTxFor(
  intent: PreparedIntent,
  network: GuardedSwapNetwork | null | undefined,
  now: number = Date.now(),
): { tx: WalletTx } | { blocked: string } {
  if (!intent.policy.ok) return { blocked: "the policy pre-flight refused this intent" };
  if (!intent.simulation || !intent.simulation.ok) return { blocked: "the simulation did not succeed" };
  if (Date.parse(intent.expires_at) <= now) return { blocked: "the intent expired; prepare it again" };
  const u = intent.unsigned;
  if (u.kind !== "evm_tx") return { blocked: "this intent is not an EVM transaction" };
  const chain = walletChainId(network, u.chain_id);
  if ("blocked" in chain) return chain;
  return {
    tx: { to: u.to as `0x${string}`, data: u.data as `0x${string}`, value: BigInt(u.value), chainId: chain.id },
  };
}
