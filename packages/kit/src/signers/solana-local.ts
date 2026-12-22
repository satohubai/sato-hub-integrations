// SIGNER builder. Devnet-only local Solana signer (Phase 2 wave 2).
/**
 * `solanaLocalSigner` holds an Ed25519 key in this process and signs
 * serialized Solana transactions with `@solana/kit` (an OPTIONAL peer
 * dependency, loaded on first use). It exists for devnet and tests.
 *
 * - Refuses any payload whose chain is not "solana-devnet".
 * - Before sending, asks the RPC for its genesis hash and refuses anything but
 *   the devnet genesis, so a devnet-labelled payload pointed at a mainnet RPC
 *   (or a local validator) is refused. There is no allowMainnet switch: for real
 *   funds use a signer whose policy is enforced outside the agent process.
 * - signSolanaTransaction only signs, and asks no RPC: it goes by the payload's
 *   chain label. A Solana signature names a recent blockhash, not a cluster, so
 *   do not fund this key on mainnet-beta.
 * - `generate: true` makes a throwaway key held only in memory.
 * - It has no EVM methods and no `address`: use `publicKey()`.
 *
 * The kit's policy is a pre-flight that explains refusals; this signer does
 * not enforce policy beyond the devnet-only rule above.
 */
import type { UnsignedSolanaTx } from "../spec/index.js";
import type { SignedSolanaTx, SolanaRpcProvider, SolanaSigner } from "../types.js";
import { SOLANA_DEVNET_GENESIS_HASH, SOLANA_MAINNET_GENESIS_HASH, sendSignedSolanaTx } from "../solana/index.js";
import { described } from "./family.js";
import { afterSigning, beforeSigning, lastChecks } from "./shared.js";

export type SolanaLocalSignerOptions = (
  | { secretKey: Uint8Array; generate?: false }
  | { generate: true; secretKey?: undefined }
) & {
  /** Where sendSolanaTransaction sends. Without it the signer can only sign. */
  rpc?: SolanaRpcProvider;
};

type SolanaKitModule = typeof import("@solana/kit");
type KeyPairSigner = Awaited<ReturnType<SolanaKitModule["generateKeyPairSigner"]>>;

async function loadSolanaKit(): Promise<SolanaKitModule> {
  try {
    return await import("@solana/kit");
  } catch {
    // Not declared as a peer on purpose: an optional peer range still makes npm
    // refuse installs whose tree already holds another major (AgentKit's
    // @coinbase/cdp-sdk pulls @solana/kit 5.x). Only this signer needs it.
    throw new Error("solanaLocalSigner needs @solana/kit 8 or later installed alongside the kit (npm i @solana/kit@^8)");
  }
}

/** A devnet-only Solana signer. Its account is `publicKey()`. */
export type SolanaLocalSigner = SolanaSigner & {
  kind: "solana-local";
  /** The base58 public key (fee payer). */
  publicKey(): Promise<string>;
  signSolanaTransaction(tx: UnsignedSolanaTx): Promise<SignedSolanaTx>;
  sendSolanaTransaction(tx: UnsignedSolanaTx): Promise<{ signature: string }>;
};

function guardDevnet(tx: UnsignedSolanaTx): void {
  if (!tx || tx.kind !== "solana_tx") throw new Error("solanaLocalSigner: expected an unsigned solana_tx");
  if (tx.chain !== "solana-devnet") {
    throw new Error(`solanaLocalSigner: refusing chain "${tx.chain}". This signer is devnet-only; use a signer with enforced policy for mainnet.`);
  }
}

export function solanaLocalSigner(opts: SolanaLocalSignerOptions): SolanaLocalSigner {
  if (!opts) throw new Error("solanaLocalSigner: options are required");
  if (opts.generate === true && opts.secretKey !== undefined) throw new Error("solanaLocalSigner: pass either secretKey or generate:true, not both");
  if (opts.generate !== true && !(opts.secretKey instanceof Uint8Array && opts.secretKey.length === 64)) {
    throw new Error("solanaLocalSigner: secretKey must be the 64-byte Solana keypair (secret || public), or pass generate:true");
  }
  const secret = opts.generate === true ? null : new Uint8Array(opts.secretKey);
  let signerP: Promise<KeyPairSigner> | null = null;
  const keyPair = (): Promise<KeyPairSigner> =>
    (signerP ??= loadSolanaKit().then((k) => (secret ? k.createKeyPairSignerFromBytes(secret) : k.generateKeyPairSigner())));

  /** Every check, and the decode, that comes before the key is used. */
  async function readyToSign(tx: UnsignedSolanaTx) {
    guardDevnet(tx);
    const k = await loadSolanaKit();
    const me = await keyPair();
    if (tx.fee_payer !== me.address) throw new Error(`solanaLocalSigner: fee_payer ${tx.fee_payer} is not this signer's key ${me.address}`);
    const decoded = k.getTransactionDecoder().decode(k.getBase64Encoder().encode(tx.transaction_base64));
    return { k, me, decoded };
  }

  async function sign({ k, me, decoded }: Awaited<ReturnType<typeof readyToSign>>): Promise<SignedSolanaTx> {
    const signed = await k.partiallySignTransaction([me.keyPair], decoded);
    return { transaction_base64: k.getBase64EncodedWireTransaction(signed), signature: k.getSignatureFromTransaction(signed) };
  }

  const publicKey = async (): Promise<string> => (await keyPair()).address;

  const signer: SolanaLocalSigner = {
    kind: "solana-local",
    // It sends only to the devnet genesis and signs only payloads labelled devnet,
    // with no mainnet switch. The label is not proof of a cluster (see above).
    testOnly: true,
    publicKey,
    async signSolanaTransaction(tx: UnsignedSolanaTx) {
      return sign(await beforeSigning(async () => {
        const ready = await readyToSign(tx);
        await lastChecks(tx)?.beforeSigning();
        return ready;
      }));
    },
    async sendSolanaTransaction(tx: UnsignedSolanaTx) {
      const { rpc, ready } = await beforeSigning(async () => {
        guardDevnet(tx);
        if (!opts.rpc) throw new Error("solanaLocalSigner: no rpc configured; use signSolanaTransaction or pass rpc");
        const rpc = opts.rpc(tx.chain);
        const genesis = await rpc.request("getGenesisHash", []);
        if (genesis !== SOLANA_DEVNET_GENESIS_HASH) {
          const what = genesis === SOLANA_MAINNET_GENESIS_HASH ? "the mainnet-beta genesis hash" : `genesis hash ${String(genesis)}`;
          throw new Error(`solanaLocalSigner: the RPC reports ${what}, not the devnet genesis hash; refusing`);
        }
        const ready = await readyToSign(tx);
        await lastChecks(tx)?.beforeSigning(); // the last step: the RPC above can take a while
        return { rpc, ready };
      });
      const signed = await sign(ready);
      return {
        signature: await afterSigning(async () => {
          await lastChecks(tx)?.beforeSending();
          return sendSignedSolanaTx(rpc, signed);
        }),
      };
    },
  };
  return described(signer, {
    families: {
      solana: {
        account: publicKey,
        // Signing alone asks no RPC, so the devnet genesis check happens only when this signer sends.
        // The kit therefore never sends what signSolanaTransaction returns: that is the caller's to submit.
        operations: { ...(opts.rpc ? { send_transaction: "signer" as const } : {}), sign_transaction: "elsewhere" },
      },
    },
    enforces: [], // the key is in this process: whatever runs here can use it
    checks: [
      "the transaction is labelled solana-devnet and its fee payer is this key",
      ...(opts.rpc ? ["before sending, the RPC reports the devnet genesis hash"] : []),
    ],
    approval: "none",
  });
}
