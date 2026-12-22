// Shared by the price-preview and Hub-signature tests: the captured Hub answers, and a throwaway key to sign changed ones with.
// The captures were signed with a key made for the capture. The Hub's real key is not here.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalJson } from "../../src/spec/index.js";
import { HUB_JWKS_URL } from "../../src/hub/signature.js";
import { fixture } from "./actions-harness.js";

type Captured = { url: string; http: number; retry_after: string | null; body: any };
export const FX = fixture<{ jwks: { keys: Array<{ kid: string; x: string }> }; answers: Record<string, Captured> }>("sato-swap-preview.base.json");
export const FX_PINNED = { [FX.jwks.keys[0]!.kid]: FX.jwks.keys[0]!.x };
/** When the captured "preview" answer was signed. */
export const SIGNED_MS = Date.parse(FX.answers.preview!.body.meta.signature.signed_at);

export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const WETH = "0x4200000000000000000000000000000000000006";
/** The request behind the captured "preview" answer. */
export const REQUEST = { chain: "base", sell_token: USDC, buy_token: WETH, sell_amount: "7654321" };

export type OwnKey = { kid: string; x: string; privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"] };
export function ownKey(): OwnKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x!;
  return { kid: createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex").slice(0, 8), x, privateKey: privateKey as never };
}
export const OWN = ownKey();
export const OWN_JWKS = { keys: [...FX.jwks.keys, { kty: "OKP", crv: "Ed25519", kid: OWN.kid, x: OWN.x }] };
/** Accepts the capture's key and OWN. */
export const PINNED = { ...FX_PINNED, [OWN.kid]: OWN.x };

/** A copy of `body`, changed and signed again, as if Sato Hub had answered that. */
export function forge(body: any, change: (b: any) => void, opts: { key?: OwnKey; at?: number } = {}): any {
  const key = opts.key ?? OWN;
  const b = structuredClone(body);
  const signed_at = opts.at === undefined ? b.meta.signature.signed_at : new Date(opts.at).toISOString();
  delete b.meta.signature;
  change(b);
  const sig = sign(null, Buffer.from(`${signed_at}\n${canonicalJson(b)}`, "utf8"), key.privateKey as never).toString("base64url");
  b.meta.signature = { alg: "EdDSA", kid: key.kid, sig, signed_at };
  return b;
}

export type Call = { url: string; init: RequestInit };
type Answer = { status?: number; body?: unknown; headers?: Record<string, string> } | (() => Response | Promise<Response>);
/** Answers the preview URL with `answers` in turn (the last one repeats) and the key list with both keys. Records every call. */
export function hub(...answers: Answer[]) {
  const calls: Call[] = [];
  let n = 0;
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    if (String(input) === HUB_JWKS_URL) return new Response(JSON.stringify(OWN_JWKS));
    const a = answers[Math.min(n++, answers.length - 1)]!;
    if (typeof a === "function") return a();
    const raw = typeof a.body === "string" ? a.body : JSON.stringify(a.body);
    return new Response(raw, { status: a.status ?? 200, headers: a.headers ?? {} });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
/** One of the captured answers, as it came. */
export function captured(name: string): Exclude<Answer, () => unknown> {
  const a = FX.answers[name]!;
  return { status: a.http, body: a.body, headers: a.retry_after ? { "retry-after": a.retry_after } : {} };
}
