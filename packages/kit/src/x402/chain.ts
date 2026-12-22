// What the chain says about one x402 authorization. Read-only.
//
// Used: the token's authorizationState is true, or the transaction the seller
// named holds this authorization's own AuthorizationUsed and Transfer logs.
// Unused for good: a FINALIZED block later than the authorization's end, with
// authorizationState false at that block. Block time, never this machine's
// clock: a transaction is judged by the time of its own block. Anything else,
// an RPC that fails or answers in another shape included, says nothing.
import { parseEventLogs } from "viem";
import type { Hex, PublicClient } from "viem";
import type { OdaChain, PolicyNetwork } from "../spec/index.js";
import { EIP3009_ABI } from "./pay.js";
import type { TokenReads } from "./pay.js";
import type { ClaimEvent, PaidEvent, UnusedEvent } from "./record.js";

const READ_MS = 10_000;

export type ChainSetup = { rpc?: (chain: OdaChain) => PublicClient; policy_network: PolicyNetwork };
export type ChainAnswer = { paid: PaidEvent | null; unused: UnusedEvent | null; note: string };

async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("too slow")), READ_MS); });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A client that answers for this chain, or why there is none. Never throws. */
async function clientFor(setup: ChainSetup, chain: string, chain_id: number): Promise<PublicClient | string> {
  // The seller is on the real chain under every policy; a fork's own answer says nothing about it.
  if (setup.policy_network === "fork") return "not read: the policy network is fork, and a fork does not show what the seller did";
  if (!setup.rpc) return "not read: this kit has no RPC";
  try {
    const client = setup.rpc(chain as OdaChain);
    if ((await client.getChainId()) !== chain_id) return "not read: the RPC answers for another chain";
    return client;
  } catch {
    return "not read: the RPC did not answer";
  }
}

/** The token reads newClaim needs, or null when this chain cannot be read. */
export async function tokenReads(setup: ChainSetup, chain: string, chain_id: number, asset: string): Promise<TokenReads | null> {
  const client = await inTime(clientFor(setup, chain, chain_id)).catch(() => "too slow");
  if (typeof client === "string") return null;
  const address = asset as Hex;
  return {
    domainSeparator: () => inTime(client.readContract({ address, abi: EIP3009_ABI, functionName: "DOMAIN_SEPARATOR" })),
    used: (payer, nonce) => inTime(client.readContract({ address, abi: EIP3009_ABI, functionName: "authorizationState", args: [payer, nonce] })),
  };
}

/** Whether `hash` is a successful transaction that used this authorization for this very transfer. */
async function settledBy(client: PublicClient, c: ClaimEvent, hash: string): Promise<PaidEvent | null> {
  try {
    const receipt = await client.getTransactionReceipt({ hash: hash as Hex });
    if (receipt.status !== "success") return null;
    const logs = parseEventLogs({ abi: EIP3009_ABI, logs: receipt.logs.filter((l) => l.address.toLowerCase() === c.asset.toLowerCase()) });
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const used = logs.some((l) => l.eventName === "AuthorizationUsed" && same(l.args.authorizer, c.payer) && same(l.args.nonce, c.nonce));
    const moved = logs.some((l) => l.eventName === "Transfer" && same(l.args.from, c.payer) && same(l.args.to, c.to) && l.args.value === BigInt(c.value));
    return used && moved ? { type: "paid", tx_hash: hash, block: String(receipt.blockNumber) } : null;
  } catch {
    return null; // not found, or not read
  }
}

/** Reads the chain for this authorization. `hashes`: transactions the seller named, tried as claims. Never throws. */
export async function readAuthorization(setup: ChainSetup, c: ClaimEvent, hashes: readonly string[]): Promise<ChainAnswer> {
  const nothing = (note: string): ChainAnswer => ({ paid: null, unused: null, note });
  const read = async (): Promise<ChainAnswer> => {
    const client = await clientFor(setup, c.chain, c.chain_id);
    if (typeof client === "string") return nothing(client);
    for (const hash of hashes.slice(-3)) {
      const paid = await settledBy(client, c, hash);
      if (paid) return { paid, unused: null, note: "" };
    }
    const state = (blockNumber?: bigint): Promise<unknown> =>
      client.readContract({
        address: c.asset as Hex, abi: EIP3009_ABI, functionName: "authorizationState", args: [c.payer as Hex, c.nonce as Hex],
        ...(blockNumber === undefined ? {} : { blockNumber }),
      });
    const used = await state();
    if (used === true) return { paid: { type: "paid", tx_hash: null, block: null }, unused: null, note: "" };
    if (used !== false) return nothing("not read: the RPC's answer was not one the kit can use");
    const waiting = "read: not used yet, and no finalized block is later than its end, so it can still settle or have settled in a block this RPC does not show";
    try {
      const block = await client.getBlock({ blockTag: "finalized" });
      if (typeof block.number !== "bigint" || typeof block.timestamp !== "bigint" || !(BigInt(c.valid_before) < block.timestamp)) return nothing(waiting);
      if ((await state(block.number)) !== false) return nothing(waiting);
      return {
        paid: null,
        unused: { type: "unused", nonce: c.nonce, chain_id: c.chain_id, block: String(block.number), block_timestamp: String(block.timestamp) },
        note: "",
      };
    } catch {
      return nothing("read: not used yet, but the RPC gave no finalized block, so the kit cannot say that it ran out");
    }
  };
  try {
    return await inTime(read());
  } catch {
    return nothing("not read: the RPC did not answer");
  }
}
