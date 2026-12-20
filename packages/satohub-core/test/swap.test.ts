/**
 * buildVerifiedSwap against a mocked fetch and a key pair made in the test.
 * No network. The fixture body is the shape POST /api/swap/quote answers in
 * build-tx mode (the Sato Hub app's own route test fixture), signed with the
 * hub's construction: meta materialised, canonical body signature embedded at
 * meta.signature, then the header signature over the exact serialised bytes.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

import {
  DEFAULT_USER_AGENT,
  PINNED_SATO_KEYS,
  SatoHubClient,
  bodyForSigning,
  buildVerifiedSwap,
  canonicalJson,
  checkFeeCeiling,
  signingMessage,
  swapChainKey,
  verifyPinned,
  type FetchLike,
  type Jwk,
  type SwapBuildInput,
} from "../src/index.js";

// ── keys ───────────────────────────────────────────────────────────────────

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** kid = first 8 hex of SHA-256 over the raw 32-byte public key, as the hub derives it. */
function makeKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  const kid = crypto.createHash("sha256").update(Buffer.from(jwk.x, "base64url")).digest("hex").slice(0, 8);
  const pub: Jwk = { kty: "OKP", crv: "Ed25519", x: jwk.x, kid, use: "sig", alg: "EdDSA" };
  return { pub, privateKey, kid };
}

const HUB = makeKey();
const STRANGER = makeKey();
const PINNED = [HUB.pub];

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const SIGNED_AT = "2026-12-19T11:59:30.000Z";

// ── the hub's signedJson, reproduced ───────────────────────────────────────

function sign(input: Record<string, unknown>, key = HUB, signedAt = SIGNED_AT) {
  const meta = input.meta && typeof input.meta === "object" ? { ...(input.meta as object) } : {};
  const shaped = { ...input, meta };
  const bodySig = b64url(crypto.sign(null, signingMessage(signedAt, canonicalJson(bodyForSigning(shaped))), key.privateKey));
  const out = {
    ...shaped,
    meta: { ...meta, signature: { alg: "EdDSA", kid: key.kid, sig: bodySig, signed_at: signedAt, jwks_url: "https://satohub.ai/.well-known/jwks.json", canonicalization: "…" } },
  };
  const text = JSON.stringify(out);
  const headerSig = b64url(crypto.sign(null, signingMessage(signedAt, text), key.privateKey));
  return {
    text,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "Sato-Signature": `kid=${key.kid}, alg=EdDSA, sig=${headerSig}`,
      "Sato-Signed-At": signedAt,
    } as Record<string, string>,
  };
}

const BUILT = {
  mode: "build-tx",
  route_id: "rt_abcdef123456",
  venue: "kyberswap",
  chain: "base",
  chain_out: null,
  recipient: null,
  bridge: null,
  token_in: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  token_out: "0x4200000000000000000000000000000000000006",
  amount_in: "1000000",
  amount_out: "999000",
  sato_fee_bps: 15,
  sato_fee_recipient: "0xfee",
  sato_fee_side: "in",
  sato_fee_token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  sato_fee_tier: "major",
  referral: null,
  price_impact: null,
  disclosure: "The fee is stated before anything is signed.",
  chosen_by: [],
  alternatives: [],
  preflight: null,
  unavailable_venues: [],
  gate: { verdict: "go", refusals: [], policy_id: "pol_1", policy_version: 3 },
  gate_result: null,
  simulation: { ok: true, lane: "evm_rpc", gas: "210000", expectedOut: null, revert: null, reason: null, checked_at: SIGNED_AT, digest: "a".repeat(64) },
  preconditions: [{ kind: "approval", token: "0x8335…", spender: "0xrouter" }],
  tx: { to: "0xrouter", approval_target: "0xrouter", data: "0xdeadbeef", value: "0", gas: null, chain_id: 8453, transaction_base64: null },
  withheld: null,
  checked_at: SIGNED_AT,
  caveat: "A quote is a reading of this moment.",
  lane: "same-chain",
  receipt_url: "https://satohub.ai/r/rt_abcdef123456",
  receipt: { written: true, degraded: false, reason: null },
  non_custodial: "Sato Hub holds no keys, signs nothing and broadcasts nothing.",
};

const INPUT: SwapBuildInput = {
  chain_in: "base",
  token_in: "USDC",
  token_out: "WETH",
  amount_in: "1000000",
  taker: "0x000000000000000000000000000000000000dEaD",
};

type Call = { url: string; init?: RequestInit };

function answer(signed: { text: string; headers: Record<string, string> }, calls: Call[] = [], status = 200): FetchLike {
  return async (url, init) => {
    calls.push({ url, init });
    return new Response(signed.text, { status, headers: signed.headers });
  };
}

const OPTS = { feeCeiling: { in: 20 }, pinnedKeys: PINNED, now: () => NOW };

// ── the cases ──────────────────────────────────────────────────────────────

test("a valid signed build passes and returns the unsigned transaction, fee, route id and receipt", async () => {
  const calls: Call[] = [];
  const out = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(sign(BUILT), calls) });
  assert.equal(out.ok, true, out.ok ? "" : out.reason);
  if (!out.ok) return;
  assert.deepEqual(out.unsignedTx, BUILT.tx);
  assert.equal(out.routeId, "rt_abcdef123456");
  assert.deepEqual(out.fee, { bps: 15, side: "in", token: BUILT.sato_fee_token, tier: "major", recipient: "0xfee" });
  assert.equal(out.quote.amount_out, "999000");
  assert.equal(out.quote.preconditions.length, 1);
  assert.deepEqual(out.receipt, { url: BUILT.receipt_url, written: true, degraded: false, reason: null });
  assert.equal(out.signature.kid, HUB.kid);
  assert.equal(out.signature.via, "header");

  // The request: POST /api/swap/quote, build-tx, a timeout signal, and nothing invented.
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://satohub.ai/api/swap/quote");
  assert.equal(calls[0]!.init?.method, "POST");
  assert.ok(calls[0]!.init?.signal, "the request carries a timeout signal");
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { ...INPUT, mode: "build-tx" });
});

test("the body signature alone verifies when a proxy dropped the headers", async () => {
  const s = sign(BUILT);
  const out = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer({ text: s.text, headers: { "content-type": "application/json" } }) });
  assert.equal(out.ok, true, out.ok ? "" : out.reason);
  if (out.ok) assert.equal(out.signature.via, "body");
});

test("a tampered body is refused, and no transaction comes back", async () => {
  const s = sign(BUILT);
  const tampered = { ...s, text: s.text.replace('"to":"0xrouter"', '"to":"0xattack"') };
  assert.notEqual(tampered.text, s.text);
  const out = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(tampered) });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.code, "bad_signature");
  assert.equal("unsignedTx" in out, false);

  // A lowered fee, re-serialised without the headers, fails the body signature too.
  const lowered = JSON.parse(s.text);
  lowered.sato_fee_bps = 1;
  const out2 = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer({ text: JSON.stringify(lowered), headers: {} }) });
  assert.equal(out2.ok, false);
  if (!out2.ok) assert.equal(out2.code, "bad_signature");
});

test("a key id the package does not pin is refused as unknown_kid, and no key is fetched", async () => {
  const calls: Call[] = [];
  const out = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(sign(BUILT, STRANGER), calls) });
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.code, "unknown_kid");
    assert.match(out.reason, new RegExp(STRANGER.kid));
  }
  assert.equal(calls.length, 1, "only the build call; no JWKS fetch");
  assert.ok(!calls.some((c) => c.url.includes("jwks")));
});

test("kid check: an unpinned kid is refused by the kid check itself, on both signature paths", () => {
  // A genuine, intact signature by STRANGER: the only thing wrong is that its kid is not pinned.
  const s = sign(BUILT, STRANGER);
  const parsed = JSON.parse(s.text) as Record<string, unknown>;
  for (const headers of [new Headers(s.headers), new Headers()]) {
    const out = verifyPinned(s.text, headers, parsed, [HUB.pub]);
    assert.equal(out.ok, false);
    // unknown_kid, not bad_signature: the refusal comes from the pin list, before any cryptography.
    if (!out.ok) {
      assert.equal(out.code, "unknown_kid");
      assert.match(out.reason, new RegExp(STRANGER.kid));
    }
  }
  // Control: the same bytes verify once STRANGER is pinned, so nothing else refused them above.
  assert.equal(verifyPinned(s.text, new Headers(s.headers), parsed, [HUB.pub, STRANGER.pub]).ok, true);
  assert.equal(verifyPinned(s.text, new Headers(), parsed, [HUB.pub, STRANGER.pub]).ok, true);
});

test("kid check: a pinned kid with a signature from another key is refused as bad_signature", async () => {
  // Signed by STRANGER's private key, but claiming HUB's pinned kid, header and body both.
  const forged = sign(BUILT, { ...STRANGER, kid: HUB.kid });
  const viaHeader = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(forged) });
  assert.equal(!viaHeader.ok && viaHeader.code, "bad_signature");
  const viaBody = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer({ text: forged.text, headers: {} }) });
  assert.equal(!viaBody.ok && viaBody.code, "bad_signature");

  // A pin binds the kid to its key bytes: HUB's kid pinned to STRANGER's x refuses HUB's real signature.
  const swapped: Jwk = { ...HUB.pub, x: STRANGER.pub.x };
  const out = await buildVerifiedSwap(INPUT, { ...OPTS, pinnedKeys: [swapped], fetch: answer(sign(BUILT)) });
  assert.equal(!out.ok && out.code, "bad_signature");
});

test("the shipped pin list holds Sato Hub's key b04bd38b with its published x", () => {
  assert.ok(PINNED_SATO_KEYS.length > 0, "the shipped pin list is not empty");
  const k = PINNED_SATO_KEYS.find((p) => p.kid === "b04bd38b");
  assert.ok(k, "kid b04bd38b is pinned");
  assert.equal(k!.x, "O6p4TLC9-KCD0JOA8Uga4cpX5G56DhgOEE884qIk7Zg");
  assert.equal(k!.kty, "OKP");
  assert.equal(k!.crv, "Ed25519");
  assert.equal(k!.alg, "EdDSA");
  assert.ok(Object.isFrozen(PINNED_SATO_KEYS) && Object.isFrozen(k), "the pin list cannot be changed at run time");
});

test("with the shipped pin list, an answer under any other key is refused, and a forged b04bd38b is refused", async () => {
  const base = { feeCeiling: { in: 20 }, now: () => NOW };
  const other = await buildVerifiedSwap(INPUT, { ...base, fetch: answer(sign(BUILT)) });
  assert.equal(!other.ok && other.code, "unknown_kid");
  const forged = await buildVerifiedSwap(INPUT, { ...base, fetch: answer(sign(BUILT, { ...STRANGER, kid: "b04bd38b" })) });
  assert.equal(!forged.ok && forged.code, "bad_signature");
});

test("an unsigned answer is refused", async () => {
  const out = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer({ text: JSON.stringify({ ...BUILT, meta: { signature: null } }), headers: {} }) });
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.code, "unsigned");
});

test("a fee above the ceiling is refused", async () => {
  const out = await buildVerifiedSwap(INPUT, { ...OPTS, feeCeiling: { in: 10 }, fetch: answer(sign(BUILT)) });
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.code, "fee_above_ceiling");
    assert.match(out.reason, /15 bps.*10 bps/);
  }
  // At the ceiling exactly is accepted.
  const at = await buildVerifiedSwap(INPUT, { ...OPTS, feeCeiling: { in: 15 }, fetch: answer(sign(BUILT)) });
  assert.equal(at.ok, true);
});

test("a fee on a leg the ceiling does not name is refused", async () => {
  const out = await buildVerifiedSwap(INPUT, { ...OPTS, feeCeiling: { out: 100 }, fetch: answer(sign(BUILT)) });
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.code, "fee_side_not_allowed");
});

test("missing or null fee fields are refused, never read as zero", async () => {
  const { sato_fee_bps: _b, ...noBps } = BUILT;
  const { sato_fee_side: _s, ...noSide } = BUILT;
  for (const body of [noBps, noSide, { ...BUILT, sato_fee_bps: null }, { ...BUILT, sato_fee_side: null }, { ...BUILT, sato_fee_bps: "15" }]) {
    const out = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(sign(body as Record<string, unknown>)) });
    assert.equal(out.ok, false);
    if (!out.ok) assert.equal(out.code, "fee_missing", JSON.stringify(body).slice(0, 80));
  }
  // A stated zero fee with no leg is a real zero, and passes.
  assert.equal(checkFeeCeiling({ sato_fee_bps: 0, sato_fee_side: null }, { in: 0 }).ok, true);
});

test("the default user agent is the package's own, unchanged", async () => {
  assert.equal(DEFAULT_USER_AGENT, "satohub-core-client/0.2.3");
  const calls: Call[] = [];
  await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(sign(BUILT), calls) });
  assert.equal((calls[0]!.init?.headers as Record<string, string>)["user-agent"], DEFAULT_USER_AGENT);

  // Through a client, the client's own user agent and base URL are used.
  const viaClient: Call[] = [];
  const client = new SatoHubClient({ fetch: answer(sign(BUILT), viaClient), userAgent: "my-agent/1.0", baseUrl: "https://preview.example" });
  const out = await client.buildVerifiedSwap(INPUT, OPTS);
  assert.equal(out.ok, true);
  assert.equal(viaClient[0]!.url, "https://preview.example/api/swap/quote");
  assert.equal((viaClient[0]!.init?.headers as Record<string, string>)["user-agent"], "my-agent/1.0");
});

test("a withheld build returns the hub's reason, not a transaction", async () => {
  const out = await buildVerifiedSwap(INPUT, {
    ...OPTS,
    fetch: answer(sign({ ...BUILT, tx: null, withheld: { reason: "unknown refuses by default", rule: "E3" } })),
  });
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.code, "withheld");
    assert.match(out.reason, /unknown refuses by default \(rule E3\)/);
  }
});

test("an answer for a different amount, a stale signature, or a recommend answer is refused", async () => {
  const other = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(sign({ ...BUILT, amount_in: "999999999" })) });
  assert.equal(!other.ok && other.code, "wrong_answer");
  const stale = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(sign(BUILT, HUB, "2026-12-19T11:00:00.000Z")) });
  assert.equal(!stale.ok && stale.code, "stale");
  const rec = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(sign({ ...BUILT, mode: "recommend" })) });
  assert.equal(!rec.ok && rec.code, "wrong_answer");
});

test("an HTTP error and a network error are refusals, not throws", async () => {
  const http = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer({ text: JSON.stringify({ error: "Missing required field: taker." }), headers: {} }, [], 400) });
  assert.equal(!http.ok && http.code, "http_error");
  if (!http.ok) assert.equal(http.status, 400);
  const net = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: async () => { throw new Error("ECONNRESET"); } });
  assert.equal(!net.ok && net.code, "network_error");
});

// ── request binding: a genuine signature over someone else's build ─────────

const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WETH_BASE = "0x4200000000000000000000000000000000000006";
const ADDR_INPUT: SwapBuildInput = { ...INPUT, token_in: USDC_BASE.toUpperCase().replace("0X", "0x"), token_out: WETH_BASE };

async function codeFor(input: SwapBuildInput, body: Record<string, unknown>) {
  const out = await buildVerifiedSwap(input, { ...OPTS, fetch: answer(sign(body)) });
  return out.ok ? "ok" : out.code;
}

test("binding: the matching answer passes, address case and chain spelling do not matter", async () => {
  assert.equal(await codeFor(ADDR_INPUT, BUILT), "ok");
  assert.equal(await codeFor({ ...ADDR_INPUT, chain_in: "8453" }, { ...BUILT, chain: "Base" }), "ok");
  assert.equal(await codeFor({ ...ADDR_INPUT, chain_in: "eip155:8453" }, BUILT), "ok");
});

test("binding: a signed answer with a different token_out is refused", async () => {
  assert.equal(await codeFor(ADDR_INPUT, { ...BUILT, token_out: "0x000000000000000000000000000000000000beef" }), "wrong_answer");
});

test("binding: a signed answer with a different recipient is refused", async () => {
  const mine = "0x1111111111111111111111111111111111111111";
  const theirs = "0x2222222222222222222222222222222222222222";
  assert.equal(await codeFor({ ...ADDR_INPUT, recipient: mine }, { ...BUILT, recipient: theirs }), "wrong_answer");
  // No recipient asked, one in the answer: the output would go elsewhere.
  assert.equal(await codeFor(ADDR_INPUT, { ...BUILT, recipient: theirs }), "wrong_answer");
  // Asked and echoed (any case): passes.
  assert.equal(await codeFor({ ...ADDR_INPUT, recipient: mine }, { ...BUILT, recipient: mine.toUpperCase().replace("0X", "0x") }), "ok");
});

test("binding: no recipient asked, an answer that sends to the taker passes (deBridge cross-chain shape)", async () => {
  const taker = INPUT.taker; // 0x...dEaD, mixed case
  const cross = { ...BUILT, chain_out: "arbitrum", lane: "cross-chain", venue: "debridge" };
  const crossIn: SwapBuildInput = { ...ADDR_INPUT, chain_out: "arbitrum", token_out: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1" };
  const crossBody = { ...cross, token_out: crossIn.token_out };
  assert.equal(await codeFor(crossIn, { ...crossBody, recipient: taker }), "ok");
  assert.equal(await codeFor(crossIn, { ...crossBody, recipient: taker.toLowerCase() }), "ok", "EVM compares case-insensitively");
  assert.equal(await codeFor(crossIn, { ...crossBody, recipient: "0x2222222222222222222222222222222222222222" }), "wrong_answer");
  // Asked for the taker by name, and the answer echoes it: passes. Same-chain null = the taker: passes.
  assert.equal(await codeFor({ ...crossIn, recipient: taker }, { ...crossBody, recipient: taker.toLowerCase() }), "ok");
  assert.equal(await codeFor({ ...ADDR_INPUT, recipient: taker }, { ...BUILT, recipient: null }), "ok");
  // Asked for someone else on a same-chain order and the answer carries null (= the taker): refused.
  assert.equal(await codeFor({ ...ADDR_INPUT, recipient: "0x1111111111111111111111111111111111111111" }, { ...BUILT, recipient: null }), "wrong_answer");
});

test("binding: Solana recipients compare exactly, case and all", async () => {
  const SOL_TAKER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const SOL_WSOL = "So11111111111111111111111111111111111111112";
  const solIn: SwapBuildInput = { chain_in: "solana", token_in: SOL_USDC, token_out: SOL_WSOL, amount_in: "1000000", taker: SOL_TAKER };
  const solBody = {
    ...BUILT,
    chain: "Solana",
    venue: "jupiter",
    token_in: SOL_USDC,
    token_out: SOL_WSOL,
    sato_fee_token: SOL_USDC,
    tx: { to: null, approval_target: null, data: null, value: null, gas: null, chain_id: null, transaction_base64: "AQAB" },
  };
  assert.equal(await codeFor(solIn, { ...solBody, recipient: null }), "ok");
  assert.equal(await codeFor(solIn, { ...solBody, recipient: SOL_TAKER }), "ok");
  assert.equal(await codeFor(solIn, { ...solBody, recipient: SOL_TAKER.toLowerCase() }), "wrong_answer");
  // A token address on Solana is exact too.
  assert.equal(await codeFor(solIn, { ...solBody, token_out: SOL_WSOL.toUpperCase() }), "wrong_answer");

  // Cross-chain Base -> Solana: the asked Solana recipient must come back exactly.
  const toSol: SwapBuildInput = { ...ADDR_INPUT, chain_out: "solana", token_out: SOL_USDC, recipient: SOL_TAKER };
  const toSolBody = { ...BUILT, chain_out: "solana", token_out: SOL_USDC, venue: "debridge" };
  assert.equal(await codeFor(toSol, { ...toSolBody, recipient: SOL_TAKER }), "ok");
  assert.equal(await codeFor(toSol, { ...toSolBody, recipient: SOL_TAKER.toUpperCase() }), "wrong_answer");
  assert.equal(await codeFor(toSol, { ...toSolBody, recipient: null }), "wrong_answer", "null = the EVM taker, not the Solana recipient asked for");
});

test("binding: Avalanche and Optimism are in the chain table, by every spelling the hub accepts", async () => {
  for (const s of ["avalanche", "Avalanche", "avax", "avalanche-c", "avalanche-c-chain", "43114", "eip155:43114"]) assert.equal(swapChainKey(s), "avalanche", s);
  for (const s of ["optimism", "Optimism", "op", "op-mainnet", "optimism-mainnet", "10", "eip155:10"]) assert.equal(swapChainKey(s), "optimism", s);

  const avax = { ...BUILT, chain: "Avalanche", tx: { ...BUILT.tx, chain_id: 43114 } };
  assert.equal(await codeFor({ ...ADDR_INPUT, chain_in: "avax" }, avax), "ok");
  assert.equal(await codeFor({ ...ADDR_INPUT, chain_in: "avax" }, { ...avax, tx: { ...avax.tx, chain_id: 8453 } }), "wrong_answer");
  const op = { ...BUILT, chain: "Optimism", tx: { ...BUILT.tx, chain_id: 10 } };
  assert.equal(await codeFor({ ...ADDR_INPUT, chain_in: "op" }, op), "ok");
  assert.equal(await codeFor({ ...ADDR_INPUT, chain_in: "eip155:10" }, { ...op, tx: { ...op.tx, chain_id: 43114 } }), "wrong_answer");
  assert.equal(await codeFor({ ...ADDR_INPUT, chain_in: "optimism" }, { ...op, chain: "Avalanche" }), "wrong_answer");
});

test("binding: a signed answer for a different chain is refused", async () => {
  assert.equal(await codeFor(ADDR_INPUT, { ...BUILT, chain: "polygon" }), "wrong_answer");
  assert.equal(await codeFor(ADDR_INPUT, { ...BUILT, chain_out: "solana" }), "wrong_answer");
});

test("binding: a transaction with a different chain_id is refused", async () => {
  assert.equal(await codeFor(ADDR_INPUT, { ...BUILT, tx: { ...BUILT.tx, chain_id: 137 } }), "wrong_answer");
  assert.equal(await codeFor(ADDR_INPUT, { ...BUILT, tx: { ...BUILT.tx, chain_id: null } }), "wrong_answer");
});

// ── holds ──────────────────────────────────────────────────────────────────

test("the real pause shape is refused as withheld with rule P0, before the null fee is read", async () => {
  const reason = "Sato Hub has paused transactions. Nothing was routed or signed.";
  const paused = {
    ...BUILT,
    venue: "none",
    amount_out: "0",
    sato_fee_bps: null,
    sato_fee_recipient: null,
    sato_fee_side: null,
    sato_fee_token: null,
    sato_fee_tier: null,
    disclosure: "",
    simulation: null,
    preconditions: [],
    tx: null,
    withheld: { rule: "P0", reason },
    receipt_url: null,
    receipt: null,
  };
  const out = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: answer(sign(paused)) });
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.code, "withheld");
    assert.match(out.reason, /paused transactions.*\(rule P0\)/);
  }
});

// ── signature refusals carry nothing to sign ───────────────────────────────

test("no signature refusal exposes a transaction", async () => {
  const s = sign(BUILT);
  const cases = [
    answer({ text: s.text.replace('"to":"0xrouter"', '"to":"0xattack"'), headers: s.headers }), // bad_signature
    answer(sign(BUILT, STRANGER)), // unknown_kid
    answer({ text: JSON.stringify({ ...BUILT, meta: { signature: null } }), headers: {} }), // unsigned
  ];
  const codes: string[] = [];
  for (const f of cases) {
    const out = await buildVerifiedSwap(INPUT, { ...OPTS, fetch: f });
    assert.equal(out.ok, false);
    if (out.ok) continue;
    codes.push(out.code);
    assert.equal("body" in out, false, `${out.code} carries a body`);
    assert.ok(!JSON.stringify(out).includes("0xdeadbeef"), `${out.code} leaks calldata`);
  }
  assert.deepEqual(codes, ["bad_signature", "unknown_kid", "unsigned"]);
});

// ── the pin list guards itself ─────────────────────────────────────────────

test("every pinned key's kid is the first 8 hex of sha256(raw x), and each is an Ed25519 OKP key", () => {
  assert.ok(PINNED_SATO_KEYS.length > 0, "an empty pin list would make this loop check nothing");
  for (const k of PINNED_SATO_KEYS) {
    assert.equal(k.kty, "OKP");
    assert.equal(k.crv, "Ed25519");
    assert.ok(k.x && Buffer.from(k.x, "base64url").length === 32, "x is a raw 32-byte key");
    const kid = crypto.createHash("sha256").update(Buffer.from(k.x!, "base64url")).digest("hex").slice(0, 8);
    assert.equal(k.kid, kid);
  }
});

test("a call without a fee ceiling throws before anything is sent", async () => {
  let called = false;
  const f: FetchLike = async () => { called = true; return new Response("{}"); };
  await assert.rejects(buildVerifiedSwap(INPUT, { fetch: f } as never), /feeCeiling is required/);
  await assert.rejects(buildVerifiedSwap(INPUT, { feeCeiling: {}, fetch: f }), /names no fee leg/);
  await assert.rejects(buildVerifiedSwap(INPUT, { feeCeiling: { in: -1 }, fetch: f }), /non-negative/);
  await assert.rejects(buildVerifiedSwap({ ...INPUT, amount_in: "1.5" }, { feeCeiling: { in: 5 }, fetch: f }), /integer string/);
  assert.equal(called, false);
});
