// One spending authority in the library (design 08 §6, slices 2 and 3).
// Offline: signer stubs that hold no key, a fixed clock, temp directories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { createKit } from "../src/kit.js";
import { loadKitFromEnv } from "../src/config/index.js";
import { computeIntentId, fileIntentStore, memoryIntentStore, newNonce, paramsDigest } from "../src/intent/index.js";
import { withFileLock } from "../src/intent/lock.js";
import { fileReceiptLog, memoryReceiptLog } from "../src/receipts/index.js";
import { cdpSigner, humanApprove, solanaLocalSigner, viemLocalSigner } from "../src/signers/index.js";
import { POLICY_SCHEMA_ID } from "../src/spec/index.js";
import type { PreparedIntent, SatoPolicy, UnsignedPayload, UnsignedSolanaTx, UnsignedTypedData } from "../src/spec/index.js";
import type { IntentRecord, IntentStore, PrepareAction, Signer } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, policy, rpc, tx } from "./kit-fixtures.js";

const ADDR = "0x0000000000000000000000000000000000000001" as const;
const capped: SatoPolicy = { ...policy, max_usd_per_day: 100 };

const solTx: UnsignedSolanaTx = {
  kind: "solana_tx", chain: "solana-devnet", fee_payer: "11111111111111111111111111111111",
  transaction_base64: "AA==", recent_blockhash: "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn", last_valid_block_height: 100,
};
const typedTx: UnsignedTypedData = {
  kind: "typed_data", chain: "base-sepolia", chain_id: 84532, signer: ADDR,
  domain: { chainId: 84532 }, types: { Note: [{ name: "n", type: "uint256" }] }, primaryType: "Note", message: { n: "1" }, submit: null,
};

/** A Safe proposal whose signature is POSTed to the Safe Transaction Service after signing. */
const safeTypedTx: UnsignedTypedData = {
  kind: "typed_data", chain: "base-sepolia", chain_id: 84532, signer: ADDR,
  domain: { chainId: 84532, verifyingContract: "0x1111111111111111111111111111111111111111" },
  types: {
    SafeTx: [
      { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" },
      { name: "operation", type: "uint8" }, { name: "safeTxGas", type: "uint256" }, { name: "baseGas", type: "uint256" },
      { name: "gasPrice", type: "uint256" }, { name: "gasToken", type: "address" }, { name: "refundReceiver", type: "address" },
      { name: "nonce", type: "uint256" },
    ],
  },
  primaryType: "SafeTx",
  message: {
    to: "0x000000000000000000000000000000000000dEaD", value: "1000", data: "0x", operation: 0, safeTxGas: "0", baseGas: "0",
    gasPrice: "0", gasToken: "0x0000000000000000000000000000000000000000", refundReceiver: "0x0000000000000000000000000000000000000000", nonce: "7",
  },
  submit: { kind: "safe_tx_service", url: "https://safe-transaction-base-sepolia.safe.global", safe_address: "0x1111111111111111111111111111111111111111" },
};

type Kind = "evm_tx" | "solana_tx" | "typed_data";
const unsignedFor = (k: Kind, n: number): UnsignedPayload =>
  k === "evm_tx" ? { ...tx, value: String(n) } : k === "solana_tx" ? solTx : { ...typedTx, message: { n: String(n) } };

/** One action per payload kind; each spends `usd` (default 60). */
function spendAction(k: Kind): PrepareAction<{ n: number; usd?: number }> {
  const id = `test.spend_${k}`;
  return {
    descriptor: descriptor(id, ["sign", "broadcast"], `Spend via ${k}`),
    async build(input) {
      const usd = input.usd ?? 60;
      return {
        params: { n: input.n, usd },
        unsigned: unsignedFor(k, input.n),
        facts: { action: id, chain: k === "solana_tx" ? "solana-devnet" : "base-sepolia", network: "fork", usd_value: usd, usd_spent_today: 0 },
        summary: `Spend ${usd} USD via ${k}`,
        fee_disclosure: null,
      };
    },
  };
}
const ACTIONS = [spendAction("evm_tx"), spendAction("solana_tx"), spendAction("typed_data")];

/** Records "broadcast" for every payload it is handed, then throws as if the connection dropped after sending. */
function broadcastThenThrow(log: string[]): Signer {
  const fail = (what: string) => { log.push(`broadcast:${what}`); throw new Error(`connection reset after sending ${what}`); };
  return {
    kind: "viem-local",
    async address() { return ADDR; },
    async sendTransaction() { return fail("evm_tx"); },
    async signTypedData() { return fail("typed_data"); },
    async sendSolanaTransaction() { return fail("solana_tx"); },
  };
}

/** Records every payload and returns a well-formed reference. */
function okSigner(log: string[]): Signer {
  return {
    kind: "viem-local",
    async address() { return ADDR; },
    async sendTransaction() { log.push("broadcast:evm_tx"); return { tx_hash: `0x${String(log.length).padStart(64, "0")}` as `0x${string}` }; },
    async signTypedData() { log.push("broadcast:typed_data"); return `0x${"ab".repeat(65)}` as `0x${string}`; },
    async sendSolanaTransaction() { log.push("broadcast:solana_tx"); return { signature: "5".repeat(88) }; },
  };
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "sato-kit-spend-"));
}

/** A kit on durable stores in `dir`, the real pre-flight, a fixed clock and offline simulators. */
function kitIn(dir: string, signer: Signer, o: { policy?: SatoPolicy; clock?: () => number } = {}) {
  return createKit({
    policy: o.policy ?? capped, rpc, secret: SECRET, clock: o.clock ?? (() => T0), actions: ACTIONS, signer,
    intents: fileIntentStore(join(dir, "intents")), receipts: fileReceiptLog(join(dir, "receipts.jsonl")),
    simulate: async () => okSim, simulateSolana: async () => okSim,
    fetch: (async () => { throw new Error("no network in tests"); }) as typeof fetch,
  });
}

// ── slice 2: an uncertain send stays counted ────────────────────────────────

for (const k of ["evm_tx", "solana_tx", "typed_data"] as const) {
  test(`slice 2: a ${k} signer that broadcast then threw stays counted; a further 60 under 100 is refused`, async () => {
    const dir = await tempDir();
    try {
      const log: string[] = [];
      const kit = kitIn(dir, broadcastThenThrow(log));
      const first = await kit.prepare(`test.spend_${k}`, { n: 1 });
      assert.equal(first.policy.ok, true, JSON.stringify(first.policy.refusals));
      const err = await kit.execute({ intent_id: first.intent_id }).then(
        () => assert.fail("execute should have thrown"),
        (e: unknown) => e as Error & { send_state?: string; counted?: boolean; receipt?: { status: string } },
      );
      assert.match(err.message, /connection reset after sending/);
      assert.deepEqual(log, [`broadcast:${k}`]);

      // The send may have gone out: its 60 still counts, so 60 more is over 100.
      const second = await kit.prepare("test.spend_evm_tx", { n: 2 });
      assert.equal(second.policy.ok, false);
      assert.deepEqual(second.policy.refusals.map((r) => [r.rule, r.limit, r.observed]), [["max_usd_per_day", "100", "120"]]);
      await assert.rejects(kit.execute({ intent_id: second.intent_id }), /max_usd_per_day/);
      assert.deepEqual(log, [`broadcast:${k}`], "nothing further reached the signer, and nothing was resent");

      // The result says the state is uncertain and counted.
      assert.equal(err.send_state, "uncertain");
      assert.equal(err.counted, true);
      assert.equal(err.receipt?.status, "failed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("slice 2: a signer that proves nothing was sent (a declined approval) releases the spend", async () => {
  const dir = await tempDir();
  try {
    const log: string[] = [];
    const decline = humanApprove(okSigner(log), async () => false);
    const kit = kitIn(dir, decline);
    const first = await kit.prepare("test.spend_evm_tx", { n: 1 });
    await assert.rejects(kit.execute({ intent_id: first.intent_id }), /was not approved/);
    assert.deepEqual(log, []);
    const statuses = (await kit.receipts.read()).map((r) => r.status);
    assert.deepEqual(statuses, ["prepared", "refused"]);

    const second = await kit.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal(second.policy.ok, true, JSON.stringify(second.policy.refusals));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("slice 2: a failure before anything reached the signer (typed-data signer mismatch) releases the spend", async () => {
  const dir = await tempDir();
  try {
    const log: string[] = [];
    const other: Signer = { ...okSigner(log), async address() { return "0x0000000000000000000000000000000000000002"; } };
    const kit = kitIn(dir, other);
    const first = await kit.prepare("test.spend_typed_data", { n: 1 });
    await assert.rejects(kit.execute({ intent_id: first.intent_id }), /names signer/);
    assert.deepEqual(log, []);
    assert.deepEqual((await kit.receipts.read()).map((r) => r.status), ["prepared", "refused"]);
    const second = await kit.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal(second.policy.ok, true, JSON.stringify(second.policy.refusals));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("slice 2: typed data that was signed but whose Safe proposal POST failed stays counted", async () => {
  const dir = await tempDir();
  try {
    const log: string[] = [];
    const posting: PrepareAction<{ n: number }> = {
      descriptor: descriptor("test.spend_safe", ["sign"], "Propose to a Safe"),
      async build(input) {
        return {
          params: { n: input.n },
          unsigned: safeTypedTx,
          facts: { action: "test.spend_safe", chain: "base-sepolia", network: "fork", usd_value: 60, usd_spent_today: 0 },
          summary: "Propose 60 USD", fee_disclosure: null,
        };
      },
    };
    const kit = createKit({
      policy: capped, rpc, secret: SECRET, clock: () => T0, actions: [...ACTIONS, posting], signer: okSigner(log),
      intents: fileIntentStore(join(dir, "intents")), receipts: fileReceiptLog(join(dir, "receipts.jsonl")),
      simulate: async () => okSim,
      fetch: (async () => { throw new TypeError("fetch failed: socket hang up"); }) as typeof fetch,
    });
    const first = await kit.prepare("test.spend_safe", { n: 1 });
    await assert.rejects(kit.execute({ intent_id: first.intent_id }), (e: Error & { send_state?: string }) => e.send_state === "uncertain");
    assert.deepEqual(log, ["broadcast:typed_data"]);
    const second = await kit.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal(second.policy.ok, false);
    assert.ok(second.policy.refusals.some((r) => r.rule === "max_usd_per_day"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── slice 3: reserve at execute, close the integrity gap, re-check current policy ──

/** Runs `fn` with a fresh temp directory and removes it afterwards. */
async function inTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await tempDir();
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const intentFile = (dir: string, id: string) => join(dir, "intents", `${id}.json`);
async function editIntentFile(dir: string, id: string, edit: (r: IntentRecord) => void, file = intentFile(dir, id)): Promise<void> {
  const rec = JSON.parse(await readFile(file, "utf8")) as IntentRecord;
  edit(rec);
  await writeFile(file, JSON.stringify(rec));
}

test("slice 3(a): two 60 intents prepared under 100; executing both, the second is refused", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    const kit = kitIn(dir, okSigner(log));
    const a = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const b = await kit.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal(a.policy.ok, true);
    assert.equal(b.policy.ok, true, "each passes at prepare: the budget is reserved at execute");
    assert.equal((await kit.execute({ intent_id: a.intent_id })).status, "executed");
    const err = await kit.execute({ intent_id: b.intent_id }).then(
      () => assert.fail("the second execute should be refused"),
      (e: unknown) => e as Error & { refusals?: Array<{ rule: string; limit: string; observed: string }> },
    );
    assert.match(err.message, /max_usd_per_day/);
    assert.deepEqual(err.refusals?.map((r) => [r.rule, r.limit, r.observed]), [["max_usd_per_day", "100", "120"]]);
    assert.deepEqual(log, ["broadcast:evm_tx"]);
  });
});

test("slice 3(a): two concurrent executes of 60 under 100 on one kit: exactly one reaches the signer", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    const kit = kitIn(dir, okSigner(log));
    const a = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const b = await kit.prepare("test.spend_solana_tx", { n: 2 });
    const out = await Promise.allSettled([kit.execute({ intent_id: a.intent_id }), kit.execute({ intent_id: b.intent_id })]);
    assert.equal(out.filter((x) => x.status === "fulfilled").length, 1);
    const rejected = out.find((x) => x.status === "rejected") as PromiseRejectedResult;
    assert.match(String(rejected.reason?.message), /max_usd_per_day/);
    assert.equal(log.length, 1);
  });
});

test("slice 3(a): two kits sharing one directory (as two processes would) cannot both pass", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    const k1 = kitIn(dir, okSigner(log));
    const k2 = kitIn(dir, okSigner(log));
    const a = await k1.prepare("test.spend_evm_tx", { n: 1 });
    const b = await k2.prepare("test.spend_evm_tx", { n: 2 });
    const out = await Promise.allSettled([k1.execute({ intent_id: a.intent_id }), k2.execute({ intent_id: b.intent_id })]);
    assert.equal(out.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(log.length, 1);
  });
});

test("slice 3(a): a send still at the signer (or whose process died there) counts; a restarted kit refuses 60 more", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    let reached!: () => void;
    const atSigner = new Promise<void>((r) => { reached = r; });
    const hanging: Signer = {
      ...okSigner(log),
      async sendTransaction() { log.push("broadcast:evm_tx"); reached(); return new Promise<never>(() => {}); },
    };
    const k1 = kitIn(dir, hanging);
    const a = await k1.prepare("test.spend_evm_tx", { n: 1 });
    const b = await k1.prepare("test.spend_evm_tx", { n: 2 });
    void k1.execute({ intent_id: a.intent_id }).catch(() => undefined); // never settles: the process "dies" here
    await atSigner;

    const restarted = kitIn(dir, okSigner(log));
    const c = await restarted.prepare("test.spend_evm_tx", { n: 3 });
    assert.equal(c.policy.ok, false);
    assert.deepEqual(c.policy.refusals.map((r) => r.rule), ["max_usd_per_day"]);
    await assert.rejects(restarted.execute({ intent_id: b.intent_id }), /max_usd_per_day/);
    assert.deepEqual(log, ["broadcast:evm_tx"]);
  });
});

test("slice 3(b): flipping only intent.policy.ok to true on a refused intent does not make it executable", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    const kit = kitIn(dir, okSigner(log));
    const p = await kit.prepare("test.spend_evm_tx", { n: 1, usd: 150 });
    assert.equal(p.policy.ok, false);
    await editIntentFile(dir, p.intent_id, (r) => { r.intent.policy.ok = true; });
    await assert.rejects(kit.execute({ intent_id: p.intent_id }));
    assert.deepEqual(log, []);
  });
});

test("slice 3(c): pushing only expires_at_ms forward on an expired intent does not revive it", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    let now = T0;
    const kit = kitIn(dir, okSigner(log), { clock: () => now });
    const p = await kit.prepare("test.spend_evm_tx", { n: 1 });
    now = T0 + policy.intent_ttl_s * 1000 + 1;
    await editIntentFile(dir, p.intent_id, (r) => { r.expires_at_ms = T0 + 10 * 3600_000; });
    await assert.rejects(kit.execute({ intent_id: p.intent_id }), /expired/);
    assert.deepEqual(log, []);
  });
});

test("slice 3(d): a policy tightened after prepare refuses at execute from a newly built kit", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    const before = kitIn(dir, okSigner(log));
    const p = await before.prepare("test.spend_evm_tx", { n: 1 });
    assert.equal(p.policy.ok, true);
    const after = kitIn(dir, okSigner(log), { policy: { ...capped, max_usd_per_day: 50 } });
    await assert.rejects(after.execute({ intent_id: p.intent_id }), /max_usd_per_day \(limit 50, observed 60\)/);
    assert.deepEqual(log, []);
  });
});

test("slice 3(d): editing policy.json after prepare refuses at execute (loadKitFromEnv, as the CLI and MCP server build it)", async () => {
  await inTemp(async (dir) => {
    const writePolicy = (cap: number) =>
      writeFile(join(dir, "policy.json"), JSON.stringify({ schema: POLICY_SCHEMA_ID, version: 1, max_usd_per_day: cap }));
    const load = () =>
      loadKitFromEnv({
        cwd: dir, env: { SATO_SIGNER: "viem-local-fork" }, clock: () => T0, actions: ACTIONS,
        makeClient: () => { throw new Error("no rpc in tests"); },
        fetch: (async () => { throw new Error("no network in tests"); }) as typeof fetch,
      });
    await writePolicy(100);
    const p = await (await load()).kit.prepare("test.spend_typed_data", { n: 1 });
    assert.equal(p.policy.ok, true, JSON.stringify(p.policy.refusals));
    await writePolicy(50);
    await assert.rejects((await load()).kit.execute({ intent_id: p.intent_id }), /max_usd_per_day \(limit 50, observed 60\)/);
  });
});

test("slice 3(e): in-memory stores with a signer that can move real funds: execute refuses and names the option", async () => {
  await inTemp(async (dir) => {
    const cases = [
      {}, // the defaults: both in memory
      { receipts: memoryReceiptLog(), intents: fileIntentStore(join(dir, "intents")) },
      { receipts: fileReceiptLog(join(dir, "receipts.jsonl")), intents: memoryIntentStore() },
    ];
    for (const stores of cases) {
      const log: string[] = [];
      const kit = createKit({
        policy: capped, rpc, secret: SECRET, clock: () => T0, actions: ACTIONS, signer: okSigner(log),
        simulate: async () => okSim, ...stores,
      });
      const p = await kit.prepare("test.spend_evm_tx", { n: 1 });
      await assert.rejects(kit.execute({ intent_id: p.intent_id }), /in memory[\s\S]*`receipts`[\s\S]*`intents`/);
      assert.deepEqual(log, []);
    }
  });
});

test("slice 3(e): in-memory stores stay allowed for a fork/testnet signer (testOnly)", async () => {
  const log: string[] = [];
  const kit = createKit({
    policy: capped, rpc, secret: SECRET, clock: () => T0, actions: ACTIONS, signer: { ...okSigner(log), testOnly: true } as Signer,
    simulate: async () => okSim,
  });
  const p = await kit.prepare("test.spend_evm_tx", { n: 1 });
  assert.equal((await kit.execute({ intent_id: p.intent_id })).status, "executed");
});

test("slice 3(e): with durable stores the daily total survives a restart", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    const first = kitIn(dir, okSigner(log));
    await first.execute({ intent_id: (await first.prepare("test.spend_evm_tx", { n: 1 })).intent_id });
    const restarted = kitIn(dir, okSigner(log));
    const p = await restarted.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal(p.policy.ok, false);
    assert.deepEqual(p.policy.refusals.map((r) => [r.rule, r.observed]), [["max_usd_per_day", "120"]]);
  });
});

test("slice 3: an intent stored by 0.1.1 (no bound policy facts) is refused with 'prepare a new intent', never executed", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    const kit = kitIn(dir, okSigner(log));
    // Exactly what 0.1.1's prepare stored: the bound object was { params, unsigned, usd_value }.
    const unsigned = unsignedFor("evm_tx", 1);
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
    await assert.rejects(kit.execute({ intent_id }), /older kit[\s\S]*prepare a new intent/);
    assert.deepEqual(log, []);
  });
});

test("slice 3: editing the USD value kept for an executed intent makes the total unknown, never lower", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    const kit = kitIn(dir, okSigner(log));
    const a = await kit.prepare("test.spend_evm_tx", { n: 1 });
    await kit.execute({ intent_id: a.intent_id });
    await editIntentFile(dir, a.intent_id, (r) => { (r.params as { usd_value: number }).usd_value = 0; },
      join(dir, "intents", `${a.intent_id}.consumed.json`));
    const b = await kit.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal(b.policy.ok, false);
    assert.deepEqual(b.policy.refusals.map((r) => r.rule), ["unknown_verdict"]);
  });
});

test("slice 3: a record swapped between the check and consume is not sent", async () => {
  const log: string[] = [];
  const inner = memoryIntentStore();
  const swapping: IntentStore = {
    put: (r) => inner.put(r), get: (id) => inner.get(id),
    consume: async (id) => {
      const r = await inner.consume(id);
      if (r) r.unsigned = { ...(r.unsigned as typeof tx), to: "0x00000000000000000000000000000000000000Ff" };
      return r;
    },
  };
  const kit = createKit({
    policy: capped, rpc, secret: SECRET, clock: () => T0, actions: ACTIONS, signer: { ...okSigner(log), testOnly: true } as Signer,
    intents: swapping, receipts: memoryReceiptLog(), simulate: async () => okSim,
  });
  const p = await kit.prepare("test.spend_evm_tx", { n: 1 });
  await assert.rejects(kit.execute({ intent_id: p.intent_id }), /integrity/);
  assert.deepEqual(log, []);
});

test("slice 3(e): which shipped signers count as fork/testnet only", () => {
  assert.equal(viemLocalSigner({ generate: true, rpc }).testOnly, true);
  assert.equal(viemLocalSigner({ generate: true, rpc, fork: true }).testOnly, true);
  assert.equal(viemLocalSigner({ generate: true, rpc, allowMainnet: true }).testOnly, false);
  assert.equal(solanaLocalSigner({ generate: true }).testOnly, true);
  assert.equal(humanApprove(viemLocalSigner({ generate: true, rpc }), async () => true).testOnly, true);
  assert.equal(humanApprove(viemLocalSigner({ generate: true, rpc, allowMainnet: true }), async () => true).testOnly, undefined);
  const cdpAccount = {
    address: "0x1111111111111111111111111111111111111111" as const,
    async sendTransaction() { return { transactionHash: `0x${"ab".repeat(32)}` as `0x${string}` }; },
    async signTypedData() { return "0xdead" as `0x${string}`; },
  };
  assert.equal(cdpSigner({ account: cdpAccount }).testOnly, undefined);
});

test("spend lock: a lock left by a process that has exited is broken; a live holder is waited for, then refused by name", async () => {
  await inTemp(async (dir) => {
    const lock = join(dir, ".spend.lock");
    const gone = spawnSync(process.execPath, ["-e", ""]).pid; // has exited by now
    await writeFile(lock, `${gone} ${hostname()} stale-token`);
    assert.equal(await withFileLock(lock, async () => "ran"), "ran");
    await assert.rejects(readFile(lock, "utf8"), { code: "ENOENT" });

    await writeFile(lock, `${process.pid} ${hostname()} live-token`); // this process: alive
    await assert.rejects(withFileLock(lock, async () => "ran", { waitMs: 50 }), /could not take the spend lock[\s\S]*Nothing was signed/);
    assert.equal(await readFile(lock, "utf8"), `${process.pid} ${hostname()} live-token`, "a live holder's lock is never removed");

    await writeFile(lock, `1 another-host.example live-token`);
    await assert.rejects(withFileLock(lock, async () => "ran", { waitMs: 50 }), /could not take the spend lock/);
  });
});

test("receipts: two file logs on one path (as two processes would) keep one unbroken chain", async () => {
  await inTemp(async (dir) => {
    const path = join(dir, "receipts.jsonl");
    const a = fileReceiptLog(path);
    const b = fileReceiptLog(path);
    const draft = (n: number) => ({
      intent_id: `si_${String(n).padStart(43, "A")}`, action: "test.x", chain: "base-sepolia", params_digest: `sha256:${"a".repeat(64)}`,
      policy: { ok: true, refusals: [] }, simulation: null, fee_disclosure: null, tx_hash: null, status: "prepared" as const,
      created_at: new Date(T0).toISOString(),
      mandate: { kind: "intent" as const, intent_id: `si_${String(n).padStart(43, "A")}`, action: "test.x", policy_digest: `sha256:${"b".repeat(64)}`, expires_at: new Date(T0).toISOString(), approval: "none" as const },
    });
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).append(draft(i))));
    const lines = await a.read();
    assert.equal(lines.length, 20);
    assert.deepEqual(await a.verify(), { ok: true, broken_at: null });
  });
});
