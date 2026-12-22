// SIGNER builder. Coinbase CDP server wallet (optional peer @coinbase/cdp-sdk).
/**
 * STRUCTURAL adapter over a CDP EVM server account (`cdp.evm.createAccount()` /
 * `getOrCreateAccount()` in `@coinbase/cdp-sdk`). This file does not import the
 * SDK; it calls only the members declared in `CdpEvmAccountLike`.
 *
 * Enforcement happens in CDP: the key lives in CDP's enclave and CDP applies
 * its account/project policies before it signs. The kit's policy is a
 * pre-flight that explains refusals. Pass a compiled CDP policy (from
 * `compileCdpPolicy`) as `nativePolicy` so it is attached to this signer; the
 * adapter carries it, it does not register it with CDP.
 */
import type { OdaChain, UnsignedEvmTx } from "../spec/index.js";
import type { Signer, TypedDataInput } from "../types.js";
import { described } from "./family.js";
import { assertChainNameMatchesId, assertFromMatches, assertUnsignedEvmTx, beforeSigning } from "./shared.js";

/** The members of a CDP EvmServerAccount this adapter calls. */
export interface CdpEvmAccountLike {
  address: `0x${string}`;
  sendTransaction(args: {
    network: string;
    transaction: { to: `0x${string}`; data?: `0x${string}`; value?: bigint };
  }): Promise<{ transactionHash: `0x${string}` }>;
  signTypedData(args: {
    domain: Record<string, unknown>;
    types: Record<string, ReadonlyArray<{ name: string; type: string }>>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<`0x${string}`>;
}

export type CdpSignerOptions = {
  account: unknown;
  /** A compiled CDP policy document (see compileCdpPolicy). Carried, not registered. */
  nativePolicy?: unknown;
};

/** ODA chain -> CDP network name. Chains CDP does not name here are refused. */
// One network table, shared with the CDP policy compiler.
import { CDP_NETWORKS } from "../policy/compile/cdp.js";
import { chainLabel } from "../policy/chain-network.js";
export { CDP_NETWORKS };

function asAccount(a: unknown): CdpEvmAccountLike {
  const x = a as CdpEvmAccountLike;
  if (!x || typeof x !== "object" || typeof x.address !== "string" || typeof x.sendTransaction !== "function" ||
    typeof x.signTypedData !== "function") {
    throw new Error("cdpSigner: `account` must be a CDP EVM account (address, sendTransaction, signTypedData)");
  }
  return x;
}

export function cdpSigner(opts: CdpSignerOptions): Signer {
  const account = asAccount(opts?.account);
  const signer: Signer = {
    kind: "cdp",
    async address(_chain: OdaChain) {
      return account.address;
    },
    async sendTransaction(tx: UnsignedEvmTx) {
      const network = await beforeSigning(() => {
        assertUnsignedEvmTx(tx);
        assertFromMatches(tx, account.address);
        const name = CDP_NETWORKS[tx.chain as OdaChain];
        if (!name) throw new Error(`cdpSigner: a Coinbase server wallet cannot send on ${chainLabel(tx.chain)} through this kit. Chains that work: ${Object.keys(CDP_NETWORKS).join(", ")}`);
        // CDP gets the network by name and never sees chain_id, so the two have to agree here.
        assertChainNameMatchesId(tx);
        if (tx.chain_id === 31337) throw new Error(`cdpSigner: chain_id 31337 is a local fork, and Coinbase would send on the live network ${name}`);
        return name;
      });
      const r = await account.sendTransaction({
        network,
        transaction: { to: tx.to as `0x${string}`, data: tx.data as `0x${string}`, value: BigInt(tx.value) },
      });
      return { tx_hash: r.transactionHash };
    },
    async signTypedData(td: TypedDataInput) {
      return account.signTypedData(td);
    },
  };
  if (opts.nativePolicy !== undefined) signer.nativePolicy = { format: "cdp", document: opts.nativePolicy };
  return described(signer, {
    families: {
      evm: {
        account: async () => account.address,
        account_is_key: true,
        operations: { send_transaction: "signer", sign_typed_data: "kit" },
      },
    },
    enforces: [{ control: "the policies registered with Coinbase for this account or project (this adapter registers none)", by: "Coinbase CDP", applies: "if_configured" }],
    checks: ["the transaction's chain name is one Coinbase sends on and matches its chain_id"],
    approval: "none",
  });
}
