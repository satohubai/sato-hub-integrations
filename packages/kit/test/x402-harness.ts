// A seller and a chain for the x402 payment tests. The seller is an HTTP server on
// 127.0.0.1, so what the kit puts on the wire is what it checks; the chain is an
// object. Keys are made in the test process and hold nothing.
import { createServer } from "node:http";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, getAddress, parseAbi, verifyTypedData } from "viem";
import type { Hex, PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { x402PrepareAction } from "../src/actions/index.js";
import { fileIntentStore } from "../src/intent/index.js";
import { createKit } from "../src/kit.js";
import type { KitOptions } from "../src/kit.js";
import { fileReceiptLog } from "../src/receipts/index.js";
import { viemLocalSigner } from "../src/signers/index.js";
import type { SatoPolicy } from "../src/spec/index.js";
import type { Kit, Signer } from "../src/types.js";
import { SECRET, T0, policy } from "./kit-fixtures.js";

export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const PAYEE = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
export const DOMAIN = { name: "USDC", version: "2", chainId: 84532, verifyingContract: USDC as Hex };
export const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ],
} as const;
const EVENTS = parseAbi([
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** 60 USDC, under the day's cap of 100: a second one fits only when the first is not counted. */
export const AMOUNT = "60000000";
export const pays: SatoPolicy = { ...policy, network: "testnet", allow_chains: ["base-sepolia"], max_usd_per_trade: 100, max_usd_per_day: 100, human_approval: false };

export type Auth = { from: Hex; to: Hex; value: string; validAfter: string; validBefore: string; nonce: Hex };

/** The token's state, and what an RPC says about it. */
export class Chain {
  used = new Set<string>();
  receipts = new Map<string, { status: string; blockNumber: bigint; logs: unknown[] }>();
  /** Timestamp of the finalized block, in seconds; null = the RPC has no such block. */
  finalized: bigint | null = BigInt(T0 / 1000 - 900);
  down = false;
  chainId = 84532;
  /** The finalized block does not show a use that the latest one shows. */
  behind = false;
  /** The newest answer does not show a use that the finalized block shows: it came from a node that lags. */
  lagging = false;
  /** Answers of the token contract in place of this fake's own, by function name. */
  says: Record<string, (address: Hex) => unknown> = {};

  settle(a: Auth, over: { to?: Hex; value?: bigint; nonce?: Hex } = {}): Hex {
    this.used.add(a.nonce.toLowerCase());
    const hash = `0x${(this.receipts.size + 1).toString(16).padStart(64, "0")}` as Hex;
    const nonce = over.nonce ?? a.nonce;
    this.receipts.set(hash, {
      status: "success", blockNumber: 10n, logs: [
        { address: USDC, topics: encodeEventTopics({ abi: EVENTS, eventName: "AuthorizationUsed", args: { authorizer: a.from, nonce } }), data: "0x" },
        { address: USDC, topics: encodeEventTopics({ abi: EVENTS, eventName: "Transfer", args: { from: a.from, to: over.to ?? a.to } }), data: encodeAbiParameters([{ type: "uint256" }], [over.value ?? BigInt(a.value)]) },
      ],
    });
    return hash;
  }

  client(): PublicClient {
    const up = () => { if (this.down) throw new Error("rpc down"); };
    return {
      getChainId: async () => { up(); return this.chainId; },
      readContract: async (q: { address: Hex; functionName: string; args?: [Hex, Hex]; blockNumber?: bigint }) => {
        up();
        const say = this.says[q.functionName];
        if (say) return say(q.address);
        if (q.functionName !== "authorizationState") throw new Error("not in this fake");
        const unseen = q.blockNumber === undefined ? this.lagging : this.behind;
        return this.used.has(q.args![1].toLowerCase()) && !unseen;
      },
      getBlock: async () => { up(); if (this.finalized === null) throw new Error("no finalized block"); return { number: 20n, timestamp: this.finalized }; },
      getTransactionReceipt: async ({ hash }: { hash: string }) => { up(); const r = this.receipts.get(hash); if (!r) throw new Error("not found"); return r; },
    } as unknown as PublicClient;
  }
}

export type PaidCall = { header: string; doc: Record<string, any>; auth: Auth; signature: Hex; valid: boolean };
type Answer = (call: PaidCall, res: ServerResponse, nth: number) => void | Promise<void>;

export const settlement = (tx: string | null, over: Record<string, unknown> = {}) =>
  Buffer.from(JSON.stringify({ success: true, transaction: tx ?? "", network: "eip155:84532", ...over })).toString("base64");

export type Seller = Awaited<ReturnType<typeof startSeller>>;

/** A seller that settles on `chain` and delivers, until `answer` or `terms` says otherwise. */
export async function startSeller(chain: Chain, version: 1 | 2) {
  const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  const paid: PaidCall[] = [];
  const name = version === 2 ? "payment-signature" : "x-payment";
  const reply = version === 2 ? "PAYMENT-RESPONSE" : "X-PAYMENT-RESPONSE";
  const self = {
    version, seen, paid, reply, url: "", close: async () => {},
    /** Changes the offer from now on. */
    terms: {} as Record<string, unknown>,
    doc: {} as Record<string, unknown>,
    /** Answers every unpaid request instead of the terms. */
    unpaid: null as ((res: ServerResponse) => void) | null,
    deliver(res: ServerResponse, tx: string | null): void {
      res.writeHead(200, { "content-type": "application/json", [reply]: settlement(tx) });
      res.end('{"data":"premium"}');
    },
    answer: (async (call, res) => { self.deliver(res, chain.settle(call.auth)); }) as Answer,
  };
  const offer = (path: string) => {
    const url = `${self.url}${path}`;
    const base = { scheme: "exact", asset: USDC, payTo: PAYEE, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } };
    return version === 2
      ? { x402Version: 2, error: "pay", resource: { url, description: "d", mimeType: "application/json" }, accepts: [{ ...base, network: "eip155:84532", amount: AMOUNT, ...self.terms }], extensions: { note: { info: 1 } }, ...self.doc }
      : { x402Version: 1, error: "pay", accepts: [{ ...base, network: "base-sepolia", maxAmountRequired: AMOUNT, resource: url, description: "d", mimeType: "application/json", ...self.terms }], ...self.doc };
  };
  const server = createServer((req, res) => {
    void (async () => {
      const path = req.url ?? "/";
      seen.push({ url: path, headers: req.headers });
      const header = req.headers[name];
      if (typeof header !== "string") {
        if (self.unpaid) return self.unpaid(res);
        const doc = JSON.stringify(offer(path));
        res.writeHead(402, { "content-type": "application/json", ...(version === 2 ? { "PAYMENT-REQUIRED": Buffer.from(doc).toString("base64") } : {}) });
        return res.end(version === 2 ? "{}" : doc);
      }
      const doc = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Record<string, any>;
      const { signature, authorization: auth } = doc.payload as { signature: Hex; authorization: Auth };
      const valid = await verifyTypedData({
        address: auth.from, domain: DOMAIN, types: TYPES, primaryType: "TransferWithAuthorization", signature,
        message: { ...auth, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore) },
      });
      const call = { header, doc, auth, signature, valid };
      paid.push(call);
      await self.answer(call, res, paid.length);
    })().catch(() => res.destroy());
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  self.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  self.close = () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); });
  return self;
}

export const newKey = () => generatePrivateKey();
export const addressOf = (key: Hex) => getAddress(privateKeyToAccount(key).address);

/** Counts what it was asked to sign. `over` replaces what it returns. */
export function countingSigner(key: Hex, asked: unknown[], over?: (sign: () => Promise<Hex>) => Promise<Hex>): Signer {
  const inner = viemLocalSigner({ privateKey: key, rpc: () => { throw new Error("no rpc"); } });
  return {
    ...inner,
    async signTypedData(td) {
      asked.push(structuredClone({ domain: td.domain, message: td.message, primaryType: td.primaryType }));
      const sign = () => inner.signTypedData(td);
      return over ? over(sign) : sign();
    },
  };
}

export type World = { dir: string; chain: Chain; seller: Seller; key: Hex; asked: unknown[]; now: number; logged: string[] };

/** A kit on this folder. A second one on the same folder is what a later process sees. */
export function kitOn(w: World, over: Partial<KitOptions> = {}): Kit {
  return createKit({
    policy: pays, secret: SECRET, clock: () => w.now, actions: [x402PrepareAction()],
    rpc: () => w.chain.client(), signer: countingSigner(w.key, w.asked),
    intents: fileIntentStore(join(w.dir, "intents")), receipts: fileReceiptLog(join(w.dir, "receipts.jsonl")),
    ...over,
  });
}

export const paidInput = (w: World, path = "/data") => ({ url: `${w.seller.url}${path}`, max_amount_base_units: AMOUNT });

/** The USD counted today, read off another 60 USD payment. */
export async function countedUsd(w: World): Promise<number> {
  const unpaid = w.seller.unpaid;
  const { terms, doc } = w.seller;
  Object.assign(w.seller, { unpaid: null, terms: {}, doc: {} });
  try {
    const p = await kitOn(w).prepare("x402.prepare", paidInput(w, "/probe"));
    if (p.policy.ok) return 0;
    const r = p.policy.refusals.find((x) => x.rule === "max_usd_per_day");
    if (!r) throw new Error(`refused for another reason: ${JSON.stringify(p.policy.refusals)}`);
    return Number(r.observed) - 60;
  } finally {
    Object.assign(w.seller, { unpaid, terms, doc });
  }
}
