// Review findings N2, N3, N4, N5 and N7: what execute (and a Solana prepare) says when it stops.
// Every key, URL and reference below is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { createKit } from "../src/kit.js";
import { kitSurface } from "../src/adapters/_dispatch.js";
import { computeIntentId, fileIntentStore, newNonce, paramsDigest } from "../src/intent/index.js";
import { withFileLock } from "../src/intent/lock.js";
import { doorMessage } from "../src/send-errors.js";
import { createPublicClient, custom } from "viem";
import type { PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ApprovalRefusedError, humanApprove, isProvenNotSent, owsSigner, solanaLocalSigner, viemLocalSigner } from "../src/signers/index.js";
import type { PreparedIntent, UnsignedSolanaTx } from "../src/spec/index.js";
import { SECRET, T0, okSim, rpc, tx } from "./kit-fixtures.js";
import { ACTIONS, STORE_KINDS, TX_HASH, capped, inTemp, spendKit, spentToday, stubSigner, thrown } from "./spend-fixtures.js";

const FAKE_KEY = "fakekey0123456789abcdef0123456789";
const RPC_URL = `https://solana-devnet.example.invalid/v2/${FAKE_KEY}`;

/** Stores what 0.1.1's prepare stored: a valid HMAC over { params, unsigned, usd_value }, with no `binding`. */
async function putOldIntent(dir: string): Promise<string> {
  const unsigned = { ...tx, value: "1" };
  const bound = { params: { n: 1, usd: 60 }, unsigned, usd_value: 60 };
  const params_digest = paramsDigest(bound);
  const expires_at_ms = T0 + 300_000;
  const expires_at = new Date(expires_at_ms).toISOString();
  const nonce = newNonce();
  const intent_id = computeIntentId(SECRET, { action: "test.spend_evm_tx", params_digest, expires_at, nonce });
  const intent: PreparedIntent = {
    intent_id, action: "test.spend_evm_tx", expires_at, summary: "Spend 60 USD via evm_tx",
    policy: { ok: true, refusals: [] }, simulation: okSim, fee_disclosure: null, unsigned,
  };
  await fileIntentStore(join(dir, "intents")).put({ intent, params: bound, params_digest, unsigned, nonce, expires_at_ms });
  return intent_id;
}

for (const status of ["executed", "failed"] as const) {
  test(`N2: an intent 0.1.x already sent (receipt ${status}) is not called unsent, nor is a new one suggested`, async () => {
    await inTemp(async (dir) => {
      const log: string[] = [];
      const s = STORE_KINDS["file store"]!(dir);
      const kit = spendKit(s, stubSigner(log));
      const intent_id = await putOldIntent(dir);
      const { intent_id: other } = await kit.prepare("test.spend_evm_tx", { n: 2 });
      const { schema: _s, seq: _q, prev_hash: _p, hash: _h, ...draft } = (await s.receipts.read()).find((r) => r.intent_id === other)!;
      void _s; void _q; void _p; void _h;
      await s.receipts.append({ ...draft, intent_id, status, tx_hash: status === "executed" ? TX_HASH : null });
      const e = await thrown(kit.execute({ intent_id }));
      assert.match(e.message, /older kit/);
      assert.match(e.message, /already used/);
      assert.match(e.message, new RegExp(status));
      assert.doesNotMatch(e.message, /nothing was sent|prepare a new intent/);
      assert.deepEqual(log, []);
    });
  });
}

test("N2: a 0.1.x intent that was consumed with no outcome receipt is not called unsent", async () => {
  await inTemp(async (dir) => {
    const s = STORE_KINDS["file store"]!(dir);
    const kit = spendKit(s, stubSigner([]));
    const intent_id = await putOldIntent(dir);
    await s.intents.consume(intent_id);
    const e = await thrown(kit.execute({ intent_id }));
    assert.match(e.message, /already used/);
    assert.doesNotMatch(e.message, /nothing was sent|prepare a new intent/);
  });
});

test("N2: a changed secret does not suggest preparing a sent intent again; an unsent one still says so", async () => {
  for (const [name, stores] of Object.entries(STORE_KINDS)) {
    await inTemp(async (dir) => {
      const s = stores(dir);
      const kit = spendKit(s, stubSigner([]));
      const sent = await kit.prepare("test.spend_evm_tx", { n: 1 });
      const unsent = await kit.prepare("test.spend_evm_tx", { n: 2 });
      await kit.execute({ intent_id: sent.intent_id });
      const rotated = createKit({
        policy: capped, rpc, secret: new Uint8Array(32).fill(9), clock: () => T0, actions: ACTIONS, signer: stubSigner([]),
        ...s, simulate: async () => okSim,
      });
      const used = await thrown(rotated.execute({ intent_id: sent.intent_id }));
      assert.match(used.message, /integrity check/, name);
      assert.match(used.message, /already used/, name);
      assert.doesNotMatch(used.message, /prepare a new intent/, name);
      const fresh = await thrown(rotated.execute({ intent_id: unsent.intent_id }));
      assert.match(fresh.message, /HMAC mismatch.*prepare a new intent/, name);
      assert.doesNotMatch(fresh.message, /already used/, name);
    });
  }
});

test("N2: when the receipts cannot be read, the message claims neither", async () => {
  await inTemp(async (dir) => {
    const s = STORE_KINDS["file store"]!(dir);
    const intent_id = await putOldIntent(dir);
    const kit = spendKit({ ...s, receipts: { ...s.receipts, read: async () => { throw new Error("bad line"); } } }, stubSigner([]));
    const e = await thrown(kit.execute({ intent_id }));
    assert.match(e.message, /older kit/);
    assert.match(e.message, /could not be read/);
    assert.doesNotMatch(e.message, /nothing was sent|prepare a new intent/);
  });
});

async function devnetTx(payer: string): Promise<UnsignedSolanaTx> {
  const k = await import("@solana/kit");
  const blockhash = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
  const msg = k.pipe(
    k.createTransactionMessage({ version: 0 }),
    (m) => k.setTransactionMessageFeePayer(k.address(payer), m),
    (m) => k.setTransactionMessageLifetimeUsingBlockhash({ blockhash: k.blockhash(blockhash), lastValidBlockHeight: 100n }, m),
  );
  return {
    kind: "solana_tx", chain: "solana-devnet", fee_payer: payer,
    transaction_base64: k.getBase64EncodedWireTransaction(k.compileTransaction(msg)), recent_blockhash: blockhash, last_valid_block_height: 100,
  };
}

test("N3: solanaLocalSigner does not pass on a 'not sent' claim made by the RPC after it has signed", async () => {
  for (const claim of [{ notSent: true }, Object.assign(new Error("rpc says not sent"), { notSent: true })]) {
    const s = solanaLocalSigner({
      generate: true,
      rpc: () => ({ async request(method) { if (method === "getGenesisHash") return "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"; throw claim; } }),
    });
    const e = await thrown(s.sendSolanaTransaction(await devnetTx(await s.publicKey())));
    assert.equal(isProvenNotSent(e), false);
    assert.equal(e.cause, claim);
  }
});

test("N3: nor do viemLocalSigner and owsSigner (viem wraps the RPC's error)", async () => {
  const key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // anvil's public test key
  for (const claim of [{ notSent: true }, Object.assign(new Error("rpc says not sent"), { notSent: true })]) {
    let sends = 0;
    const answers: Record<string, unknown> = {
      eth_chainId: "0x7a69", eth_getTransactionCount: "0x0", eth_estimateGas: "0x5208", eth_gasPrice: "0x3b9aca00", eth_maxPriorityFeePerGas: "0x3b9aca00",
      eth_getBlockByNumber: { baseFeePerGas: "0x3b9aca00", number: "0x1", hash: "0x" + "11".repeat(32), timestamp: "0x1", transactions: [] },
    };
    const request = async ({ method }: { method: string }) => {
      if (method === "eth_sendRawTransaction") { sends++; throw claim; }
      return answers[method];
    };
    const client = createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }) as PublicClient;
    const unsigned = { ...tx, chain_id: 31337, from: null };
    for (const s of [viemLocalSigner({ privateKey: key, rpc: () => client }), owsSigner({ wallet: privateKeyToAccount(key), rpc: () => client })]) {
      const before = sends;
      assert.equal(isProvenNotSent(await thrown(s.sendTransaction(unsigned))), false, s.kind);
      assert.equal(sends, before + 1, `${s.kind}: it failed at the send, after signing`);
    }
  }
});

test("N3: other errors after signing are passed on as they are", async () => {
  const down = new Error("connection reset after sending");
  const s = solanaLocalSigner({
    generate: true,
    rpc: () => ({ async request(method) { if (method === "getGenesisHash") return "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"; throw down; } }),
  });
  assert.equal(await thrown(s.sendSolanaTransaction(await devnetTx(await s.publicKey()))), down);
});

test("N4: the kit's own lock errors keep the lock file's path, whatever it looks like", async () => {
  await inTemp(async (dir) => {
    // A 32-character hex folder, and a path of more than 100 characters without a dot: both look like secrets.
    const deep = join(dir, "0123456789abcdef0123456789abcdef", "project".repeat(16));
    await mkdir(deep, { recursive: true });
    const lock = join(deep, "spend-lock");
    const held = () => writeFile(lock, `${process.pid} ${hostname()} live-token`);
    const s = STORE_KINDS["memory store"]!(dir);
    const kit = spendKit({ ...s, intents: { ...s.intents, withLock: (fn) => withFileLock(lock, fn, { waitMs: 20 }) } }, stubSigner([]));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const missing = join(deep, "missing", "spend-lock"); // the filesystem refuses, not a holder
    const s0 = { ...s, intents: { ...s.intents, withLock: <T>(fn: () => Promise<T>) => withFileLock(missing, fn) } };
    assert.ok((await thrown(spendKit(s0, stubSigner([])).execute({ intent_id }))).message.includes(missing), "a lock that cannot be created");
    await held();
    assert.ok((await thrown(kit.execute({ intent_id }))).message.includes(lock), "the spend lock");

    // The receipt log's lock, after the send.
    const s2 = STORE_KINDS["memory store"]!(dir);
    const receipts = {
      ...s2.receipts,
      append: (d: Parameters<typeof s2.receipts.append>[0]) =>
        d.mandate.approval === "none" ? s2.receipts.append(d) : withFileLock(lock, () => s2.receipts.append(d), { waitMs: 20 }),
    };
    for (const signer of [
      stubSigner([]),
      stubSigner([], { async sendTransaction() { throw new Error("connection reset"); } }),
      humanApprove(stubSigner([]), async () => false),
    ]) {
      const k = spendKit({ intents: STORE_KINDS["memory store"]!(dir).intents, receipts }, signer);
      const p = await k.prepare("test.spend_evm_tx", { n: 1 });
      const e = await thrown(k.execute({ intent_id: p.intent_id }));
      assert.match(e.message, /receipt could not be written/);
      assert.ok(e.message.includes(lock), e.message);
      assert.equal(doorMessage(e), e.message, "and so at every door");
    }
  });
});

test("N4: a store error that is not the kit's own lock is still redacted", async () => {
  await inTemp(async (dir) => {
    const s = STORE_KINDS["memory store"]!(dir);
    const kit = spendKit({ ...s, intents: { ...s.intents, withLock: async () => { throw new Error(`POST ${RPC_URL} failed`); } } }, stubSigner([]));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const e = await thrown(kit.execute({ intent_id }));
    assert.match(e.message, /could not take the spend lock/);
    assert.ok(!e.message.includes(FAKE_KEY), e.message);
  });
});

test("N5: an error before the signer is called reaches no door with an RPC URL in it", async () => {
  const leak = () => new Error(`request to ${RPC_URL} failed`);
  const cases = [
    { kind: "typed_data", signer: stubSigner([], { async address() { throw leak(); } }), o: {} },
    {
      kind: "solana_tx",
      signer: stubSigner([], { sendSolanaTransaction: undefined, async signSolanaTransaction() { return assert.fail("must not sign"); } }),
      o: { solanaRpc: () => { throw leak(); } },
    },
    // A signer's own proof can quote a URL too.
    { kind: "evm_tx", signer: stubSigner([], { async sendTransaction() { throw Object.assign(leak(), { notSent: true }); } }), o: {} },
  ];
  for (const c of cases) {
    await inTemp(async (dir) => {
      const kit = spendKit(STORE_KINDS["file store"]!(dir), c.signer, c.o);
      const { intent_id } = await kit.prepare(`test.spend_${c.kind}`, { n: 1 });
      const out = await kitSurface(kit, { actions: ACTIONS }).call("execute",{ intent_id });
      assert.equal(out.ok, false);
      assert.ok(!JSON.stringify(out).includes(FAKE_KEY), `${c.kind}: ${JSON.stringify(out)}`);
      assert.match(JSON.stringify(out), /request to \[url removed\]/, c.kind);
      assert.equal(await spentToday(kit), 0, `${c.kind}: nothing was sent, so nothing counts`);
    });
  }
});

test("N5: an error with nothing to hide keeps its class", async () => {
  await inTemp(async (dir) => {
    const kit = spendKit(STORE_KINDS["memory store"]!(dir), humanApprove(stubSigner([]), async () => false));
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    assert.ok((await thrown(kit.execute({ intent_id }))) instanceof ApprovalRefusedError);
  });
});

test("N5: a simulation that throws does not put its RPC URL in the refusal or the receipt", async () => {
  await inTemp(async (dir) => {
    const s = STORE_KINDS["file store"]!(dir);
    const fails = async () => { throw new Error(`request to ${RPC_URL} failed`); };
    const kit = createKit({
      policy: capped, rpc, secret: SECRET, clock: () => T0, actions: ACTIONS, signer: stubSigner([]), ...s, simulate: fails, simulateSolana: fails,
      evaluate: () => ({ ok: true, refusals: [] }), // so the kit's own simulation rule writes the message
    });
    for (const kind of ["evm_tx", "solana_tx"]) {
      const p = await kit.prepare(`test.spend_${kind}`, { n: 1 });
      const text = JSON.stringify(p.policy.refusals);
      assert.match(text, /not simulated: request to \[url removed\]/, kind);
      assert.ok(!text.includes(FAKE_KEY), text);
    }
    assert.ok(!(await readFile(join(dir, "receipts.jsonl"), "utf8")).includes(FAKE_KEY));
  });
});

test("N7: a declined, an uncertain and an executed intent are all 'already used; see its receipt'", async () => {
  const signers = [
    humanApprove(stubSigner([]), async () => false),
    stubSigner([], { async sendTransaction() { throw new Error("connection reset"); } }),
    stubSigner([]),
  ];
  for (const signer of signers) {
    await inTemp(async (dir) => {
      const kit = spendKit(STORE_KINDS["file store"]!(dir), signer);
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      await kit.execute({ intent_id }).catch(() => undefined);
      assert.match((await thrown(kit.execute({ intent_id }))).message, /already used; see its receipt/);
    });
  }
});
