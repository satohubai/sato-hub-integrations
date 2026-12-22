// The part of loadKitFromEnv that a kit able to prepare needs: the signer, the
// intent secret and .sato/. Imported only when there is something to prepare, so
// a research process never loads this file or anything it pulls in.
import { join } from "node:path";
import type { PolicyNetwork } from "../spec/index.js";
import type { CreateKitOptions, Kit, RpcProvider, Signer } from "../types.js";
import { createKit } from "../kit.js";
import { fileStop } from "../intent/stop-file.js";
import { fileIntentStore, loadOrCreateIntentSecret } from "../intent/store.js";
import { fileReceiptLog } from "../receipts/log.js";
import { KitConfigError } from "./index.js";

async function signerFromEnv(env: Record<string, string | undefined>, network: PolicyNetwork, rpc: RpcProvider): Promise<Signer | null> {
  const name = env.SATO_SIGNER;
  if (name === undefined || name === "") return null;
  if (name !== "viem-local-fork") throw new KitConfigError(`SATO_SIGNER="${name}" is not supported; the only env signer is viem-local-fork`);
  if (network !== "fork") throw new KitConfigError(`SATO_SIGNER=viem-local-fork works on the fork network only (network is ${network})`);
  const { viemLocalSigner } = await import("../signers/viem-local.js");
  const key = env.SATO_FORK_PRIVATE_KEY;
  return key
    ? viemLocalSigner({ privateKey: key as `0x${string}`, rpc, fork: true })
    : viemLocalSigner({ generate: true, rpc, fork: true });
}

export async function loadGrantKit(
  parts: Omit<CreateKitOptions, "secret" | "signer" | "intents" | "receipts"> & { rpc: RpcProvider },
  at: { env: Record<string, string | undefined>; network: PolicyNetwork; satoDir: string },
): Promise<{ kit: Kit; signer: Signer | null }> {
  const signer = await signerFromEnv(at.env, at.network, parts.rpc); // before the secret: a wrong setting creates nothing
  const secret = await loadOrCreateIntentSecret(at.satoDir);
  const kit = createKit({
    ...parts,
    secret,
    signer: signer ?? undefined,
    intents: fileIntentStore(join(at.satoDir, "intents")),
    receipts: fileReceiptLog(join(at.satoDir, "receipts.jsonl")),
    stop: fileStop(at.satoDir),
  });
  return { kit, signer };
}
