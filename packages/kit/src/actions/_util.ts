// ACTIONS builder. Shared pieces for the core actions: chain ids, schema
// fragments, input checks and the one HTTP helper every action uses (so the
// user-agent rides on every request, and tests replay through ctx.fetch).
import type { OdaChain, Refusal } from "../spec/index.js";
import type { ActionContext } from "../types.js";
import { chainLabel } from "../policy/chain-network.js";
import { redactFrom } from "../send-errors.js";

/** The EVM chains the core actions touch, with their chain ids. */
export const EVM_CHAIN_IDS = {
  ethereum: 1,
  sepolia: 11155111,
  base: 8453,
  "base-sepolia": 84532,
  arbitrum: 42161,
  "arbitrum-sepolia": 421614,
  optimism: 10,
  "optimism-sepolia": 11155420,
  polygon: 137,
  bnb: 56,
} as const satisfies Partial<Record<OdaChain, number>>;
export type EvmChain = keyof typeof EVM_CHAIN_IDS;
export const EVM_CHAINS = Object.keys(EVM_CHAIN_IDS) as EvmChain[];

/**
 * Mainnets the kit's swap and bridge actions run on. bnb is left out: no swap
 * or bridge on it has been tested with this kit, and its stablecoins (18
 * decimals) are not in the kit's dollar table.
 */
export const SWAP_CHAINS: EvmChain[] = ["ethereum", "base", "arbitrum", "optimism", "polygon"];

/** The symbol of each chain's own coin. The kit has no price for any of them. */
export const NATIVE_SYMBOL: Record<EvmChain, string> = {
  ethereum: "ETH", sepolia: "ETH", base: "ETH", "base-sepolia": "ETH", arbitrum: "ETH",
  "arbitrum-sepolia": "ETH", optimism: "ETH", "optimism-sepolia": "ETH", polygon: "POL", bnb: "BNB",
};

/** A chain's own coin in viem's shape. A chain the kit does not know gets a neutral name, never ETH. */
export function nativeCurrency(chain: string): { name: string; symbol: string; decimals: number } {
  const symbol = Object.hasOwn(NATIVE_SYMBOL, chain) ? NATIVE_SYMBOL[chain as EvmChain] : null;
  if (symbol === null) return { name: "native coin", symbol: "native coin", decimals: 18 };
  return { name: symbol === "ETH" ? "Ether" : symbol, symbol, decimals: 18 };
}

/** Exact versions of what the actions wrap. viem is the pinned devDependency. */
export const VIEM_PIN = { viem: "2.56.9" } as const;

export const ADDRESS_PATTERN = "^0x[0-9a-fA-F]{40}$";
export const BASE_UNITS_PATTERN = "^[0-9]{1,78}$";
export const HEX_PATTERN = "^0x[0-9a-fA-F]*$";

const ADDRESS_RE = new RegExp(ADDRESS_PATTERN);
const BASE_UNITS_RE = new RegExp(BASE_UNITS_PATTERN);
const HEX_RE = new RegExp(HEX_PATTERN);

export const addressSchema = (description: string) => ({ type: "string", pattern: ADDRESS_PATTERN, description });
export const baseUnitsSchema = (description: string) => ({ type: "string", pattern: BASE_UNITS_PATTERN, description });
export const chainSchema = (chains: readonly string[], description = "Chain name.") => ({ type: "string", enum: [...chains], description });

export class ActionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionInputError";
  }
}

/** A prepare that found nothing it may build. Carries the refusals, each naming its rule. */
export class ActionRefusedError extends Error {
  readonly refusals: Refusal[];
  constructor(message: string, refusals: Refusal[]) {
    super(message);
    this.name = "ActionRefusedError";
    this.refusals = refusals;
  }
}

export function obj(input: unknown, action: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new ActionInputError(`${action}: input must be an object`);
  return input as Record<string, unknown>;
}

export function evmChain(v: unknown, allowed: readonly string[], action: string): EvmChain {
  if (typeof v !== "string" || !allowed.includes(v)) {
    // A chain the kit knows is named; anything else is the caller's text and is not repeated.
    const known = typeof v === "string" && Object.hasOwn(EVM_CHAIN_IDS, v) ? `. It does not run on ${chainLabel(v)}` : "";
    throw new ActionInputError(`${action}: chain must be one of ${allowed.join(", ")}${known}`);
  }
  return v as EvmChain;
}

/**
 * Base units as a decimal number. The decimals are the token's own: BNB Chain's
 * common stablecoins have 18, not 6. Refuses when they are not known.
 */
export function baseUnitsToNumber(amount: string, decimals: number): number {
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new ActionInputError("the token's decimals are not known, so its amount cannot be read");
  }
  const v = BigInt(amount);
  const d = 10n ** BigInt(decimals);
  return Number(v / d) + Number(v % d) / Number(d);
}

export function address(v: unknown, field: string, action: string): `0x${string}` {
  if (typeof v !== "string" || !ADDRESS_RE.test(v)) throw new ActionInputError(`${action}: ${field} must be a 0x address (40 hex characters)`);
  return v as `0x${string}`;
}

export function optAddress(v: unknown, field: string, action: string): `0x${string}` | null {
  return v === undefined || v === null ? null : address(v, field, action);
}

export function baseUnits(v: unknown, field: string, action: string): string {
  if (typeof v !== "string" || !BASE_UNITS_RE.test(v)) throw new ActionInputError(`${action}: ${field} must be base units as a decimal string`);
  return v;
}

export function hex(v: unknown, field: string, action: string): `0x${string}` {
  if (typeof v !== "string" || !HEX_RE.test(v)) throw new ActionInputError(`${action}: ${field} must be 0x-prefixed hex`);
  return v as `0x${string}`;
}

export function slippage(v: unknown, action: string, dflt = 50): number {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 5000) throw new ActionInputError(`${action}: slippage_bps must be an integer 0..5000`);
  return v;
}

export function isoNow(ctx: ActionContext): string {
  return new Date(ctx.clock()).toISOString();
}

/** Deep-convert bigints to decimal strings so a result survives JSON. */
export function jsonSafe(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
}

export type HttpResult = { status: number; headers: Headers; body: unknown; text: string };

/** One HTTP call through ctx.fetch, always with the kit's user-agent. Never throws on a non-2xx. */
export async function http(ctx: ActionContext, url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<HttpResult> {
  const headers: Record<string, string> = { "user-agent": ctx.userAgent, accept: "application/json", ...(init.headers ?? {}) };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const res = await ctx.fetch(url, { method: init.method ?? "GET", headers, body, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

/** An error's text for a result or another error: no URL, long hex or signed data in it (see redactFrom). */
export function errorMessage(e: unknown): string {
  return redactFrom(e, rawMessage(e));
}

function rawMessage(e: unknown): string {
  if (e && typeof e === "object") {
    const o = e as { shortMessage?: unknown; message?: unknown };
    if (typeof o.shortMessage === "string") return o.shortMessage;
    if (typeof o.message === "string") return o.message;
  }
  return String(e);
}

/** Error names viem uses when the RPC could not be reached at all. */
const UNREACHABLE = new Set(["HttpRequestError", "TimeoutError", "WebSocketRequestError", "SocketClosedError", "RpcRequestError_unreachable"]);

/** Walks an error's cause chain: "unreachable" when transport failed, "revert" when the chain said no. */
export function classifyRpcError(e: unknown): { kind: "unreachable" | "revert" | "other"; reason: string } {
  let cur: unknown = e;
  let revertReason: string | null = null;
  for (let i = 0; cur && i < 10; i++) {
    const o = cur as { name?: unknown; reason?: unknown; shortMessage?: unknown; message?: unknown; cause?: unknown; details?: unknown };
    const name = typeof o.name === "string" ? o.name : "";
    if (UNREACHABLE.has(name)) return { kind: "unreachable", reason: "rpc_unreachable" };
    if (/Revert/i.test(name)) {
      revertReason = typeof o.reason === "string" && o.reason ? o.reason : rawMessage(cur);
    }
    cur = o.cause;
  }
  if (revertReason !== null) return { kind: "revert", reason: redactFrom(e, revertReason) };
  const msg = rawMessage(e); // told apart by the original words, reported without addresses
  if (/revert/i.test(msg)) return { kind: "revert", reason: redactFrom(e, msg) };
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|timed? ?out|network/i.test(msg)) return { kind: "unreachable", reason: "rpc_unreachable" };
  return { kind: "other", reason: redactFrom(e, msg) };
}
