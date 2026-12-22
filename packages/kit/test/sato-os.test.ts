// The Sato OS hand-off against an in-test fake Sato OS built from the real
// route shapes (sato_os/app/api/os/agents/attach + /api/os/mcp). Offline;
// the server listens on 127.0.0.1:0 and is closed after the suite.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage } from "node:http";
import { mkdtemp, readFile, rename, stat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { attachToSatoOs, proposeIntent, readSatoOsConfig, proposalArguments, SatoOsError, SATO_OS_PROPOSAL_TOOL } from "../src/sato-os/index.js";
import type { KitPreparedIntent } from "../src/types.js";
import { KIT_USER_AGENT } from "../src/version.js";
import { createKit } from "../src/kit.js";
import { memoryIntentStore } from "../src/intent/index.js";
import { memoryReceiptLog } from "../src/receipts/index.js";
import { SignerNotSentError } from "../src/signers/shared.js";
import type { IntentStore, PrepareAction, Signer } from "../src/types.js";
import { SECRET, T0, okSim, policy, rpc, sendAction } from "./kit-fixtures.js";
import { MAINNET, PAY, payKit, plain, prep } from "./request-fixtures.js";
import { STORE_KINDS, TTL_MS, inTemp, spendKit, spentToday, stubSigner, thrown } from "./spend-fixtures.js";
import type { Stores } from "./spend-fixtures.js";

const TOKEN = "sato_os_testtoken_0123456789abcdef";
type Seen = { path: string; headers: IncomingMessage["headers"]; body: any };
const seen: Seen[] = [];
let server: Server;
let base = "";

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ path: req.url ?? "", headers: req.headers, body });
      const send = (status: number, obj: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/api/os/agents/attach" && req.method === "POST") {
        if (String(body.goal ?? "").trim().length < 12) return send(400, { ok: false, error: "Describe what the agent does (12+ characters).", fields: { goal: "x" } });
        return send(201, {
          ok: true,
          data: {
            agent: { id: "agt-1", slug: "demo", open_at: "/os/agents/agt-1" },
            wallets: [],
            passportImported: false,
            apiToken: body.issueToken === true ? TOKEN : null,
            mcpEndpoint: "/api/os/mcp",
          },
        });
      }
      if (req.url === "/api/os/mcp" && req.method === "POST") {
        if (req.headers.authorization !== `Bearer ${TOKEN}`) {
          return send(401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Invalid, revoked, or expired API token." } });
        }
        if (body.method !== "tools/call" || body.params?.name !== SATO_OS_PROPOSAL_TOOL) {
          return send(200, { jsonrpc: "2.0", id: body.id, error: { code: -32602, message: `Unknown tool: ${body.params?.name}` } });
        }
        const a = body.params.arguments;
        for (const k of ["intentType", "chain", "humanSummary", "agentReason"]) {
          if (!a[k]) return send(200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "{}" }], structuredContent: { error: `${k} is required.` } } });
        }
        const out = { intentId: "int-42", approvalId: "apr-7", policy: { ok: true }, status: "pending_approval", tier: "APPROVAL", tier_note: "Waits in the human approval queue." };
        return send(200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out } });
      }
      send(404, { ok: false, error: "not found" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const NOW = Date.parse("2026-09-28T12:00:00Z");
/** A Base intent prepared under a mainnet policy, which is what a hand-off to a live Sato OS carries. */
function intent(over: Partial<KitPreparedIntent> = {}): KitPreparedIntent {
  return {
    intent_id: "sha256:abc",
    action: "sato.swap",
    expires_at: "2026-09-28T12:10:00Z",
    summary: "Swap 5 USDC for WETH on Base via venue X.",
    policy: { ok: true, refusals: [] },
    simulation: { ok: true, method: "eth_call", block: "123", gas_estimate: "150000", error: null, as_of: "2026-09-28T12:00:00Z" },
    fee_disclosure: { venue: "x", fee_bps: 0, fee_recipient: null, statement: "no fee", direct_quote_available: true },
    unsigned: { kind: "evm_tx", chain: "base", chain_id: 8453, from: null, to: "0x0000000000000000000000000000000000000001", data: "0xdeadbeef", value: "0" },
    policy_network: "mainnet",
    ...over,
  };
}

test("attach: real body shape, token persisted 0600 + gitignored, never returned", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "satoos-")), ".sato");
  const r = await attachToSatoOs({ baseUrl: base + "/", name: "demo", goal: "Swaps small amounts on Base", walletAddresses: ["0x0000000000000000000000000000000000000002"], chains: ["base"], dir, clock: () => NOW });
  assert.equal(r.agent_id, "agt-1");
  assert.ok(!JSON.stringify(r).includes(TOKEN), "token must not be in the result");
  const req = seen.at(-1)!;
  assert.equal(req.path, "/api/os/agents/attach");
  assert.equal(req.body.issueToken, true);
  assert.deepEqual(req.body.chains, ["base"]);
  assert.equal(req.headers["user-agent"], KIT_USER_AGENT);
  const st = await stat(join(dir, "sato-os.json"));
  assert.equal(st.mode & 0o777, 0o600);
  assert.match(await readFile(join(dir, ".gitignore"), "utf8"), /^sato-os\.json$/m);
  const cfg = await readSatoOsConfig(dir);
  assert.equal(cfg.token, TOKEN);
  assert.equal(cfg.base_url, base);
  await assert.rejects(attachToSatoOs({ baseUrl: base, name: "demo", goal: "Swaps small amounts on Base", walletAddresses: ["0x0000000000000000000000000000000000000002"], chains: ["base"], dir }), (e: unknown) => e instanceof SatoOsError && e.code === "config");
});

test("attach: a Sato OS validation error surfaces with its message and nothing is written", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "satoos-")), ".sato");
  await assert.rejects(attachToSatoOs({ baseUrl: base, name: "demo", goal: "short", walletAddresses: ["0x0000000000000000000000000000000000000002"], chains: ["base"], dir }), (e: unknown) => e instanceof SatoOsError && e.status === 400 && /12\+ characters/.test(e.message));
  await assert.rejects(readdir(dir));
});

test("propose: files the intent through the real proposal tool with bearer + UA", async () => {
  const r = await proposeIntent(intent(), { baseUrl: base, token: TOKEN, agentId: "agt-1", clock: () => NOW });
  assert.deepEqual(r, { proposal_id: "int-42", status: "pending_approval", approval_id: "apr-7", tier: "APPROVAL" });
  const req = seen.at(-1)!;
  assert.equal(req.path, "/api/os/mcp");
  assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(req.headers["user-agent"], KIT_USER_AGENT);
  assert.equal(req.body.params.name, "sato_os_create_action_proposal");
  const a = req.body.params.arguments;
  assert.equal(a.intentType, "call_contract");
  assert.equal(a.chain, "base");
  assert.equal(a.agentId, "agt-1");
  const reason = JSON.parse(a.agentReason);
  assert.deepEqual(reason.unsigned, intent().unsigned);
  assert.ok(reason.simulation && reason.fee_disclosure && reason.policy);
});

test("propose: x402 intents map to x402_payment with the resource URL", () => {
  const a = proposalArguments(intent({ unsigned: { kind: "x402_payment", network: "base", resource: "https://api.example/paid", pay_to: "0x0000000000000000000000000000000000000003", asset: "0x0000000000000000000000000000000000000004", amount: "10000" } }));
  assert.equal(a.intentType, "x402_payment");
  assert.equal(a.x402Url, "https://api.example/paid");
  assert.equal(a.targetAddress, "0x0000000000000000000000000000000000000003");
});

test("propose: long calldata keeps agentReason within Sato OS's 2000 chars; full intent still carried", () => {
  const big = intent({ unsigned: { kind: "evm_tx", chain: "base", chain_id: 8453, from: null, to: "0x0000000000000000000000000000000000000001", data: "0x" + "ab".repeat(4000), value: "0" } });
  const a = proposalArguments(big);
  assert.ok((a.agentReason as string).length <= 2000);
  assert.deepEqual(a.satoKitIntent, big);
});

/** A real prepared intent on a mainnet policy, its kit, and the store both read. */
async function requested(over: { signer?: Signer } = {}) {
  const act: PrepareAction<object> = {
    ...sendAction,
    async build() { return { ...(await sendAction.build({ amount: "1" }, {} as never)), unsigned: evm("base", 8453) }; },
  };
  const intents = memoryIntentStore();
  const kit = createKit({ policy: { ...policy, network: "mainnet" }, rpc, secret: SECRET, clock: () => NOW, actions: [act], simulate: async () => okSim, intents, signer: over.signer ?? stubSigner([]) });
  const ask = () => kit.prepare("test.send", {}, { request_id: "order-1" });
  return { kit, intents, ask, prepared: await ask() };
}
const hand = (p: KitPreparedIntent, intents?: IntentStore, over: object = {}) =>
  proposeIntent(p, { baseUrl: base, token: TOKEN, clock: () => NOW, ...(intents ? { intents } : {}), ...over } as Parameters<typeof proposeIntent>[1]);

test("an intent given back for a repeated request_id is proposed only while it is still prepared", async () => {
  const { prepared, intents } = await requested();
  const at = (state: string) => ({ ...prepared, request: { ...prepared.request, state } }) as KitPreparedIntent;
  const count = seen.length;
  for (const state of ["refused", "expired", "in_flight", "uncertain", "executed", "not_sent"]) {
    await assert.rejects(hand(at(state), intents), (e: unknown) => e instanceof SatoOsError && e.code === "refused_intent", state);
  }
  assert.equal(seen.length, count);
  await hand(at("prepared"), intents);
  assert.equal("request" in seen.at(-1)!.body.params.arguments.satoKitIntent, false);
});

test("B3: a proposed request is marked in the store before the network call: it then reads uncertain and execute refuses it", async () => {
  const sent: string[] = [];
  const { kit, intents, ask, prepared } = await requested({ signer: stubSigner(sent) });
  let during: string | undefined;
  const f = (async (...a: Parameters<typeof fetch>) => { during = (await ask()).request?.state; return fetch(...a); }) as typeof fetch;
  assert.equal((await hand(prepared, intents, { fetch: f })).proposal_id, "int-42");
  assert.equal(during, "uncertain");
  await assert.rejects(kit.execute({ intent_id: prepared.intent_id }), /already used/);
  assert.equal((await ask()).request?.state, "uncertain");
  assert.equal(sent.length, 0);
  // The object still says "prepared": the store, not the object, decides.
  const n = seen.length;
  await assert.rejects(hand(prepared, intents), (e: unknown) => e instanceof SatoOsError && e.code === "refused_intent" && /check the receipts and the chain/.test(e.message));
  assert.equal(seen.length, n);
});

test("B3: a proposal that failed on the way stays uncertain: it may have arrived", async () => {
  const { intents, ask, prepared } = await requested();
  await assert.rejects(hand(prepared, intents, { fetch: async () => { throw new Error("socket hang up"); } }), /socket hang up/);
  assert.equal((await ask()).request?.state, "uncertain");
});

test("B3: an executed request is not proposed, whatever the object says", async () => {
  const { kit, intents, prepared } = await requested();
  await kit.execute({ intent_id: prepared.intent_id });
  const n = seen.length;
  await assert.rejects(hand(prepared, intents), (e: unknown) => e instanceof SatoOsError && e.code === "refused_intent");
  assert.equal(seen.length, n);
});

test("B3: proposeIntent refuses a request without the kit's store, or with a store that has another intent under that id", async () => {
  const { ask, intents, prepared } = await requested();
  const n = seen.length;
  for (const [p, s] of [[prepared, undefined], [prepared, memoryIntentStore()], [{ ...prepared, unsigned: evm("base", 1) }, intents]] as const) {
    await assert.rejects(hand(p, s), (e: unknown) => e instanceof SatoOsError && e.code === "refused_intent");
  }
  assert.equal(seen.length, n);
  assert.equal((await ask()).request?.state, "prepared"); // none of them took it
});

test("B3: with `intents`, an intent without a request_id is marked too", async () => {
  const { kit, intents } = await requested();
  const p = await kit.prepare("test.send", {});
  await hand(p, intents);
  await assert.rejects(kit.execute({ intent_id: p.intent_id }), /already used/);
});

const signerThrows = (e: () => Error) => stubSigner([], { async sendTransaction() { throw e(); } });
/** How an intent of a request_id gets a receipt that ends it, and what the request then reads. */
const ENDED: [string, string, string, (stores: Stores, id: string) => Promise<unknown>][] = [
  ["a person declined it", "refused", "not_sent", (stores, id) => thrown(payKit(stores, { signer: signerThrows(() => new SignerNotSentError("declined")) }).execute({ intent_id: id }))],
  ["it was retired for another policy network", "refused", "not_sent", (stores) => thrown(prep(payKit(stores, { policy: MAINNET }), PAY))],
  ["it was retired as expired", "expired", "expired", (stores) => prep(payKit(stores, { clock: () => T0 + TTL_MS }), PAY)],
  ["it was sent", "executed", "executed", (stores, id) => payKit(stores).execute({ intent_id: id })],
  ["it may have been sent", "failed", "uncertain", (stores, id) => thrown(payKit(stores, { signer: signerThrows(() => new Error("socket hang up")) }).execute({ intent_id: id }))],
];
/** A power cut where the directory could not be synced: the "used" mark (a rename) is gone, the receipt is kept. */
const loseMark = (dir: string, id: string) => rename(join(dir, "intents", `${id}.consumed.json`), join(dir, "intents", `${id}.json`));

for (const [name, status, state, end] of ENDED) {
  test(`with \`receipts\`, an intent whose used mark was lost is not proposed when its receipt says ${status} (${name})`, () => inTemp(async (dir) => {
    const stores = STORE_KINDS["file store"]!(dir);
    const kit = payKit(stores);
    const a = await prep(kit, PAY) as KitPreparedIntent; // the caller still holds this object: it says "prepared"
    await end(stores, a.intent_id);
    await loseMark(dir, a.intent_id);
    assert.equal((await prep(kit, PAY)).request?.state, state);
    const n = seen.length;
    const e = await thrown<SatoOsError>(hand(a, stores.intents, { receipts: stores.receipts, clock: () => T0 }));
    assert.ok(e instanceof SatoOsError && e.code === "refused_intent", String(e));
    assert.ok(e.message.includes(`a receipt says ${status}`), e.message);
    assert.match(e.message, /check the receipts and the chain before using another request_id/);
    assert.equal(seen.length, n, "a request left");
    assert.equal(await stores.intents.consumed!(a.intent_id), false); // refused before it was marked
    assert.equal((await prep(kit, PAY)).request?.state, state);
  }));
}

test("with `receipts`, an intent that is still prepared is proposed and marked as before, with and without a request_id", () => inTemp(async (dir) => {
  const stores = STORE_KINDS["file store"]!(dir);
  const kit = payKit(stores);
  const [a, b] = [await prep(kit, PAY) as KitPreparedIntent, await plain(kit, { ...PAY, amount: "1" }) as KitPreparedIntent];
  for (const p of [a, b]) {
    assert.equal((await hand(p, stores.intents, { receipts: kit.receipts, clock: () => T0 })).proposal_id, "int-42");
    assert.equal(await stores.intents.consumed!(p.intent_id), true);
  }
  assert.equal((await prep(kit, PAY)).request?.state, "uncertain");
}));

test("`receipts` is read for an intent without a request_id, and without `intents`, too", () => inTemp(async (dir) => {
  const stores = STORE_KINDS["file store"]!(dir);
  const p = await plain(payKit(stores), PAY) as KitPreparedIntent;
  await thrown(payKit(stores, { signer: signerThrows(() => new SignerNotSentError("declined")) }).execute({ intent_id: p.intent_id }));
  await loseMark(dir, p.intent_id);
  const n = seen.length;
  for (const intents of [stores.intents, undefined]) {
    await assert.rejects(hand(p, intents, { receipts: stores.receipts, clock: () => T0 }), /a receipt says refused/);
  }
  assert.equal(seen.length, n);
}));

test("receipts that cannot be read, or that do not have the intent, stop the hand-off before anything is marked", async () => {
  const stores = STORE_KINDS["memory store"]!("");
  const p = await prep(payKit(stores), PAY) as KitPreparedIntent;
  const n = seen.length;
  const broken = { ...stores.receipts, read: async () => { throw new Error("disk gone"); } };
  for (const [receipts, says] of [[broken, /disk gone/], [memoryReceiptLog(), /no receipt in the `receipts` log given/]] as const) {
    await assert.rejects(hand(p, stores.intents, { receipts, clock: () => T0 }), (e: unknown) => e instanceof SatoOsError && e.code === "refused_intent" && says.test(e.message));
  }
  assert.equal(seen.length, n);
  assert.equal(await stores.intents.consumed!(p.intent_id), false);
});

test("without `receipts` the hand-off is what it was: `intents` alone cannot see a lost mark, and the README says so", () => inTemp(async (dir) => {
  const stores = STORE_KINDS["file store"]!(dir);
  const kit = payKit(stores);
  const a = await prep(kit, PAY) as KitPreparedIntent;
  await thrown(prep(payKit(stores, { policy: MAINNET }), PAY));
  await loseMark(dir, a.intent_id);
  assert.equal((await hand(a, stores.intents, { clock: () => T0 })).proposal_id, "int-42");
  assert.equal((await prep(kit, PAY)).request?.state, "not_sent");
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
  assert.match(readme, /\*\*Pass the kit's receipts as `receipts` too\.\*\*[^\n]*Without it[^\n]*`not_sent`/);
}));

test("a proposed intent counts in the daily total through the UTC day it expires, and the hand-off does not check the cap", async () => {
  const lateEvening = Date.UTC(2026, 8, 28, 23, 58); // it expires after midnight
  assert.ok(lateEvening + TTL_MS > Date.UTC(2026, 8, 29));
  let now = lateEvening;
  const stores = STORE_KINDS["memory store"]!("");
  const kit = spendKit(stores, stubSigner([]), { clock: () => now });
  const total = () => spentToday(spendKit(stores, stubSigner([]), { clock: () => now }));
  const first = await kit.prepare("test.spend_evm_tx", { n: 1 });
  const second = await kit.prepare("test.spend_evm_tx", { n: 2 });
  const third = await kit.prepare("test.spend_evm_tx", { n: 3 });
  assert.equal(await total(), 0); // prepared only
  await hand(first, stores.intents, { clock: () => now });
  assert.equal(await total(), 60);
  await assert.rejects(kit.execute({ intent_id: second.intent_id }), /max_usd_per_day/); // execute sees it
  await hand(second, stores.intents, { clock: () => now }); // the hand-off does not
  assert.equal(await total(), 120);
  await assert.rejects(hand(third, stores.intents, { clock: () => now, fetch: async () => { throw new Error("socket hang up"); } }), /socket hang up/);
  assert.equal(await total(), 180); // a call that failed may have arrived
  now = Date.UTC(2026, 8, 29, 23, 59);
  assert.equal(await total(), 180);
  now = Date.UTC(2026, 8, 30);
  assert.equal(await total(), 0);
});

test("a refused intent is never proposed (no request leaves)", async () => {
  const n = seen.length;
  const refused = intent({ policy: { ok: false, refusals: [{ rule: "max_usd_per_tx" as any, limit: "10", observed: "50", message: "over cap" }] } });
  await assert.rejects(proposeIntent(refused, { baseUrl: base, token: TOKEN, clock: () => NOW }), (e: unknown) => e instanceof SatoOsError && e.code === "refused_intent");
  await assert.rejects(proposeIntent(intent(), { baseUrl: base, token: TOKEN, clock: () => Date.parse("2026-09-28T13:00:00Z") }), (e: unknown) => e instanceof SatoOsError && e.code === "expired_intent");
  assert.equal(seen.length, n);
});

const evm = (chain: string, chain_id: number): KitPreparedIntent["unsigned"] =>
  ({ kind: "evm_tx", chain, chain_id, from: null, to: "0x0000000000000000000000000000000000000001", data: "0x", value: "0" });
const x402 = (network: string): KitPreparedIntent["unsigned"] =>
  ({ kind: "x402_payment", network, resource: "https://api.example/paid", pay_to: "0x0000000000000000000000000000000000000003", asset: "0x0000000000000000000000000000000000000004", amount: "10000" });
const propose = (i: KitPreparedIntent) => proposeIntent(i, { baseUrl: base, token: TOKEN, clock: () => NOW });

test("a mainnet payload is proposed only when the intent records a mainnet policy", async () => {
  const n = seen.length;
  for (const unsigned of [evm("base", 8453), evm("bnb", 56), evm("base-sepolia", 8453), x402("base"), x402("eip155:8453"), x402("eip155:56")]) {
    // undefined: an intent saved before the kit recorded the network.
    for (const policy_network of ["fork", "testnet", undefined, "Mainnet"] as KitPreparedIntent["policy_network"][]) {
      await assert.rejects(propose(intent({ unsigned, policy_network })), (e: unknown) =>
        e instanceof SatoOsError && e.code === "refused_intent" && /network_mainnet_not_enabled/.test(e.message), JSON.stringify({ unsigned, policy_network }));
    }
  }
  assert.equal(seen.length, n, "a request left");
  for (const unsigned of [evm("base", 8453), x402("eip155:8453")]) assert.equal((await propose(intent({ unsigned }))).proposal_id, "int-42");
});

test("a test-chain payload is proposed whatever network the intent records", async () => {
  for (const unsigned of [evm("base-sepolia", 84532), x402("base-sepolia"), x402("eip155:84532")]) {
    for (const policy_network of ["fork", "testnet", "mainnet", undefined] as const) {
      assert.equal((await propose(intent({ unsigned, policy_network }))).proposal_id, "int-42");
    }
  }
});

test("an intent the kit prepares under the default fork policy with a mainnet chain is not proposed", async () => {
  const act: PrepareAction<object> = {
    ...sendAction,
    async build() { return { ...(await sendAction.build({ amount: "1" }, {} as never)), unsigned: evm("base", 8453) }; },
  };
  const kit = (network: "fork" | "mainnet") => createKit({ policy: { ...policy, network }, rpc, secret: SECRET, clock: () => NOW, actions: [act], simulate: async () => okSim });
  const n = seen.length;
  const p = await kit("fork").prepare("test.send", {});
  assert.equal(p.policy.ok, true);
  await assert.rejects(propose(p), /network_mainnet_not_enabled/);
  assert.equal(seen.length, n);
  await propose(await kit("mainnet").prepare("test.send", {}));
  assert.equal(seen.at(-1)!.body.params.arguments.satoKitIntent.policy_network, "mainnet");
});

test("a bad token is a hard error, not a fallback", async () => {
  await assert.rejects(proposeIntent(intent(), { baseUrl: base, token: "nope", clock: () => NOW }), (e: unknown) => e instanceof SatoOsError && e.status === 401);
});

test("the hand-off path never signs: no signer, key or broadcast anywhere in the module", async () => {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const src = await readFile(join(ROOT, "src/sato-os/index.ts"), "utf8");
  const code = src.replace(/\/\/.*$/gm, "");
  for (const bad of [/signers/, /sendTransaction/, /signTypedData/, /privateKey/i, /viem/, /eth_sendRawTransaction/]) assert.doesNotMatch(code, bad);
  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  assert.deepEqual(pkg.exports["./sato-os"], { types: "./dist/sato-os/index.d.ts", default: "./dist/sato-os/index.js" });
  // Exported only via the subpath, not the root barrel.
  assert.doesNotMatch(await readFile(join(ROOT, "src/index.ts"), "utf8"), /sato-os/);
});
