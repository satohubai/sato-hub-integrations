// Offline, deterministic checks on the channel drafts. No network: every fetch
// and RPC client here is a local fake fed with recorded fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePolicyFile } from "@satohub/kit";
import { toClawhub, SOURCE, TARGET } from "../skills/build-clawhub-skill.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const repo = join(root, "..");
const build = join(root, ".test-build");
const kitPkg = JSON.parse(readFileSync(join(repo, "packages", "kit", "package.json"), "utf8"));
const fixture = (name) => JSON.parse(readFileSync(join(repo, "packages", "kit", "test", "fixtures", name), "utf8"));

const NOW = Date.parse("2026-09-26T12:00:00.000Z");
const clock = () => NOW;

function files(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".test-build") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(p, out);
    else out.push(p);
  }
  return out;
}

// ── voice ────────────────────────────────────────────────────────────────────

test("no banned wording anywhere in channels/", () => {
  const banned = /\b(safe|safely|safety|secure|security|best|fee-free|guarantee[ds]?|risk-free|audited|trusted)\b/i;
  const hits = [];
  for (const f of files(root)) {
    if (f === fileURLToPath(import.meta.url)) continue;
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (banned.test(line)) hits.push(`${relative(root, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);
});

test("no floating @latest for our own package", () => {
  const hits = files(root).filter((f) => /@satohub\/kit@latest/.test(readFileSync(f, "utf8")));
  assert.deepEqual(hits.map((f) => relative(root, f)), []);
});

// ── policies ─────────────────────────────────────────────────────────────────

test("every policy.json is a valid sato.policy/v1, refuses unknowns and is not mainnet", () => {
  const policies = files(root).filter((f) => f.endsWith("policy.json"));
  assert.ok(policies.length >= 3);
  for (const f of policies) {
    const parsed = parsePolicyFile(JSON.parse(readFileSync(f, "utf8")));
    assert.ok(parsed.ok, `${relative(root, f)}: ${parsed.error}`);
    assert.equal(parsed.policy.unknown_verdict, "refuse", relative(root, f));
    assert.notEqual(parsed.policy.network, "mainnet", relative(root, f));
  }
});

// ── Base MCP plugin spec ─────────────────────────────────────────────────────

function frontmatter(md) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(md);
  assert.ok(m, "frontmatter");
  return m[1];
}

test("Base MCP plugin: required frontmatter, cli-only flags, pinned kit version", () => {
  const md = readFileSync(join(root, "base-mcp", "sato-kit.md"), "utf8");
  const fm = frontmatter(md);
  for (const k of ["title", "description", "tags", "name", "version", "integration", "chains"]) {
    assert.match(fm, new RegExp(`^${k}:`, "m"), `missing ${k}`);
  }
  assert.match(fm, /^integration: cli-only$/m);
  assert.match(fm, /^  shell: required$/m);
  assert.match(fm, /^  externalMcp: null$/m);
  assert.match(fm, /^auth: none$/m);
  const risk = /^risk: \[(.*)\]$/m.exec(fm)?.[1].split(",").map((s) => s.trim());
  assert.ok(risk?.includes("local-exec"), "cliPackage needs the local-exec risk tag");
  const cli = /^  cliPackage: "(.+)"$/m.exec(fm)?.[1];
  assert.equal(cli, `npx -y @satohub/kit@${kitPkg.version}`);
  const chains = /^chains: \[(.*)\]$/m.exec(fm)?.[1].split(",").map((s) => s.trim());
  const supported = ["arbitrum", "avalanche", "base", "base-sepolia", "bsc", "ethereum", "optimism", "polygon"];
  for (const c of chains ?? []) assert.ok(supported.includes(c), c);
  // every CLI invocation in the body uses the same pin
  for (const m of md.matchAll(/@satohub\/kit@([0-9A-Za-z.\-]+)/g)) assert.equal(m[1], kitPkg.version);
});

test("Base MCP plugin: canonical sections in canonical order", () => {
  const md = readFileSync(join(root, "base-mcp", "sato-kit.md"), "utf8");
  const body = md.slice(md.indexOf("\n---\n", 4) + 5);
  const firstNonHeading = body.split("\n").find((l) => l.trim() && !l.startsWith("# "));
  assert.equal(firstNonHeading, "> [!IMPORTANT]");
  const h2 = [...body.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(h2, [
    "Overview",
    "Installation",
    "Surface Routing",
    "Commands",
    "Orchestration",
    "Submission",
    "Example Prompts",
    "Risks & Warnings",
    "Notes",
  ]);
  assert.match(body, /Target tool: \*\*`send_calls`\*\*/);
});

test("Base MCP plugin: checks for the user's own mainnet policy file before prepare and before send_calls", () => {
  const md = readFileSync(join(root, "base-mcp", "sato-kit.md"), "utf8");
  const between = (from, to) => md.slice(md.indexOf(from), md.indexOf(to, md.indexOf(from) + from.length));

  // The default policy (`fork`) prepares a Base swap with Base's own chain id, so no text may say otherwise.
  assert.doesNotMatch(md, /refuses every mainnet request/);
  const install = between("## Installation", "## Surface Routing");
  assert.match(install, /network `fork`/);
  assert.match(install, /8453/);
  assert.match(install, /must not write or edit/);

  // Orchestration: the policy step comes before the first prepare, reads doctor, and stops.
  const swap = between("### Swap", "### Read").split("\n").filter((l) => /^\d+\. /.test(l));
  const policyStep = swap.findIndex((l) => l.includes("doctor --json"));
  const prepareStep = swap.findIndex((l) => l.includes("prepare swap.prepare"));
  assert.ok(policyStep >= 0 && policyStep < prepareStep, "policy step before prepare");
  assert.match(swap[policyStep], /`policy\.source` is `file`/);
  assert.match(swap[policyStep], /`network` is `mainnet`/);
  assert.match(swap[policyStep], /stop/);
  swap.forEach((l, i) => assert.ok(l.startsWith(`${i + 1}. `), l));

  const submission = between("## Submission", "## Example Prompts");
  assert.match(submission, /never submit an intent prepared without a policy file whose `network` is `mainnet`/i);
});

// ── skills ───────────────────────────────────────────────────────────────────

test("ClawHub SKILL.md is the kit skill with ClawHub's two frontmatter changes, and is current", () => {
  const src = readFileSync(SOURCE, "utf8");
  const have = readFileSync(TARGET, "utf8");
  assert.equal(have, toClawhub(src), "run node channels/skills/build-clawhub-skill.mjs");
  const fm = frontmatter(have);
  assert.doesNotMatch(fm, /^license:/m);
  assert.match(fm, new RegExp(`^version: ${kitPkg.version.replace(/\./g, "\\.")}$`, "m"));
  assert.match(fm, /^name: sato-kit$/m);
  assert.equal(have.slice(have.indexOf("\n---\n", 4)), src.slice(src.indexOf("\n---\n", 4)), "body must be byte-identical");
});

// ── Scaffold-ETH extension ───────────────────────────────────────────────────

const ext = join(root, "scaffold-eth-extension", "extension");

test("Scaffold-ETH extension: create-eth layout", () => {
  for (const p of [
    "README.md.args.mjs",
    "AGENTS.md.args.mjs",
    "packages/nextjs/package.json",
    "packages/nextjs/policy.json",
    "packages/nextjs/app/sato-swap/page.tsx",
    "packages/nextjs/app/api/sato/prepare/route.ts",
    "packages/nextjs/hooks/sato/useGuardedSwap.ts",
    "packages/nextjs/components/Header.tsx.args.mjs",
  ]) {
    assert.ok(statSync(join(ext, p)).isFile(), p);
  }
  const pkg = JSON.parse(readFileSync(join(ext, "packages/nextjs/package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg), ["dependencies"], "an extension package.json adds dependencies only");
  assert.equal(pkg.dependencies["@satohub/kit"], kitPkg.version);
  // browser code never imports the kit's runtime (only types)
  for (const p of ["packages/nextjs/hooks/sato/useGuardedSwap.ts", "packages/nextjs/utils/sato/walletTx.ts", "packages/nextjs/app/sato-swap/page.tsx"]) {
    const src = readFileSync(join(ext, p), "utf8");
    assert.doesNotMatch(src, /^import \{[^}]*\} from "@satohub\/kit/m, `${p} imports kit runtime`);
    assert.doesNotMatch(src, /utils\/sato\/guardedSwap"/, `${p} imports the server module`);
  }
});

function preparedIntent(over = {}) {
  return {
    intent_id: "si_" + "A".repeat(43),
    action: "swap.prepare",
    expires_at: new Date(NOW + 60_000).toISOString(),
    summary: "Swap 10 USDC for WETH on base via lifi.",
    policy: { ok: true, refusals: [] },
    simulation: { ok: true, method: "eth_call", block: "1", gas_estimate: "21000", error: null, as_of: new Date(NOW).toISOString() },
    fee_disclosure: null,
    unsigned: { kind: "evm_tx", chain: "base", chain_id: 8453, from: null, to: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae", data: "0xabcdef", value: "0" },
    ...over,
  };
}

test("walletTxFor: only a passed, simulated, unexpired EVM intent becomes a wallet request", async () => {
  const { walletTxFor } = await import(join(build, "scaffold-eth-extension/extension/packages/nextjs/utils/sato/walletTx.js"));
  const ok = walletTxFor(preparedIntent(), "mainnet", NOW);
  assert.deepEqual(ok, { tx: { to: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae", data: "0xabcdef", value: 0n, chainId: 8453 } });
  for (const network of ["mainnet", "fork"]) {
    assert.ok("blocked" in walletTxFor(preparedIntent({ policy: { ok: false, refusals: [{ rule: "max_usd_per_trade", limit: "25", observed: "500", message: "" }] } }), network, NOW));
    assert.ok("blocked" in walletTxFor(preparedIntent({ simulation: null }), network, NOW));
    assert.ok("blocked" in walletTxFor(preparedIntent({ simulation: { ...preparedIntent().simulation, ok: false, error: "revert" } }), network, NOW));
    assert.ok("blocked" in walletTxFor(preparedIntent({ expires_at: new Date(NOW - 1).toISOString() }), network, NOW));
    assert.ok("blocked" in walletTxFor(preparedIntent({ unsigned: { kind: "x402_payment", network: "base", resource: "x", pay_to: "0x", asset: "0x", amount: "1" } }), network, NOW));
  }
});

test("walletTxFor: the policy's network decides the chain id, and no network means no wallet request", async () => {
  const { walletTxFor } = await import(join(build, "scaffold-eth-extension/extension/packages/nextjs/utils/sato/walletTx.js"));
  const on = (chain, chain_id) => preparedIntent({ unsigned: { ...preparedIntent().unsigned, chain, chain_id } });

  // fork: the local node's id, never the real chain's, whichever chain was forked.
  for (const i of [on("base", 8453), on("ethereum", 1), on("base-sepolia", 84532)]) {
    assert.equal(walletTxFor(i, "fork", NOW).tx?.chainId, 31337);
  }
  // testnet: test chains only. The pinned kit does not refuse a mainnet chain here itself.
  assert.equal(walletTxFor(on("base-sepolia", 84532), "testnet", NOW).tx?.chainId, 84532);
  for (const i of [on("base", 8453), on("ethereum", 1), on("base-sepolia", 8453), on("somechain", 424242)]) {
    assert.match(walletTxFor(i, "testnet", NOW).blocked ?? "", /testnet/);
  }
  // missing or unknown: blocked.
  for (const network of [undefined, null, "", "Mainnet", "devnet", "toString"]) {
    assert.match(walletTxFor(preparedIntent(), network, NOW).blocked ?? "", /network/, String(network));
  }
  // wagmi skips its wallet-chain check when the chain id is undefined or 0, so neither may get through.
  for (const id of [undefined, null, 0, -1, 1.5, "8453", NaN]) {
    assert.ok("blocked" in walletTxFor(on("base", id), "mainnet", NOW), String(id));
  }
});

test("Scaffold-ETH extension: the hook and the page send only what walletTxFor returned for the server's network", () => {
  const hook = readFileSync(join(ext, "packages/nextjs/hooks/sato/useGuardedSwap.ts"), "utf8");
  assert.deepEqual(hook.match(/sendTransactionAsync\([^)]*\)/g), ["sendTransactionAsync(w.tx)"]);
  assert.match(hook, /walletTxFor\(intent, network\)/);
  const page = readFileSync(join(ext, "packages/nextjs/app/sato-swap/page.tsx"), "utf8");
  assert.match(page, /walletTxFor\(intent, network\)/);
  assert.match(page, /send\(intent, network\)/);
  assert.doesNotMatch(page, /sendTransaction/);
});

test("Scaffold-ETH extension docs: the local fork runs on chain id 31337", async () => {
  const { extraContents } = await import(join(ext, "README.md.args.mjs"));
  assert.match(extraContents, /anvil --fork-url <your Base RPC URL> --chain-id 31337 --port 8545/);
  const { extraSections } = await import(join(ext, "AGENTS.md.args.mjs"));
  for (const md of [extraContents, extraSections]) {
    assert.match(md, /31337/);
    assert.doesNotMatch(md, /keeping Base's chain id|does not keep (your|the) wallet off mainnet/);
  }
});

function fakeClient(impl) {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      return async (...a) => {
        const f = impl[prop];
        if (typeof f !== "function") throw new Error(`fake client: ${String(prop)} not stubbed`);
        return f(...a);
      };
    },
  });
}

const lifiFetch = async () => new Response(JSON.stringify(fixture("lifi-quote.base.json")), { status: 200, headers: { "content-type": "application/json" } });
const SWAP = {
  chain: "base",
  sell_token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  buy_token: "0x4200000000000000000000000000000000000006",
  sell_amount: "10000000",
  taker: "0x000000000000000000000000000000000000dEaD",
  venue: "lifi",
};

test("prepareGuardedSwap (fixtures): under fork a passing swap goes to chain 31337, not 8453; a failed simulation goes nowhere", async () => {
  const { buildGuardedSwapKit, prepareGuardedSwap, walletTxFor } = await import(join(build, "scaffold-eth-extension/extension/packages/nextjs/utils/sato/guardedSwap.js"));
  const policy = JSON.parse(readFileSync(join(ext, "packages/nextjs/policy.json"), "utf8"));
  const good = fakeClient({ readContract: async () => 10n ** 30n, getBlockNumber: async () => 1n, call: async () => ({ data: "0x" }), estimateGas: async () => 200000n });
  const kitOk = buildGuardedSwapKit({ policy, fetch: lifiFetch, clock, makeClient: () => good });
  const r = await prepareGuardedSwap(kitOk, SWAP);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.intent.policy.ok, true, JSON.stringify(r.intent.policy));
  assert.equal(r.network, "fork");
  assert.equal(r.intent.unsigned.chain_id, 8453, "the kit's payload keeps the real chain id");
  assert.equal(walletTxFor(r.intent, r.network, NOW).tx?.chainId, 31337);

  const live = await prepareGuardedSwap(buildGuardedSwapKit({ policy: { ...policy, network: "mainnet" }, rpcUrl: () => "http://rpc.invalid", fetch: lifiFetch, clock, makeClient: () => good }), SWAP);
  assert.equal(live.network, "mainnet");
  assert.equal(walletTxFor(live.intent, live.network, NOW).tx?.chainId, 8453);

  const reverting = fakeClient({ readContract: async () => 10n ** 30n, getBlockNumber: async () => 1n, call: async () => { throw new Error("execution reverted"); }, estimateGas: async () => 200000n });
  const kitBad = buildGuardedSwapKit({ policy, fetch: lifiFetch, clock, makeClient: () => reverting });
  const r2 = await prepareGuardedSwap(kitBad, SWAP);
  assert.equal(r2.ok, true);
  assert.equal(r2.intent.policy.ok, false);
  assert.ok(r2.intent.policy.refusals.some((x) => x.rule.startsWith("simulation")), JSON.stringify(r2.intent.policy.refusals));
  assert.ok("blocked" in walletTxFor(r2.intent, r2.network, NOW));
});

test("prepareGuardedSwap (fixtures): the per-trade cap refuses and names the rule", async () => {
  const { buildGuardedSwapKit, prepareGuardedSwap } = await import(join(build, "scaffold-eth-extension/extension/packages/nextjs/utils/sato/guardedSwap.js"));
  const policy = { ...JSON.parse(readFileSync(join(ext, "packages/nextjs/policy.json"), "utf8")), max_usd_per_trade: 5 };
  const good = fakeClient({ readContract: async () => 10n ** 30n, getBlockNumber: async () => 1n, call: async () => ({ data: "0x" }), estimateGas: async () => 200000n });
  const r = await prepareGuardedSwap(buildGuardedSwapKit({ policy, fetch: lifiFetch, clock, makeClient: () => good }), SWAP);
  assert.equal(r.ok, true);
  const cap = r.intent.policy.refusals.find((x) => x.rule === "max_usd_per_trade");
  assert.ok(cap, JSON.stringify(r.intent.policy.refusals));
  assert.equal(cap.limit, "5");
});

// ── Cloudflare Agents x402 ───────────────────────────────────────────────────

const X402 = fixture("x402-v2-payment-required.json");
const x402Fetch = async () => new Response(JSON.stringify({}), { status: 402, headers: { "payment-required": X402.header, "content-type": "application/json" } });
const cfPolicy = () => JSON.parse(readFileSync(join(root, "cloudflare-agents-x402", "src", "policy.json"), "utf8"));
const URL402 = "https://api.example.com/premium-data";

test("x402 pre-flight: inside the budget it approves exactly one requirement", async () => {
  const { buildX402Kit, preflightPayment, onlyApprovedRequirement } = await import(join(build, "cloudflare-agents-x402/src/guard.js"));
  const pre = await preflightPayment(buildX402Kit({ policy: cfPolicy(), fetch: x402Fetch, clock }), { url: URL402, maxAmountBaseUnits: "100000" });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  const req = X402.decoded.accepts[0];
  assert.equal(pre.approved.pay_to.toLowerCase(), req.payTo.toLowerCase());
  assert.equal(pre.approved.amount, req.amount);

  const keep = onlyApprovedRequirement(pre.approved);
  assert.deepEqual(keep(2, [req]), [req]);
  assert.deepEqual(keep(2, [{ ...req, payTo: "0x0000000000000000000000000000000000000001" }]), []);
  assert.deepEqual(keep(2, [{ ...req, amount: "10001" }]), []);
  assert.deepEqual(keep(2, [{ ...req, network: "eip155:8453" }]), []);
  assert.deepEqual(keep(2, [{ ...req, asset: "0x0000000000000000000000000000000000000002" }]), []);
});

test("x402 pre-flight: over the budget or over the USD cap, nothing is approved and the rules are named", async () => {
  const { buildX402Kit, preflightPayment } = await import(join(build, "cloudflare-agents-x402/src/guard.js"));
  const low = await preflightPayment(buildX402Kit({ policy: cfPolicy(), fetch: x402Fetch, clock }), { url: URL402, maxAmountBaseUnits: "5000" });
  assert.equal(low.ok, false);

  const capped = await preflightPayment(buildX402Kit({ policy: { ...cfPolicy(), max_usd_per_trade: 0.005 }, fetch: x402Fetch, clock }), { url: URL402, maxAmountBaseUnits: "100000" });
  assert.equal(capped.ok, false);
  assert.ok(capped.refusals.some((r) => r.rule === "max_usd_per_trade"), JSON.stringify(capped));
});

test("x402 pre-flight: a Base payment is refused unless the policy's network is mainnet, even with base allowed", async () => {
  const { buildX402Kit, preflightPayment } = await import(join(build, "cloudflare-agents-x402/src/guard.js"));
  const onBase = async () => new Response(JSON.stringify(fixture("x402-v1-body.json")), { status: 402, headers: { "content-type": "application/json" } });
  const pay = (policy) => preflightPayment(buildX402Kit({ policy, fetch: onBase, clock }), { url: URL402, maxAmountBaseUnits: "50000" });
  const { network: _shipped, ...noNetwork } = { ...cfPolicy(), allow_chains: ["base"] };
  for (const policy of [noNetwork, { ...noNetwork, network: "fork" }, { ...noNetwork, network: "testnet" }]) {
    const pre = await pay(policy);
    assert.equal(pre.ok, false, JSON.stringify(policy));
    assert.deepEqual(pre.refusals.map((r) => r.rule), ["network_mainnet_not_enabled"]);
  }
  assert.equal((await pay({ ...noNetwork, network: "mainnet" })).ok, true);
  // No policy at all is an error, not a default.
  assert.throws(() => buildX402Kit({ policy: undefined }), /schema must be/);

  // The pinned release does not have that rule on this path, and the README has to say so.
  const readme = readFileSync(join(root, "cloudflare-agents-x402", "README.md"), "utf8").replace(/\s+/g, " ");
  assert.match(readme, new RegExp(`pinned \`@satohub/kit\` ${kitPkg.version.replace(/\./g, "\\.")}`));
  assert.match(readme, /network_mainnet_not_enabled/);
});

// ── AgentKit example ─────────────────────────────────────────────────────────

test("AgentKit example: walletProviderSigner refuses a chain mismatch and passes the exact tx", async () => {
  const { walletProviderSigner } = await import(join(build, "agentkit-example/typescript/examples/langchain-sato-kit-chatbot/sato.js"));
  const sent = [];
  const wp = {
    getAddress: () => "0x000000000000000000000000000000000000dEaD",
    getNetwork: () => ({ protocolFamily: "evm", networkId: "base-sepolia", chainId: "84532" }),
    sendTransaction: async (tx) => { sent.push(tx); return "0x" + "ab".repeat(32); },
    signTypedData: async () => "0x",
  };
  const s = walletProviderSigner(wp);
  const tx = { kind: "evm_tx", chain: "base", chain_id: 8453, from: null, to: "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae", data: "0xabcdef", value: "7" };
  await assert.rejects(() => s.sendTransaction(tx), /chain id 8453/);
  assert.equal(sent.length, 0);
  const out = await s.sendTransaction({ ...tx, chain: "base-sepolia", chain_id: 84532 });
  assert.equal(out.tx_hash, "0x" + "ab".repeat(32));
  assert.deepEqual(sent, [{ to: tx.to, data: tx.data, value: 7n }]);
});

test("AgentKit example: the intent secret comes from SATO_INTENT_SECRET, and an error names it without its value", async () => {
  const { INTENT_SECRET_ENV, intentSecret } = await import(join(build, "agentkit-example/typescript/examples/langchain-sato-kit-chatbot/sato.js"));
  assert.equal(INTENT_SECRET_ENV, "SATO_INTENT_SECRET");
  assert.throws(() => intentSecret({}), /SATO_INTENT_SECRET must be set/);
  const bad = "ab".repeat(31) + "zz";
  assert.throws(() => intentSecret({ SATO_INTENT_SECRET: bad }), (e) => /SATO_INTENT_SECRET/.test(e.message) && !e.message.includes(bad));
  assert.deepEqual(intentSecret({ SATO_INTENT_SECRET: "ab".repeat(32) }), new Uint8Array(32).fill(0xab));
});

test("AgentKit example: an intent prepared before a restart executes after it, once, from the files", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const satoDir = mkdtempSync(join(tmpdir(), "sato-agentkit-example-"));
  const before = process.env.SATO_INTENT_SECRET;
  process.env.SATO_INTENT_SECRET = "11".repeat(32); // test value, no authority
  t.after(() => {
    if (before === undefined) delete process.env.SATO_INTENT_SECRET;
    else process.env.SATO_INTENT_SECRET = before;
    rmSync(satoDir, { recursive: true, force: true });
  });
  // The RPC is a fake behind fetch: every call answers one 32-byte word.
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const req = JSON.parse(init.body);
    const answer = (r) => ({ jsonrpc: "2.0", id: r.id, result: r.method === "eth_call" ? "0x" + "1".padStart(64, "0") : "0x5208" });
    return new Response(JSON.stringify(Array.isArray(req) ? req.map(answer) : answer(req)), { headers: { "content-type": "application/json" } });
  });
  const { createSatoKit } = await import(join(build, "agentkit-example/typescript/examples/langchain-sato-kit-chatbot/sato.js"));
  const owner = "0x000000000000000000000000000000000000dEaD";
  const sent = [];
  const start = () => createSatoKit({
    walletProvider: {
      getAddress: () => owner,
      getNetwork: () => ({ protocolFamily: "evm", networkId: "base-sepolia", chainId: "84532" }),
      sendTransaction: async (tx) => { sent.push(tx); return "0x" + "ab".repeat(32); },
      signTypedData: async () => "0x",
    },
    policy: JSON.parse(readFileSync(join(root, "agentkit-example/typescript/examples/langchain-sato-kit-chatbot/policy.json"), "utf8")),
    rpcUrl: () => "http://rpc.invalid",
    approve: async () => true,
    satoDir,
  });
  const intent = await start().prepare("token.approvals.revoke", {
    chain: "base-sepolia", owner,
    token: "0x1111111111111111111111111111111111111111",
    spender: "0x2222222222222222222222222222222222222222",
  });
  assert.equal(intent.policy.ok, true, JSON.stringify(intent.policy));
  const receipt = await start().execute({ intent_id: intent.intent_id });
  assert.equal(receipt.status, "executed");
  assert.equal(sent.length, 1);
  await assert.rejects(() => start().execute({ intent_id: intent.intent_id }), /already/);
  assert.equal(sent.length, 1);
});

test("AgentKit example: layout mirrors typescript/examples/langchain-cdp-chatbot", () => {
  const dir = join(root, "agentkit-example", "typescript", "examples", "langchain-sato-kit-chatbot");
  for (const f of [".env-local", ".eslintrc.json", ".prettierignore", ".prettierrc", "README.md", "chatbot.ts", "package.json", "tsconfig.json", "policy.json", "sato.ts"]) {
    assert.ok(statSync(join(dir, f)).isFile(), f);
  }
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.dependencies["@coinbase/agentkit"], "workspace:*");
  assert.equal(pkg.dependencies["@satohub/kit"], kitPkg.version);
  assert.match(readFileSync(join(dir, "README.md"), "utf8"), /## What it does NOT do/);
});
