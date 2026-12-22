// Solana JSON-RPC seam (Phase 2 wave 2). Thin wrappers over the official
// JSON-RPC methods simulateTransaction / sendTransaction / getGenesisHash.
// No dependency: the RPC is plain JSON over fetch, and tests inject a fake.
import type { SimulationResult, UnsignedSolanaTx } from "../spec/index.js";
import type { ActionContext, KitFetch, SignedSolanaTx, SolanaRpc } from "../types.js";
import { withoutAddresses } from "../send-errors.js";

/** Genesis hash of Solana mainnet-beta. */
export const SOLANA_MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** Genesis hash of Solana devnet. The devnet-only signer sends through no RPC that reports another one. */
export const SOLANA_DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export class SolanaRpcError extends Error {
  constructor(method: string, public readonly code: number | null, message: string) {
    super(`solana rpc ${method}: ${message}`);
    this.name = "SolanaRpcError";
  }
}

/** A fetch-backed SolanaRpc for one endpoint URL. Each call times out after `timeoutMs` (default 15 s). */
export function solanaJsonRpc(url: string, opts: { fetch?: KitFetch; timeoutMs?: number; userAgent?: string } = {}): SolanaRpc {
  const f = opts.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  let id = 0;
  return {
    async request(method, params) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.userAgent) headers["user-agent"] = opts.userAgent;
      const request = { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) };
      let res: Response;
      try {
        res = await f(url, request);
      } catch (e) {
        // fetch quotes an address it cannot read, and that address can hold a key.
        const said = e instanceof Error ? e.message : String(e);
        const clean = withoutAddresses(said, [url]);
        throw clean === said ? e : new SolanaRpcError(method, null, clean);
      }
      if (!res.ok) throw new SolanaRpcError(method, null, `HTTP ${res.status}`);
      type Answer = { result?: unknown; error?: { code?: number; message?: string } };
      const body = (await res.json().catch((e: unknown) => {
        // The parser quotes the start of the answer, which can be the endpoint's own words.
        throw e instanceof SyntaxError ? new SolanaRpcError(method, null, "the answer is not JSON") : e;
      })) as Answer;
      // The endpoint's own words can repeat the address it was called at.
      if (body.error) throw new SolanaRpcError(method, body.error.code ?? null, withoutAddresses(String(body.error.message ?? "error"), [url]));
      return body.result;
    },
  };
}

type SimulateValue = { err: unknown; logs?: string[] | null; unitsConsumed?: number | null };

/**
 * Simulates an unsigned Solana transaction with simulateTransaction
 * (sigVerify false, the blockhash in the transaction kept as is). ok only when
 * the RPC reports `err: null`. `gas_estimate` carries unitsConsumed (compute
 * units), `block` the slot simulated against.
 */
export async function simulateSolanaTx(tx: UnsignedSolanaTx, ctx: Pick<ActionContext, "solanaRpc" | "clock">): Promise<SimulationResult> {
  if (!ctx.solanaRpc) throw new Error("no Solana RPC configured (pass solanaRpc to createKit)");
  const rpc = ctx.solanaRpc(tx.chain);
  const out = (await rpc.request("simulateTransaction", [
    tx.transaction_base64,
    { encoding: "base64", sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed" },
  ])) as { context?: { slot?: number }; value?: SimulateValue } | null;
  const value = out?.value;
  if (!value || !("err" in value)) throw new Error("simulateTransaction returned no value");
  const ok = value.err === null;
  return {
    ok,
    method: "simulateTransaction",
    block: typeof out?.context?.slot === "number" ? String(out.context.slot) : null,
    gas_estimate: typeof value.unitsConsumed === "number" ? String(value.unitsConsumed) : null,
    error: ok ? null : describeSolanaErr(value.err, value.logs ?? null),
    as_of: new Date(ctx.clock()).toISOString(),
  };
}

function describeSolanaErr(err: unknown, logs: string[] | null): string {
  const e = typeof err === "string" ? err : JSON.stringify(err);
  const last = logs?.filter((l) => /failed|error/i.test(l)).slice(-1)[0];
  return last ? `${e} (${last})` : e;
}

/** Sends an already-signed transaction (base64 wire bytes) with sendTransaction; returns the signature. */
export async function sendSignedSolanaTx(rpc: SolanaRpc, signed: SignedSolanaTx): Promise<string> {
  const sig = await rpc.request("sendTransaction", [signed.transaction_base64, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" }]);
  if (typeof sig !== "string") throw new Error("sendTransaction returned no signature");
  return sig;
}
