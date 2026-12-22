// Shared by the request_id tests: one pay action, a kit around it, and prepare through an untyped
// helper, so these files compile against a kit without request ids too and fail there on behaviour.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createKit } from "../src/kit.js";
import type { SatoPolicy } from "../src/spec/index.js";
import type { Kit, PrepareAction, Signer } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, rpc, tx } from "./kit-fixtures.js";
import { STORE_KINDS, capped, inTemp, stubSigner } from "./spend-fixtures.js";
import type { Stores } from "./spend-fixtures.js";

export const PAYEE = "0x000000000000000000000000000000000000dEaD";
export const OTHER = "0x000000000000000000000000000000000000bEEF";
export const PAY = { amount: "60", to: PAYEE, asset: "USDC", chain: "base-sepolia" };
export const RID = "019b4c1e-7d2a-7c3e-9a51-5f0c8f6b2d10";

export type Built = { count: number; fail?: boolean; hold?: () => Promise<void> };
export function payAction(id: string, built: Built): PrepareAction<typeof PAY> {
  return {
    descriptor: descriptor(id, ["sign", "broadcast"], "Pay"),
    async build(input) {
      built.count += 1;
      if (built.fail) throw new Error("rpc down");
      const usd = Number(input.amount);
      if (built.hold) await built.hold();
      return {
        params: { ...input },
        unsigned: { ...tx, ...(input.chain === "base" ? { chain: "base", chain_id: 8453 } : {}), to: input.to as `0x${string}`, value: input.amount },
        facts: { action: id, chain: input.chain === "base" ? "base" : "base-sepolia", network: "fork", usd_value: usd, usd_spent_today: 0 },
        summary: `Pay ${input.amount}`, fee_disclosure: null,
      };
    },
  };
}

export type Opts = { signer?: Signer; clock?: () => number; built?: Built; policy?: SatoPolicy; secret?: Uint8Array };
export function payKit(stores: Stores, o: Opts = {}): Kit {
  const built = o.built ?? { count: 0 };
  return createKit({
    policy: o.policy ?? capped, rpc, secret: o.secret ?? SECRET, clock: o.clock ?? (() => T0), signer: o.signer ?? stubSigner([]),
    actions: [payAction("test.pay", built), payAction("test.refund", built)], simulate: async () => okSim, ...stores,
    fetch: (async () => { throw new Error("no network in tests"); }) as typeof fetch,
  });
}

export type Req = { request_id: string; replayed: boolean; state: string; durable: boolean; receipt: { status: string; tx_hash: string | null } | null };
export type Res = { intent_id: string; policy: { ok: boolean }; request?: Req };
export const prep = (kit: Kit, input: unknown, opts: unknown = { request_id: RID }, action = "test.pay"): Promise<Res> =>
  (kit.prepare as (...a: unknown[]) => Promise<Res>)(action, input, opts);

/** prepare as a caller without a request id calls it: two arguments. */
export const plain = (kit: Kit, input: unknown): Promise<Res> => kit.prepare("test.pay", input);

export const REQUEST_STORES = ["file store", "memory store"] as const;
export const each = (name: string, fn: (stores: Stores, dir: string) => Promise<void>) => {
  for (const kind of REQUEST_STORES) test(`${name} (${kind})`, () => inTemp((dir) => fn(STORE_KINDS[kind]!(dir), dir)));
};
export const requestFiles = async (dir: string) => (await readdir(join(dir, "intents", "requests"))).map((f) => join(dir, "intents", "requests", f));

export const MAINNET = { ...capped, network: "mainnet" } as SatoPolicy;
