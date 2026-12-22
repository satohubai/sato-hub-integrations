// SIGNER builder. Local viem account; fork/testnet by default.
/**
 * `viemLocalSigner` holds a private key in this process and signs with viem.
 * It is the fork-mode default (see OWS.md for why OWS is not the default here).
 *
 * - Signs only for the test chain ids in TEST_CHAIN_IDS (a local fork on 31337
 *   and the Ethereum, Base, Arbitrum and Optimism Sepolia testnets) unless
 *   constructed with `allowMainnet: true`. That option is NOT recommended: a raw
 *   key in process memory has no enforcement boundary. For real funds use a
 *   signer whose policy is enforced outside the agent process (CDP, Privy,
 *   Turnkey, Safe).
 * - Under the same rule it refuses typed data whose signature would not be bound
 *   to one of those chain ids. A domain with no chainId (a Safe below 1.3.0) is
 *   valid on every chain, mainnets included.
 * - `generate: true` makes a throwaway key held only in memory. It is never
 *   written anywhere and is lost when the process exits.
 * - Also refuses when the RPC's own chain id differs from the tx's chain id,
 *   so a fork of mainnet must run with a non-mainnet id (e.g. `anvil --chain-id 31337`).
 *
 * The kit's policy is a pre-flight that explains refusals; this signer does not
 * enforce policy beyond the chain rules above.
 */
import { createWalletClient, custom, defineChain } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { OdaChain, UnsignedEvmTx } from "../spec/index.js";
import type { RpcProvider, Signer, TypedDataInput } from "../types.js";
import { nativeCurrency } from "../actions/_util.js";
import { described } from "./family.js";
import { TEST_CHAIN_IDS, askBeforeBroadcast, assertChainNameMatchesId, assertFromMatches, assertUnsignedEvmTx, beforeSigning, boundTypedDataChainId, isMainnetChainId, lastChecks } from "./shared.js";

export type ViemLocalSignerOptions = (
  | { privateKey: `0x${string}`; generate?: false; rpc: RpcProvider }
  | { generate: true; privateKey?: undefined; rpc: RpcProvider }
) & {
  /** Not recommended. Lets this in-process key sign for any chain id, mainnets included. */
  allowMainnet?: boolean;
  /**
   * The RPC is a local fork (anvil/hardhat) running with chain id 31337. A tx
   * built for the forked chain (e.g. base, 8453) is then signed with chain id
   * 31337, so the signature is only valid on the fork and cannot be replayed on
   * the real chain. Any other RPC chain id still has to match the tx exactly.
   */
  fork?: boolean;
};

/** The chain id a local fork must report when `fork: true`. */
export const FORK_CHAIN_ID = 31337;

export function viemLocalSigner(opts: ViemLocalSignerOptions): Signer {
  if (!opts || typeof opts.rpc !== "function") throw new Error("viemLocalSigner: `rpc` is required");
  let key: `0x${string}`;
  if (opts.generate === true) {
    if (opts.privateKey !== undefined) throw new Error("viemLocalSigner: pass either privateKey or generate:true, not both");
    key = generatePrivateKey();
  } else {
    if (typeof opts.privateKey !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(opts.privateKey)) {
      throw new Error("viemLocalSigner: privateKey must be 0x + 64 hex chars, or pass generate:true");
    }
    key = opts.privateKey;
  }
  const account = privateKeyToAccount(key);
  const allowMainnet = opts.allowMainnet === true;
  const rpc = opts.rpc;

  const allowed = [...TEST_CHAIN_IDS].join(", ");
  function guardChain(id: number): void {
    if (allowMainnet || TEST_CHAIN_IDS.has(id)) return;
    throw new Error(
      `viemLocalSigner: refusing chain id ${id} (${isMainnetChainId(id) ? "a mainnet" : "not a test chain id it knows"}). ` +
        `This signer is for fork/testnet and signs only for ${allowed}. To use a local fork of this chain, run it with its own id ` +
        "(anvil --chain-id 31337) and pass `fork: true`; for real funds use a signer with enforced policy.",
    );
  }
  function guardTypedData(td: TypedDataInput): void {
    if (allowMainnet) return;
    const id = boundTypedDataChainId(td);
    if (id === null) {
      throw new Error(
        "viemLocalSigner: refusing typed data whose signed domain has no numeric chainId: that signature is valid on every chain, " +
          `mainnets included. This signer is for fork/testnet and signs only for ${allowed}.`,
      );
    }
    guardChain(id);
  }

  const signer: Signer = {
    kind: "viem-local",
    // Without allowMainnet everything it signs, transaction or typed data, is
    // bound to a chain id in TEST_CHAIN_IDS, so it is not valid on a mainnet.
    testOnly: !allowMainnet,
    async address(_chain: OdaChain) {
      return account.address;
    },
    async sendTransaction(tx: UnsignedEvmTx) {
      const { wallet, chain, sending } = await beforeSigning(async () => {
        assertUnsignedEvmTx(tx);
        assertFromMatches(tx, account.address);
        const client = rpc(tx.chain as OdaChain);
        if (!client) throw new Error(`viemLocalSigner: no RPC for chain ${tx.chain}`);
        const rpcChainId = Number(await client.request({ method: "eth_chainId" }));
        const onFork = opts.fork === true && rpcChainId === FORK_CHAIN_ID;
        if (!onFork) guardChain(tx.chain_id);
        if (rpcChainId !== tx.chain_id && !onFork) {
          throw new Error(`viemLocalSigner: RPC chain id ${rpcChainId} does not match tx chain_id ${tx.chain_id}`);
        }
        guardChain(rpcChainId);
        assertChainNameMatchesId(tx);
        const chain = defineChain({
          id: rpcChainId,
          name: tx.chain,
          nativeCurrency: nativeCurrency(tx.chain),
          rpcUrls: { default: { http: [] } },
        });
        const checks = lastChecks(tx);
        const { request, sending } = askBeforeBroadcast((args) => client.request(args), checks);
        const wallet = createWalletClient({
          account,
          chain,
          transport: custom({ request }),
        });
        await checks?.beforeSigning(); // the last step: the RPC above can take a while
        return { wallet, chain, sending };
      });
      // viem reads the nonce, gas and fees, signs and broadcasts in this one
      // call, so an error from it does not prove that nothing was sent. The
      // stop is asked again between the signature and the broadcast.
      const hash = await sending(() => wallet.sendTransaction({
        account,
        chain,
        to: tx.to as `0x${string}`,
        data: tx.data as `0x${string}`,
        value: BigInt(tx.value),
      }));
      return { tx_hash: hash };
    },
    async signTypedData(td: TypedDataInput) {
      await beforeSigning(() => guardTypedData(td));
      return account.signTypedData(td as any);
    },
  };
  return described(signer, {
    families: {
      evm: {
        account: async () => account.address,
        account_is_key: true,
        operations: { send_transaction: "signer", sign_typed_data: "kit" },
      },
    },
    enforces: [], // the key is in this process: whatever runs here can use it
    checks: [
      ...(allowMainnet ? [] : [`signs only for the test chain ids ${allowed}`]),
      "for a transaction, the RPC's chain id matches the transaction's (or is a 31337 fork, when built with fork: true)",
    ],
    approval: "none",
  });
}
