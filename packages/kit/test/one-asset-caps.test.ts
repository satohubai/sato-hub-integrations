// A per-trade cap holds however the asset is spelled: in the policy, by the
// caller, or by the action that reports it. Offline, no key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { encodeFunctionData, erc20Abi } from "viem";
import { SOLANA_STABLECOINS, STABLECOINS } from "../src/actions/_stablecoins.js";
import { EVM_CHAIN_IDS, NATIVE_SYMBOL } from "../src/actions/_util.js";
import type { EvmChain } from "../src/actions/_util.js";
import { assetOf, assetOn, isNativeAsset, isNativeSpelling, nativeSymbols } from "../src/policy/asset.js";
import { knownChain } from "../src/policy/known-chain.js";
import { createKit } from "../src/kit.js";
import { buildBridgePrepare, buildSwapPrepare, buildX402Prepare } from "../src/actions/index.js";
import { buildSolanaSwapPrepare, buildSolanaTransfer } from "../src/actions/solana.js";
import { factsFromTx } from "../src/adapters/_consume.js";
import { compileCdpPolicy, compilePrivyPolicy, compileTurnkeyPolicy, evaluatePreflight } from "../src/policy/index.js";
import { buildSafePropose } from "../src/safe/actions.js";
import { ODA_CHAINS, POLICY_DEFAULTS, parsePolicyFile } from "../src/spec/index.js";
import type { SatoPolicy, UnsignedEvmTx } from "../src/spec/index.js";
import type { PreflightFacts, PrepareAction, PrepareBuild } from "../src/types.js";
import { ctxWith, fakeClient, fakeFetch, fixture } from "./fixtures/actions-harness.js";
import { SECRET, T0, descriptor, okSim, rpc } from "./kit-fixtures.js";
import { evmTx } from "./signer-conformance.js";
import { stubSigner } from "./spend-fixtures.js";

const ZERO = "0x0000000000000000000000000000000000000000";
const EEEE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
/** Polygon's own coin at its system contract. */
const POL_CONTRACT = "0x0000000000000000000000000000000000001010";
const WETH = "0x4200000000000000000000000000000000000006";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_POLYGON = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const WSOL = "So11111111111111111111111111111111111111112";
const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_SOL = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const USDC_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const OTHER = "0x5555555555555555555555555555555555555555";
const ME = "0x1111111111111111111111111111111111111111";

const SIM = { ok: true, method: "eth_call", block: "1", gas_estimate: "21000", error: null, as_of: "2026-12-22T00:00:00Z" };
/** BNB Chain is only in when it is named. */
const EVERY_CHAIN = [...ODA_CHAINS];
/** Built in code, not parsed: a file cannot hold every shape a host's object can. */
const policy = (max_per_trade: Record<string, unknown>): SatoPolicy =>
  ({ schema: "sato.policy/v1", version: 1, ...POLICY_DEFAULTS, network: "mainnet", allow_chains: EVERY_CHAIN, max_per_trade }) as unknown as SatoPolicy;
const facts = (chain: string, token: string | undefined, amount: string | undefined): PreflightFacts =>
  ({ chain, network: "mainnet", token, token_amount_base_units: amount, usd_value: 1, usd_spent_today: 0, ttl_s: 60, simulation: SIM }) as unknown as PreflightFacts;
const capped = (max_per_trade: Record<string, unknown>, chain: string, token: string, amount: string | undefined) =>
  evaluatePreflight(policy(max_per_trade), facts(chain, token, amount)).refusals.map((r) => `${r.rule} ${r.limit} ${r.observed}`);
/** The same check on what an action built. */
const onBuild = (max_per_trade: Record<string, unknown>, b: PrepareBuild) =>
  evaluatePreflight(policy(max_per_trade), { ...b.facts, usd_spent_today: 0, ttl_s: 60, simulation: SIM } as PreflightFacts).refusals.filter((r) => r.rule === "max_per_trade");

/** Every group holds the spellings of one asset. */
const ONE_ASSET: Array<[chain: string, spellings: string[]]> = [
  ...["ethereum", "sepolia", "base", "base-sepolia", "arbitrum", "arbitrum-sepolia", "optimism", "optimism-sepolia"].map((c): [string, string[]] => [c, ["ETH", "eth", ZERO, EEEE, EEEE.toLowerCase()]]),
  ["polygon", ["POL", "MATIC", "matic", ZERO, EEEE, POL_CONTRACT]],
  ["bnb", ["BNB", "bnb", ZERO, EEEE]],
  ["solana", ["SOL", "sol", WSOL]],
  ["solana-devnet", ["SOL", WSOL]],
  ["base", ["USDC", "usdc", USDC_BASE, USDC_BASE.toLowerCase()]],
  ["base", ["WETH", WETH]],
  ["polygon", ["USDC", USDC_POLYGON]],
  ["base-sepolia", ["USDC", USDC_BASE_SEPOLIA]],
  ["solana", ["USDC", USDC_SOL]],
  ["solana", ["USDT", USDT_SOL]],
  ["solana-devnet", ["USDC", USDC_DEVNET]],
];

for (const [chain, spellings] of ONE_ASSET) {
  test(`cap: on ${chain}, ${spellings.join(" = ")}`, () => {
    for (const inPolicy of spellings) {
      for (const reported of spellings) {
        const key = `${chain}:${inPolicy}`;
        const at = `${key} against ${reported}`;
        assert.deepEqual(capped({ [key]: "5" }, chain, reported, "6"), ["max_per_trade 5 6"], at);
        assert.deepEqual(capped({ [key]: "5" }, chain, reported, "5"), [], at);
        assert.deepEqual(capped({ [key]: "5" }, chain, reported, undefined), ["unknown_verdict 5 unknown"], at);
        assert.deepEqual(capped({ [key]: "five" }, chain, reported, "1").map((r) => r.split(" ")[0]), ["unknown_verdict"], `${at}, malformed`);
        // Two caps: the smaller decides in either order, and a malformed one refuses beside a good one.
        const other = spellings.find((s) => s !== inPolicy)!;
        for (const both of [{ [key]: "5", [`${chain}:${other}`]: "9" }, { [`${chain}:${other}`]: "9", [key]: "5" }]) {
          assert.deepEqual(capped(both, chain, reported, "6"), ["max_per_trade 5 6"], `${at}, two caps`);
        }
        assert.deepEqual(capped({ [key]: "500", [`${chain}:${other}`]: null }, chain, reported, "1").map((r) => r.split(" ")[0]), ["unknown_verdict"], `${at}, one of two malformed`);
      }
    }
  });
}

test("cap: tokens that are not one asset stay apart, and no symbol is guessed", () => {
  for (const [chain, inPolicy, reported] of [
    ["base", "ETH", "WETH"], ["base", "WETH", "ETH"], ["base", WETH, EEEE], // wrapped is another token on an EVM chain
    ["ethereum", "WETH", "ETH"],
    ["bnb", "USDT", "0x55d398326f99059fF775485246999027B3197955"], // the kit holds no address for it
    ["bnb", "ETH", ZERO], ["bnb", "ETH", "BNB"], // ETH on BNB Chain is a token, not the chain's coin
    ["polygon", "ETH", "POL"], ["polygon", "ETH", EEEE], ["base", "POL", EEEE], ["base", "MATIC", "ETH"],
    ["base", "MADEUP", OTHER], ["base", "USDC", OTHER], ["base", "native", "ETH"],
    ["base", POL_CONTRACT, "ETH"], ["base", USDC_POLYGON, "USDC"],
    ["solana", "WSOL", "SOL"], ["solana", "ETH", "SOL"], ["solana-devnet", "USDC", USDC_SOL],
    ["base", "SOL", WSOL],
  ] as const) {
    assert.deepEqual(capped({ [`${chain}:${inPolicy}`]: "5" }, chain, reported, "6"), [], `${chain}:${inPolicy} against ${reported}`);
  }
  // One chain's cap is never another's, and a made-up name still binds the same made-up name.
  assert.deepEqual(capped({ "base:ETH": "5" }, "ethereum", "ETH", "6"), []);
  assert.deepEqual(capped({ "base:MadeUp": "5" }, "base", "madeup", "6"), ["max_per_trade 5 6"]);
});

/** Every way to write a chain that the kit takes for that chain in a payload. */
const CHAIN_SPELLINGS: Array<[chain: string, spellings: unknown[]]> = [
  ...Object.entries(EVM_CHAIN_IDS).map(([c, id]): [string, unknown[]] =>
    [c, [c, c.toUpperCase(), `eip155:${id}`, `EIP155:${id}`, String(id), id, `0x${id.toString(16)}`, ` ${id} `, ...(c === "bnb" ? ["bsc", "BSC"] : [])]]),
  ["solana", ["solana", "SOLANA", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]],
  ["solana-devnet", ["solana-devnet", "Solana-Devnet", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"]],
];

test("cap: it holds however the action spells the chain", () => {
  assert.deepEqual(CHAIN_SPELLINGS.map(([c]) => c).sort(), [...ODA_CHAINS].sort(), "every chain is here");
  for (const [chain, spellings] of CHAIN_SPELLINGS) {
    const coin = chain.startsWith("solana") ? "SOL" : nativeSymbols(chain)[0]!;
    for (const reported of spellings) {
      assert.equal(knownChain(reported), chain, String(reported));
      // An empty allow_chains, so that only the cap (and BNB Chain, which it does not include) can refuse.
      const over = (max_per_trade: Record<string, unknown>, token: string, amount: string) =>
        evaluatePreflight({ ...policy(max_per_trade), allow_chains: [] }, facts(reported as string, token, amount)).refusals.filter((r) => r.rule !== "chain_allowlist").map((r) => `${r.rule} ${r.limit} ${r.observed}`);
      const refused = (token: string, amount: string) => over({ [`${chain}:${coin}`]: "5", [`${chain}:MADEUP`]: "7" }, token, amount);
      assert.deepEqual(refused(coin, "6"), ["max_per_trade 5 6"], `${chain} as ${reported}`);
      assert.deepEqual(refused(coin, "5"), [], `${chain} as ${reported}`);
      assert.deepEqual(refused("madeup", "8"), ["max_per_trade 7 8"], `${chain} as ${reported}`);
      // Another chain's cap is still not this one's.
      const elsewhere = chain === "base" ? "optimism" : "base";
      assert.deepEqual(over({ [`${elsewhere}:${coin}`]: "5" }, coin, "6"), []);
    }
  }
  // A chain nobody knows stays as it is written.
  for (const chain of ["gnosis", "eip155:100", "100", "solana:unknown"]) assert.equal(assetOn(chain, "ETH"), `${chain}:eth`);
  assert.deepEqual(capped({ "gnosis:XDAI": "5" }, "Gnosis", "xdai", "6").filter((r) => r.startsWith("max_per_trade")), ["max_per_trade 5 6"]);
});

test("cap: a key in code that names BNB Chain as bsc counts, and one with a chain id refuses the trade", () => {
  for (const [key, token] of [["bsc:BNB", "BNB"], ["BSC:BNB", ZERO], [`bsc:${OTHER}`, OTHER]] as const) assert.deepEqual(capped({ [key]: "5" }, "bnb", token, "6"), ["max_per_trade 5 6"], key);
  for (const key of ["eip155:8453:ETH", "8453:ETH", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:SOL"]) {
    for (const chain of ["base", "eip155:8453"]) assert.ok(capped({ [key]: "5" }, chain, "ETH", "1").some((r) => r.startsWith("unknown_verdict max_per_trade must be")), key);
    for (const compile of [privy, turnkey, cdp]) assert.throws(() => compile(policy({ [key]: "5" })), /max_per_trade is an object with a key in another form/, key);
  }
  // The compilers: not left out without a word.
  for (const allow_chains of [["bnb"], ["bnb", "base"]]) {
    const p = { ...policy({ "bsc:BNB": "7", [`bsc:${OTHER}`]: "9" }), allow_chains } as SatoPolicy;
    const allow = privy(p).document.rules.filter((r) => r.action === "ALLOW" && r.conditions.some((c) => c.field === "chain_id" && c.value === "56"));
    assert.ok(allow.length > 0 && allow.every((r) => r.conditions.some((c) => c.field === "value" && c.value === "7")));
    assert.equal(privy(p).document.rules.filter((r) => r.action === "DENY").length, 2);
    assert.ok(turnkey(p).document.policies.some((r) => /chain_id == 56 .*value <= 7$/.test(r.condition)));
  }
  assert.match(why(privy({ ...policy({ "bsc:BNB": "7" }), allow_chains: [] } as SatoPolicy), "allow_chains"), /entries for it are not compiled: bsc:BNB\./);
});

test("an empty allow_chains does not include BNB Chain, however the action spells it", () => {
  for (const chain of ["bnb", "BNB", "bsc", "eip155:56", "56", "0x38"]) {
    const r = evaluatePreflight({ ...policy({}), allow_chains: [] }, facts(chain, "BNB", "1")).refusals;
    assert.deepEqual(r.map((x) => [x.rule, x.limit, x.observed]), [["chain_allowlist", "any except bnb", chain]], chain);
    assert.match(r[0]!.message, /list "bnb" in allow_chains/);
  }
  // A list that is not empty compares as before.
  for (const chain of ["bsc", "eip155:56"]) assert.deepEqual(evaluatePreflight({ ...policy({}), allow_chains: ["bnb"] }, facts(chain, "BNB", "1")).refusals.map((r) => r.rule), ["chain_allowlist"]);
});

test("cap: through a kit, an action that reports Base as eip155:8453 is refused over the cap", async () => {
  const sent: string[] = [];
  for (const chain of ["eip155:8453", "8453", "BASE", "base"]) {
    const act: PrepareAction<object> = {
      descriptor: descriptor("test.own", ["sign", "broadcast"]),
      async build() {
        return {
          params: {}, unsigned: evmTx(null, { chain: "base", chain_id: 8453, value: "1000000000000000000" }), summary: "Own", fee_disclosure: null,
          facts: { action: "test.own", chain: chain as never, network: "mainnet", token: "ETH", token_amount_base_units: "1000000000000000000", usd_value: null, usd_spent_today: 0 },
        };
      },
    };
    const kit = createKit({
      policy: { ...policy({ "base:ETH": "1" }), allow_chains: [] }, rpc, secret: SECRET, clock: () => T0, signer: stubSigner(sent), actions: [act], simulate: async () => okSim,
    });
    const p = await kit.prepare("test.own", {});
    assert.deepEqual([p.policy.ok, p.policy.refusals.map((r) => [r.rule, r.limit, r.observed])], [false, [["max_per_trade", "1", "1000000000000000000"]]], chain);
    await assert.rejects(kit.execute({ intent_id: p.intent_id }));
  }
  assert.deepEqual(sent, []);
});

test("the policy check loads no action: of src/actions only the token tables, and no import runs in a circle", () => {
  const root = new URL("../src/", import.meta.url);
  const done = new Set<string>();
  const visit = (url: URL, path: string[]): void => {
    assert.ok(!path.includes(url.href), `a circle: ${[...path, url.href].map((f) => f.slice(root.href.length)).join(" > ")}`);
    if (done.has(url.href)) return;
    for (const [, from] of readFileSync(url, "utf8").matchAll(/^(?:import|export) (?:[^;]*? from )?"([^"]+)";/gm)) {
      if (from!.startsWith(".")) visit(new URL(from!, url), [...path, url.href]);
    }
    done.add(url.href);
  };
  visit(new URL("policy/preflight.js", root), []);
  const names = [...done].map((f) => f.slice(root.href.length));
  assert.ok(names.includes("policy/known-chain.js"), names.join());
  assert.deepEqual(names.filter((f) => f.startsWith("actions/")), ["actions/_stablecoins.js"]);
});

test("cap: allow_tokens still reads the spelling as it is written", () => {
  const listed = (entry: string, chain: string, token: string) =>
    evaluatePreflight({ ...policy({}), allow_tokens: [entry] }, facts(chain, token, "1")).refusals.map((r) => r.rule);
  assert.deepEqual(listed("base:ETH", "base", "eth"), []);
  assert.deepEqual(listed("base:ETH", "base", EEEE), ["token_allowlist"]);
  assert.deepEqual(listed("solana:SOL", "solana", WSOL), ["token_allowlist"]);
  assert.deepEqual(listed("base:USDC", "base", USDC_BASE), ["token_allowlist"]);
});

// ── every action that reports a token ────────────────────────────────────────

const venue = (sato: unknown, lifi: unknown) => fakeFetch([{ match: (u) => u.startsWith("https://satohub.ai/"), body: sato }, { match: (u) => u.startsWith("https://li.quest/"), body: lifi }]).fetch;
const allowance = (n: bigint) => fakeClient({ readContract: async () => n }).client;

test("cap: swap.prepare is held to it whatever the caller calls the chain's coin or the token", async () => {
  const fetch = venue(fixture("sato-swap-build-tx.base.json"), fixture("lifi-quote.base.json"));
  const build = (sell_token: string, client = allowance(0n)) =>
    buildSwapPrepare({ chain: "base", sell_token, buy_token: USDC_BASE, sell_amount: "10000000", slippage_bps: 50, taker: ME }, ctxWith({ fetch, client }));
  for (const sell of ["ETH", "eth", ZERO, EEEE]) {
    const b = await build(sell);
    assert.equal(b.facts.token, sell, "shown as the caller wrote it");
    for (const key of ["base:ETH", `base:${ZERO}`, `base:${EEEE}`]) {
      assert.deepEqual(onBuild({ [key]: "9999999" }, b).map((r) => [r.limit, r.observed]), [["9999999", "10000000"]], `${key} against ${sell}`);
      assert.deepEqual(onBuild({ [key]: "10000000" }, b), []);
    }
  }
  // Both steps of a token swap: the approval and the swap itself.
  for (const client of [allowance(0n), allowance(10n ** 30n)]) {
    const b = await build(USDC_BASE, client);
    for (const key of ["base:USDC", `base:${USDC_BASE}`]) assert.equal(onBuild({ [key]: "9999999" }, b).length, 1, `${key} on step ${(b.params as { step: string }).step}`);
  }
});

test("cap: bridge.prepare is held to it whatever the caller calls the chain's coin or the token", async () => {
  const fetch = venue(fixture("sato-bridge-build-tx.base-arbitrum.json"), fixture("lifi-quote.bridge.base-arbitrum.json"));
  const build = (from_token: string) => buildBridgePrepare({
    from_chain: "base", to_chain: "arbitrum", from_token, to_token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", from_amount: "10000000", slippage_bps: 50, from_address: ME,
  }, ctxWith({ fetch, client: allowance(0n) }));
  for (const from of ["ETH", ZERO, EEEE]) {
    const b = await build(from);
    assert.equal(b.facts.token, from);
    for (const key of ["base:ETH", `base:${ZERO}`, `base:${EEEE}`]) assert.equal(onBuild({ [key]: "9999999" }, b).length, 1, `${key} against ${from}`);
  }
  const b = await build(USDC_BASE);
  for (const key of ["base:USDC", `base:${USDC_BASE}`]) assert.equal(onBuild({ [key]: "9999999" }, b).length, 1, key);
});

test("swap and bridge: a coin's symbol is taken on its own chain only", async () => {
  const f = fakeFetch([]);
  const ctx = ctxWith({ fetch: f.fetch });
  for (const [chain, token, coin] of [["base", "POL", "ETH"], ["base", "MATIC", "ETH"], ["polygon", "ETH", "POL or MATIC"]] as const) {
    await assert.rejects(buildSwapPrepare({ chain, sell_token: token, buy_token: WETH, sell_amount: "1", taker: ME }, ctx),
      { message: `swap.prepare: sell_token must be the token's 0x address so its allowance can be read, or ${coin} for the chain's own coin` }, `${token} on ${chain}`);
    await assert.rejects(buildBridgePrepare({ from_chain: chain, to_chain: "arbitrum", from_token: token, to_token: WETH, from_amount: "1", from_address: ME }, ctx),
      { message: `bridge.prepare: from_token must be the token's 0x address so its allowance can be read, or ${coin} for the chain's own coin` }, `${token} on ${chain}`);
  }
  assert.equal(f.calls.length, 0, "refused before a venue was asked");
});

test("cap: SOL is one asset for solana.transfer and solana.swap.prepare", async () => {
  const rpc = {
    async request(method: string) {
      if (method === "getLatestBlockhash") return fixture("solana-rpc.latest-blockhash.devnet.json").result;
      if (method === "getGenesisHash") return "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
      throw new Error(`not stubbed: ${method}`);
    },
  };
  const wallet = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const sent = await buildSolanaTransfer({ chain: "solana-devnet", from: wallet, to: "GwRkq9EBWwcLNbFzYYGSKkgoBYo4grLvCV67dHoEZ4ZB", amount: "1000000" }, ctxWith({ extra: { solanaRpc: () => rpc } }));
  assert.equal(sent.facts.token, "SOL");
  const body = (n: string) => fixture(n).body;
  const fetch = fakeFetch([
    { match: (u) => u.includes("satohub.ai"), body: body("sato-swap-recommend.solana.json") },
    { match: (u) => u.includes("platformFeeBps"), body: body("jupiter-quote-fee.solana.json") },
    { match: (u) => u.includes("/swap/v1/quote"), body: body("jupiter-quote.solana.json") },
    { match: (u) => u.includes("/swap/v1/swap"), body: body("jupiter-swap.solana.json") },
  ]).fetch;
  const swapped = await buildSolanaSwapPrepare({ chain: "solana", input_mint: "SOL", output_mint: USDC_SOL, amount: "100000000", taker: wallet }, ctxWith({ fetch }));
  assert.equal(swapped.facts.token, WSOL);
  for (const [chain, b] of [["solana-devnet", sent], ["solana", swapped]] as const) {
    for (const token of ["SOL", WSOL]) assert.equal(onBuild({ [`${chain}:${token}`]: "999999" }, b).length, 1, `${chain}:${token}`);
  }
});

test("cap: x402.prepare, safe.propose and the adapters", async () => {
  const v2 = fixture("x402-v2-payment-required.json");
  const url = "https://api.example.com/premium-data";
  const paid = await buildX402Prepare({ url, max_amount_base_units: "20000" }, ctxWith({ fetch: fakeFetch([{ match: (u) => u === url, status: 402, body: {}, headers: { "PAYMENT-REQUIRED": v2.header } }]).fetch }));
  assert.equal(String(paid.facts.token).toLowerCase(), USDC_BASE_SEPOLIA.toLowerCase());
  for (const token of ["USDC", USDC_BASE_SEPOLIA]) assert.equal(onBuild({ [`base-sepolia:${token}`]: "1" }, paid).length, 1, token);

  const safe = fixture("safe-info.base-sepolia.json").body;
  const proposed = await buildSafePropose({ chain: "base-sepolia", safe_address: safe.address, signer: safe.owners[1], call: { to: OTHER, value: "1000" } }, ctxWith({ fetch: fakeFetch([{ match: () => true, body: safe }]).fetch }));
  for (const token of ["ETH", ZERO, EEEE]) assert.equal(onBuild({ [`base-sepolia:${token}`]: "999" }, proposed).length, 1, token);

  // Both adapters (GOAT and AgentKit) read the captured transaction with factsFromTx.
  const tx = (chain: string, chain_id: number, to: string, value: string, data = "0x") => ({ kind: "evm_tx", chain, chain_id, from: ME, to, value, data }) as UnsignedEvmTx;
  const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [OTHER, 1000n] });
  for (const [chain, u, tokens] of [
    ["polygon", tx("polygon", 137, OTHER, "1000"), ["POL", "MATIC", ZERO, EEEE, POL_CONTRACT]],
    ["polygon", tx("polygon", 137, POL_CONTRACT, "1000", transfer), ["POL", "MATIC", EEEE]],
    ["bnb", tx("bnb", 56, OTHER, "1000", "0x12345678"), ["BNB", ZERO]],
    ["base", tx("base", 8453, USDC_BASE, "0", transfer), ["USDC", USDC_BASE]],
  ] as const) {
    for (const token of tokens) assert.deepEqual(capped({ [`${chain}:${token}`]: "999" }, chain, factsFromTx(chain, u).token!, factsFromTx(chain, u).token_amount_base_units), ["max_per_trade 999 1000"], `${chain}:${token}`);
  }
});

// ── the one place that decides ───────────────────────────────────────────────

test("assetOf: every EVM chain's own coin is known, and one symbol names one token per chain", () => {
  for (const chain of Object.keys(EVM_CHAIN_IDS)) {
    const symbols = nativeSymbols(chain);
    assert.ok(symbols.includes(NATIVE_SYMBOL[chain as EvmChain]), `${chain}: add its coin to policy/asset.ts`);
    for (const s of [...symbols, ZERO, EEEE]) assert.ok(isNativeSpelling(chain, s) && isNativeAsset(assetOf(`${chain}:${s}`)), `${chain}:${s}`);
  }
  for (const [chain, tokens] of [...Object.entries(STABLECOINS), ...Object.entries(SOLANA_STABLECOINS)]) {
    const symbols = Object.values(tokens).map((t) => t.symbol);
    assert.equal(new Set(symbols).size, symbols.length, chain);
    for (const [address, t] of Object.entries(tokens)) {
      assert.equal(assetOf(`${chain}:${t.symbol}`), assetOf(`${chain}:${address}`));
      assert.ok(!isNativeAsset(assetOf(`${chain}:${address}`)));
    }
  }
  // Polygon's coin contract is the coin for a cap, but a token contract to an action that reads an allowance.
  assert.ok(isNativeAsset(assetOf(`polygon:${POL_CONTRACT}`)) && !isNativeSpelling("polygon", POL_CONTRACT));
  for (const odd of ["", ":", "ETH", "base", "constructor:ETH", "__proto__:ETH", "base:", `nochain:${EEEE}`]) assert.ok(!isNativeAsset(assetOf(odd)), odd);
});

test("assetOf: two entries that the checks took for one before are still one", () => {
  // The pre-flight lower-cased both, the compilers upper-cased the native symbols.
  const chars = [..."basepolygonETHMATICeth0x:Kkſıİß"];
  const text = fc.oneof(fc.constantFrom("base:ETH", "polygon:MATIC", "bsc:BNB", "arbitrum:ETH", `base:${USDC_BASE}`, "solana:SOL", `solana:${WSOL}`), fc.array(fc.constantFrom(...chars), { maxLength: 12 }).map((a) => a.join("")));
  fc.assert(fc.property(text, fc.func(fc.nat(2)), (s, how) => {
    const other = [...s].map((c, i) => [c, c.toLowerCase(), c.toUpperCase()][how(i)]).join("");
    if (other.toLowerCase() === s.toLowerCase()) assert.equal(assetOf(other), assetOf(s));
  }), { numRuns: 5_000 });
  for (const [chain, symbol] of Object.entries(NATIVE_SYMBOL)) for (const s of [symbol, symbol.toLowerCase()]) assert.ok(isNativeSpelling(chain, s));
  assert.ok(isNativeSpelling("polygon", "matıc"), "a dotless i upper-cases to the same symbol");
});

// ── the signer policies ──────────────────────────────────────────────────────

const file = (p: Record<string, unknown>) => {
  const r = parsePolicyFile({ schema: "sato.policy/v1", network: "mainnet", ...p });
  if (!r.ok) throw new Error(r.error);
  return r.policy;
};
const privy = (p: SatoPolicy) => compilePrivyPolicy(p, { address: ME });
const turnkey = (p: SatoPolicy) => compileTurnkeyPolicy(p, { address: ME });
const cdp = (p: SatoPolicy) => compileCdpPolicy(p, { address: ME });
const why = (r: { not_compiled: Array<{ field: string; reason: string }> }, field = "max_per_trade") => r.not_compiled.filter((x) => x.field === field).map((x) => x.reason).join(" ");

test("compilers: every spelling of a chain's own coin compiles as the native cap, and the smallest decides", () => {
  for (const [chain, id, spellings] of [["base", 8453, ["ETH", ZERO, EEEE]], ["polygon", 137, ["POL", "MATIC", ZERO, EEEE, POL_CONTRACT]], ["bnb", 56, ["BNB", ZERO, EEEE]]] as const) {
    for (const a of spellings) {
      for (const max_per_trade of [{ [`${chain}:${a}`]: "7" }, ...spellings.filter((b) => b !== a).map((b) => ({ [`${chain}:${a}`]: "7", [`${chain}:${b}`]: "900" }))]) {
        const p = file({ allow_chains: [chain], max_per_trade });
        const at = JSON.stringify(max_per_trade);
        const allow = privy(p).document.rules.filter((r) => r.action === "ALLOW");
        assert.ok(allow.length > 0 && allow.every((r) => r.conditions.some((c) => c.field === "value" && c.value === "7")), at);
        assert.match(turnkey(p).document.policies.find((r) => r.effect === "EFFECT_ALLOW")!.condition, /eth\.tx\.value <= 7$/, at);
        assert.ok(turnkey(p).document.policies[0]!.condition.includes(`chain_id == ${id}`));
        if (chain !== "bnb") assert.deepEqual(cdp(p).document.rules.flatMap((r) => r.criteria.filter((c) => c.type === "ethValue")), [{ type: "ethValue", ethValue: "7", operator: "<=" }], at);
        assert.doesNotMatch(why(cdp(p)), /not compiled/, `${at}: a native cap is not reported as left out`);
      }
    }
  }
});

test("compilers: a symbol the kit holds an address for compiles as that token's cap; any other is reported", () => {
  const p = file({ allow_chains: ["base", "bnb"], max_per_trade: { "base:USDC": "9", "base:MADEUP": "1", "bnb:USDT": "1" } });
  assert.deepEqual(privy(p).document.rules.filter((r) => r.action === "DENY").map((r) => r.conditions.map((c) => c.value)), Array(2).fill(["8453", USDC_BASE.toLowerCase(), "0x9"]));
  assert.equal(turnkey(p).document.policies.filter((r) => r.effect === "EFFECT_DENY").length, 1);
  for (const r of [privy(p), turnkey(p), cdp(p)]) {
    assert.match(why(r), /not compiled: base:MADEUP, bnb:USDT\./);
    assert.doesNotMatch(why(r), /needs the token's 0x address/, "an address does not help with Coinbase");
  }
  assert.match(why(cdp(p)), new RegExp(`token caps not compiled: base:${USDC_BASE.toLowerCase()}\\.`));
  // The symbol and the address in one file: one rule, the smaller cap.
  const both = file({ allow_chains: ["base"], max_per_trade: { "base:USDC": "9", [`base:${USDC_BASE}`]: "8" } });
  assert.deepEqual(privy(both).document.rules.filter((r) => r.action === "DENY").map((r) => r.conditions.at(-1)!.value), ["0x8", "0x8"]);
});

test("privy: every rule name has at most 50 characters, no two are the same, and a second compile gives the same names", () => {
  const tokens = [USDC_BASE, OTHER, ...Array.from({ length: 12 }, (_, i) => `0x55555555${String(i).padStart(32, "0")}`)]; // 13 start alike
  const chains = Object.keys(EVM_CHAIN_IDS);
  for (const scope of [...chains.map((c) => [c]), chains, []]) {
    const p = file({
      allow_chains: scope, allow_contracts: (scope.length ? scope : chains).map((c) => `${c}:${OTHER}`),
      max_per_trade: Object.fromEntries((scope.length ? scope : chains).flatMap((c) => tokens.map((t) => [`${c}:${t}`, "5"]))),
    });
    const names = privy(p).document.rules.map((r) => r.name);
    const caps = privy(p).document.rules.filter((r) => r.action === "DENY");
    assert.equal(caps.length, (scope.length || chains.length - 1) * tokens.length * 2, "a rule for every token and method");
    for (const n of names) assert.ok(n.length >= 1 && n.length <= 50, `${n}: ${n.length}`);
    assert.equal(new Set(names).size, names.length, names.join());
    assert.deepEqual(privy(p).document.rules.map((r) => r.name), names);
  }
});

test("privy: no note says its address comparison is case-sensitive, because for EVM addresses it is not", () => {
  for (const p of [file({ allow_contracts: [`base:${OTHER}`] }), file({ max_per_trade: { [`base:${USDC_BASE}`]: "5" } })]) {
    assert.doesNotMatch(JSON.stringify(privy(p).not_compiled), /case-sensitive/);
  }
});
