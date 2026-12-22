// SIGNER builder. Open Wallet Standard signer.
/**
 * STRUCTURAL adapter over an OWS wallet. This file does NOT import
 * `@open-wallet-standard/core`: that package embeds a Rust core as a native
 * addon with prebuilt binaries for darwin/linux only, and the kit keeps zero
 * runtime dependencies. You pass in a viem-compatible account backed by OWS,
 * e.g. `owsToViemAccount("agent-wallet")` from `@open-wallet-standard/adapters/viem`.
 * See OWS.md for the research behind this.
 *
 * OWS has a policy engine of its own: it checks API-key operations before the
 * key is decrypted. That engine is part of the same native core and the vault is
 * on this machine, so all of it runs in the process that signs. It is a check
 * here, not a control outside the agent's process, and the signer states it as
 * one. Attach a compiled OWS policy document with `nativePolicy` so it travels
 * with the signer.
 */
import { createWalletClient, custom, defineChain } from "viem";
import type { OdaChain, UnsignedEvmTx } from "../spec/index.js";
import type { RpcProvider, Signer, TypedDataInput } from "../types.js";
import { nativeCurrency } from "../actions/_util.js";
import { described } from "./family.js";
import { askBeforeBroadcast, assertChainNameMatchesId, assertFromMatches, assertUnsignedEvmTx, beforeSigning, lastChecks } from "./shared.js";

/** The subset of a viem LocalAccount an OWS-backed account provides. */
export type OwsViemAccount = {
  address: `0x${string}`;
  type: "local";
  signTransaction: (...args: any[]) => Promise<`0x${string}`>;
  signTypedData: (td: any) => Promise<`0x${string}`>;
  signMessage: (...args: any[]) => Promise<`0x${string}`>;
};

export type OwsSignerOptions = {
  /** An OWS-backed viem account (see the doc comment). */
  wallet: unknown;
  /** Needed for sendTransaction; signTypedData works without it. */
  rpc?: RpcProvider;
  /** A compiled OWS policy document to carry with the signer. */
  nativePolicy?: unknown;
};

function asAccount(w: unknown): OwsViemAccount {
  const a = w as OwsViemAccount;
  if (!a || typeof a !== "object" || typeof a.address !== "string" || typeof a.signTransaction !== "function" ||
    typeof a.signTypedData !== "function") {
    throw new Error("owsSigner: `wallet` must be an OWS-backed viem account (address, signTransaction, signTypedData)");
  }
  return a;
}

export function owsSigner(opts: OwsSignerOptions): Signer {
  const account = asAccount(opts?.wallet);
  const signer: Signer = {
    kind: "ows",
    async address(_chain: OdaChain) {
      return account.address;
    },
    async sendTransaction(tx: UnsignedEvmTx) {
      const { wallet, chain, sending } = await beforeSigning(() => {
        assertUnsignedEvmTx(tx);
        assertFromMatches(tx, account.address);
        // The transaction is signed for chain_id, and viem does not ask the RPC for its id with a local account.
        assertChainNameMatchesId(tx);
        if (!opts.rpc) throw new Error("owsSigner: `rpc` is required to send a transaction");
        const client = opts.rpc(tx.chain as OdaChain);
        const chain = defineChain({
          id: tx.chain_id,
          name: tx.chain,
          nativeCurrency: nativeCurrency(tx.chain),
          rpcUrls: { default: { http: [] } },
        });
        const { request, sending } = askBeforeBroadcast((args) => client.request(args), lastChecks(tx));
        const wallet = createWalletClient({
          account: account as any,
          chain,
          transport: custom({ request }),
        });
        return { wallet, chain, sending };
      });
      const hash = await sending(() => wallet.sendTransaction({
        account: account as any,
        chain,
        to: tx.to as `0x${string}`,
        data: tx.data as `0x${string}`,
        value: BigInt(tx.value),
      }));
      return { tx_hash: hash };
    },
    async signTypedData(td: TypedDataInput) {
      return account.signTypedData(td);
    },
  };
  if (opts.nativePolicy !== undefined) signer.nativePolicy = { format: "ows", document: opts.nativePolicy };
  return described(signer, {
    families: {
      evm: {
        account: async () => account.address,
        account_is_key: true,
        operations: { ...(opts.rpc ? { send_transaction: "signer" as const } : {}), sign_typed_data: "kit" },
      },
    },
    enforces: [],
    checks: [
      "the transaction's chain name matches its chain_id",
      "the policy attached to the OWS API key in use, if there is one: OWS's own code checks it in this process, before it decrypts the key",
    ],
    approval: "none",
  });
}
