// The owner's stop inside the kit: where it is asked, what it leaves behind, and
// the intent's expiry, which is asked again at the same last step.
// Temp folders only. Every signer is a stub, or a public test key with a mock RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, custom, keccak256 } from "viem";
import type { PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import * as root from "../src/index.js";
import { createKit } from "../src/kit.js";
import type { KitOptions } from "../src/kit.js";
import * as intentEntry from "../src/intent/index.js";
import { endStop, fileStop, readStop, setStop } from "../src/intent/stop-file.js";
import { stopState } from "../src/stop.js";
import type { StopCheck } from "../src/stop.js";
import { UncertainSendError } from "../src/send-errors.js";
import { humanApprove, owsSigner, solanaLocalSigner, viemLocalSigner } from "../src/signers/index.js";
import type { Receipt, UnsignedEvmTx, UnsignedPayload } from "../src/spec/index.js";
import type { AnySigner, Kit, PrepareAction, RpcProvider, SolanaRpc } from "../src/types.js";
import { SECRET, T0, descriptor, okSim, rpc } from "./kit-fixtures.js";
import { PAY, RID, payAction, prep } from "./request-fixtures.js";
import { ACTIONS, SOL_SIG, STORE_KINDS, TTL_MS, TYPED_SIG, capped, inTemp, signedSolTx, spentToday, stubSigner, thrown } from "./spend-fixtures.js";
import type { Stores } from "./spend-fixtures.js";

type Coded = Error & { code?: string; notSent?: boolean };
const KINDS = ["evm_tx", "solana_tx", "typed_data", "safe"] as const;
const offline = (async () => { throw new Error("no network in tests"); }) as typeof fetch;

function kitOn(stores: Stores, signer: AnySigner | undefined, o: Partial<KitOptions> = {}): Kit {
  return createKit({
    policy: capped, rpc, secret: SECRET, clock: () => T0, actions: ACTIONS, signer, ...stores,
    simulate: async () => okSim, simulateSolana: async () => okSim, fetch: offline, ...o,
  });
}
const fileStores = (dir: string) => STORE_KINDS["file store"]!(dir);
const answers = (...stopped: boolean[]): StopCheck => {
  let n = 0;
  return async () => (stopped[Math.min(n++, stopped.length - 1)] ? { stopped: true, reason: "owner" } : { stopped: false });
};
const statuses = async (kit: Kit): Promise<string[]> => (await kit.receipts.read()).map((r: Receipt) => r.status);
function isStopped(e: Coded): void {
  assert.equal(e.name, "KitStoppedError", e.message);
  assert.equal(e.code, "kit_stopped");
  assert.match(e.message, /owner/);
  assert.doesNotMatch(e.message, /resume|stop\.json|\.sato/, "an AI reads it: it names no way to end the stop");
}

// ── before the intent is reserved ───────────────────────────────────────────

for (const [name, make] of Object.entries(STORE_KINDS)) {
  test(`${name}: an intent prepared before the stop is refused at execute, unused and unwritten, and runs once the stop has ended`, async () => {
    for (const kind of KINDS) {
      await inTemp(async (dir) => {
        const log: string[] = [];
        const stores = make(dir);
        const kit = kitOn(stores, stubSigner(log), { stop: fileStop(dir), fetch: (async () => new Response("{}", { status: 201 })) as typeof fetch });
        const { intent_id } = await kit.prepare(`test.spend_${kind}`, { n: 1 });
        await setStop(dir, T0);
        const e = (await thrown(kit.execute({ intent_id }))) as Coded;
        isStopped(e);
        assert.match(e.message, /still unused/);
        assert.match(e.message, new RegExp(new Date(T0).toISOString()));
        assert.deepEqual(log, []);
        assert.deepEqual(await statuses(kit), ["prepared"]);
        if (stores.intents.consumed) assert.equal(await stores.intents.consumed(intent_id), false);
        await endStop(dir);
        assert.equal((await kit.execute({ intent_id })).status, "executed");
        assert.equal(log.length, 1);
      });
    }
  });
}

test("prepare is refused while stopped, before the build, and stores nothing; a stop during the build hands out no payload", async () => {
  await inTemp(async (dir) => {
    const built = { count: 0 };
    const kit = kitOn(fileStores(dir), stubSigner([]), { actions: [payAction("test.pay", built)], stop: fileStop(dir) });
    await setStop(dir);
    isStopped(await thrown(prep(kit, PAY, undefined)));
    isStopped(await thrown(prep(kit, PAY)));
    assert.equal(built.count, 0);
    await endStop(dir);
    const during = { count: 0, hold: async () => { await setStop(dir); } };
    const second = kitOn(fileStores(dir), stubSigner([]), { actions: [payAction("test.pay", during)], stop: fileStop(dir) });
    for (const opts of [undefined, { request_id: RID }]) {
      isStopped(await thrown(prep(second, PAY, opts)));
      await endStop(dir);
    }
    assert.deepEqual(await readdir(dir), [], "no intent, no request, no receipt");
  });
});

test("with a request_id, a stop set while prepare waits for the lock is seen before the intent is stored", async () => {
  await inTemp(async (dir) => {
    const stores = fileStores(dir);
    let reads = 0;
    let stopOnRead = 0;
    // prepare looks the id up at its start and again under the lock.
    const intents = { ...stores.intents, getRequest: async (id: string) => { const r = await stores.intents.getRequest!(id); if (++reads === stopOnRead) await setStop(dir); return r; } };
    const kit = () => kitOn({ ...stores, intents }, stubSigner([]), { actions: [payAction("test.pay", { count: 0 })], stop: fileStop(dir) });
    stopOnRead = 2;
    isStopped(await thrown(prep(kit(), PAY)));
    assert.equal(reads, 2);
    assert.deepEqual(await stores.receipts.read(), []);
    assert.equal(await stores.intents.getRequest!(RID), null);
    await endStop(dir);
    assert.equal((await prep(kit(), PAY)).request?.replayed, false, "the request_id can be tried again");
  });
});

test("the kit asks each time: a stop that comes, goes and comes back is seen at each call", async () => {
  await inTemp(async (dir) => {
    const kit = kitOn(fileStores(dir), stubSigner([]), { stop: fileStop(dir), policy: { ...capped, max_usd_per_day: 10_000 } });
    for (let i = 0; i < 3; i++) {
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: i });
      await setStop(dir);
      isStopped(await thrown(kit.execute({ intent_id })));
      await endStop(dir);
      const fresh = await kit.prepare("test.spend_evm_tx", { n: 100 + i });
      assert.equal((await kit.execute({ intent_id: fresh.intent_id })).status, "executed");
    }
  });
});

// ── the last step before the signer ─────────────────────────────────────────

/** A signer of each route execute has. */
const ROUTES: Array<[string, (typeof KINDS)[number], (log: string[]) => AnySigner]> = [
  ["evm_tx", "evm_tx", (log) => stubSigner(log)],
  ["typed_data", "typed_data", (log) => stubSigner(log)],
  ["safe", "safe", (log) => stubSigner(log)],
  ["solana, sent by the signer", "solana_tx", (log) => stubSigner(log)],
  ["solana, signed by the signer", "solana_tx", (log) => stubSigner(log, { sendSolanaTransaction: undefined, async signSolanaTransaction() { log.push("solana_sign"); return signedSolTx(); } })],
];
const quietRpc = () => { const calls: string[] = []; return { calls, solanaRpc: () => ({ async request(m: string) { calls.push(m); return SOL_SIG; } }) }; };

for (const [route, kind, make] of ROUTES) {
  test(`${route}: a stop found after the intent was reserved keeps it from the signer, and frees its USD`, async () => {
    const log: string[] = [];
    const stores = STORE_KINDS["memory store"]!("");
    const { calls, solanaRpc } = quietRpc();
    const { intent_id } = await kitOn(stores, make(log), { solanaRpc }).prepare(`test.spend_${kind}`, { n: 1 });
    const kit = kitOn(stores, make(log), { solanaRpc, stop: answers(false, true) });
    const e = (await thrown(kit.execute({ intent_id }))) as Coded;
    isStopped(e);
    assert.equal(e.notSent, true);
    assert.match(e.message, /Nothing was signed or sent/);
    assert.deepEqual([log, calls], [[], []]);
    assert.deepEqual(await statuses(kit), ["prepared", "refused"]);
    const open = kitOn(stores, make(log));
    assert.equal(await spentToday(open), 0);
    assert.match((await thrown(open.execute({ intent_id }))).message, /already used/);
  });

  test(`${route}: an intent that expires after it was reserved is not signed`, async () => {
    const log: string[] = [];
    let now = T0;
    const stores = STORE_KINDS["memory store"]!("");
    const slow = { ...stores.intents, consume: async (id: string) => { const r = await stores.intents.consume(id); now = T0 + TTL_MS; return r; } };
    const { calls, solanaRpc } = quietRpc();
    const kit = kitOn({ ...stores, intents: slow }, make(log), { solanaRpc, clock: () => now });
    const { intent_id } = await kit.prepare(`test.spend_${kind}`, { n: 1 });
    const e = await thrown(kit.execute({ intent_id }));
    assert.match(e.message, /expired at .* before it was signed.*nothing was signed or sent/i);
    assert.deepEqual([log, calls], [[], []]);
    assert.deepEqual(await statuses(kit), ["prepared", "refused"]);
  });
}

// ── after a person approved ─────────────────────────────────────────────────

test("a stop or an expiry while a person decides: their yes is not signed, also through two approvals", async () => {
  for (const [route, kind, make] of ROUTES) {
    for (const what of ["stop", "expiry", "nested stop"] as const) {
      await inTemp(async (dir) => {
        const log: string[] = [];
        let now = T0;
        let asked = 0;
        const approve = async () => {
          asked += 1;
          if (what === "expiry") now = T0 + TTL_MS;
          else if (what === "stop" || asked === 2) await setStop(dir);
          return true;
        };
        const one = humanApprove(make(log), approve);
        const { solanaRpc, calls } = quietRpc();
        const kit = kitOn(fileStores(dir), what === "nested stop" ? humanApprove(one, approve) : one, { stop: fileStop(dir), clock: () => now, solanaRpc });
        const { intent_id } = await kit.prepare(`test.spend_${kind}`, { n: 1 });
        const e = (await thrown(kit.execute({ intent_id }))) as Coded;
        if (what === "expiry") assert.match(e.message, /expired at/, route);
        else isStopped(e);
        assert.deepEqual([log, calls], [[], []], `${route}, ${what}`);
        assert.deepEqual(await statuses(kit), ["prepared", "refused"]);
      });
    }
  }
});

test("an approval in time, with no stop, is signed as before", async () => {
  await inTemp(async (dir) => {
    const log: string[] = [];
    const kit = kitOn(fileStores(dir), humanApprove(stubSigner(log), async () => true), { stop: fileStop(dir) });
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    const r = await kit.execute({ intent_id });
    assert.deepEqual([r.status, r.mandate.approval, log],["executed", "human", ["evm_tx"]]);
  });
});

// ── between signing and sending ─────────────────────────────────────────────

test("a stop while the signer signs: the kit does not send the signature, and the intent stays uncertain and counted", async () => {
  for (const kind of ["safe", "solana_tx"] as const) {
    await inTemp(async (dir) => {
      const sent: string[] = [];
      const signer = stubSigner([], {
        sendSolanaTransaction: undefined,
        async signTypedData() { await setStop(dir); return TYPED_SIG; },
        async signSolanaTransaction() { await setStop(dir); return signedSolTx(); },
      });
      const kit = kitOn(fileStores(dir), signer, {
        stop: fileStop(dir),
        fetch: (async (u: unknown) => { sent.push(String(u)); return new Response("{}", { status: 201 }); }) as typeof fetch,
        solanaRpc: () => ({ async request(m) { sent.push(m); return SOL_SIG; } }),
      });
      const { intent_id } = await kit.prepare(`test.spend_${kind}`, { n: 1 });
      const e = (await thrown(kit.execute({ intent_id }))) as UncertainSendError;
      assert.ok(e instanceof UncertainSendError, e.message);
      assert.match(e.message, /did not send what was signed/);
      isStopped(e.cause as Coded);
      assert.equal((e.cause as Coded).notSent, false);
      assert.deepEqual(sent, [], kind);
      assert.deepEqual(await statuses(kit), ["prepared", "failed"]);
      await endStop(dir);
      assert.equal(await spentToday(kit), 60);
      assert.match((await thrown(kit.execute({ intent_id }))).message, /already used/);
    });
  }
});

const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const; // anvil's public test key
function mockEvm(on: string, then: () => Promise<unknown>): { rpc: RpcProvider; calls: string[] } {
  const calls: string[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
    calls.push(method);
    if (method === on) await then();
    switch (method) {
      case "eth_chainId": return "0x14a34";
      case "eth_getTransactionCount": return "0x0";
      case "eth_estimateGas": return "0x5208";
      case "eth_gasPrice": case "eth_maxPriorityFeePerGas": return "0x3b9aca00";
      case "eth_getBlockByNumber": return { baseFeePerGas: "0x3b9aca00", number: "0x1", hash: "0x" + "11".repeat(32), timestamp: "0x1", transactions: [] };
      case "eth_sendRawTransaction": return keccak256(params![0] as `0x${string}`);
      default: throw Object.assign(new Error("mock rpc: method not found " + method), { code: -32601 });
    }
  };
  const client = createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }) as PublicClient;
  return { rpc: (() => client) as RpcProvider, calls };
}

test("viem-local and OWS: a stop while the signer reads the chain is seen before the broadcast", async () => {
  for (const name of ["viem-local", "ows"] as const) {
    // Only viem-local asks the RPC for its chain id.
    for (const on of ["never", ...(name === "viem-local" ? ["eth_chainId"] : []), "eth_estimateGas"]) {
      await inTemp(async (dir) => {
        const m = mockEvm(on, () => setStop(dir));
        const signer = name === "ows" ? owsSigner({ wallet: privateKeyToAccount(TEST_KEY), rpc: m.rpc }) : viemLocalSigner({ privateKey: TEST_KEY, rpc: m.rpc });
        const kit = kitOn(fileStores(dir), signer, { stop: fileStop(dir) });
        const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
        const run = kit.execute({ intent_id });
        if (on === "never") {
          assert.equal((await run).status, "executed");
          assert.ok(m.calls.includes("eth_sendRawTransaction"));
          return;
        }
        const e = (await thrown(run)) as Coded;
        assert.ok(!m.calls.includes("eth_sendRawTransaction"), `${name}, ${on}: broadcast`);
        if (e instanceof UncertainSendError) {
          isStopped(e.cause as Coded);
          assert.match(e.message, /did not send what was signed/);
          assert.deepEqual(await statuses(kit), ["prepared", "failed"]);
        } else {
          isStopped(e); // viem-local asks the RPC for its chain id before anything is signed
          assert.deepEqual([name, on, await statuses(kit)], ["viem-local", "eth_chainId", ["prepared", "refused"]]);
        }
      });
    }
  }
});

test("viem-local and OWS: a stop found at the broadcast is final for that send, also when it ends before viem asks again", async () => {
  for (const name of ["viem-local", "ows"] as const) {
    const run = async (stopAt: number, dir: string) => {
      let asked = 0;
      const m = mockEvm("never", async () => {});
      const signer = name === "ows" ? owsSigner({ wallet: privateKeyToAccount(TEST_KEY), rpc: m.rpc }) : viemLocalSigner({ privateKey: TEST_KEY, rpc: m.rpc });
      const stop = async () => (++asked === stopAt ? { stopped: true as const, reason: "owner" as const } : { stopped: false as const });
      const kit = kitOn(fileStores(dir), signer, { stop });
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      const result = await kit.execute({ intent_id }).then(() => null, (e: Coded) => e);
      return { asked, result, sent: m.calls.includes("eth_sendRawTransaction") };
    };
    await inTemp(async (dir) => {
      const free = await run(0, join(dir, "a"));
      assert.deepEqual([free.result, free.sent], [null, true]);
      const caught = await run(free.asked, join(dir, "b")); // stopped at the last ask only: the one before the broadcast
      assert.equal(caught.sent, false, name);
      assert.ok(caught.result instanceof UncertainSendError);
      isStopped(caught.result.cause as Coded);
    });
  }
});

test("a caller's signer that sends again after a timeout: a refusal of the second try leaves the send uncertain and counted", async () => {
  for (const what of ["stop", "expiry", "rpc"] as const) {
    await inTemp(async (dir) => {
      let now = T0;
      let down = false;
      const m = mockEvm("eth_sendRawTransaction", async () => { throw new Error("timeout"); });
      const inner = viemLocalSigner({ privateKey: TEST_KEY, rpc: ((chain: never) => {
        if (down) throw new Error("rpc down");
        return m.rpc(chain);
      }) as RpcProvider });
      const second: Coded[] = [];
      const again: AnySigner = {
        ...inner,
        async sendTransaction(tx: UnsignedEvmTx) {
          try {
            return await inner.sendTransaction(tx);
          } catch {
            if (what === "stop") await setStop(dir);
            else if (what === "expiry") now = T0 + TTL_MS;
            else down = true;
            return inner.sendTransaction(tx).catch((e: Coded) => { second.push(e); throw e; });
          }
        },
      };
      const kit = kitOn(fileStores(dir), again, { stop: fileStop(dir), clock: () => now });
      const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
      const e = (await thrown(kit.execute({ intent_id }))) as UncertainSendError;
      assert.ok(m.calls.includes("eth_sendRawTransaction"), "the first try reached the broadcast");
      assert.ok(e instanceof UncertainSendError, `${what}: ${e.message}`);
      assert.deepEqual([second.length, e.cause === second[0]], [1, true]);
      if (what !== "rpc") { // the kit's own refusals; the signer's own error only speaks for the second call
        assert.equal(second[0]?.notSent, false);
        assert.match(e.message, /not signed again.*may have been sent/);
        assert.doesNotMatch(e.message, /nothing was signed/i);
      }
      if (what === "stop") isStopped(e.cause as Coded);
      assert.deepEqual(await statuses(kit), ["prepared", "failed"], what);
      await endStop(dir);
      now = T0;
      assert.equal(await spentToday(kit), 60);
    });
  }
});

test("solana-local, which signs and sends itself: a stop during its genesis check signs nothing, a later one sends nothing", async () => {
  const k = await import("@solana/kit");
  for (const later of [false, true]) {
    const calls: string[] = [];
    let on = false;
    const solanaRpc: SolanaRpc = { async request(m) { calls.push(m); on = !later; return m === "getGenesisHash" ? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" : SOL_SIG; } };
    const signer = solanaLocalSigner({ generate: true, rpc: () => solanaRpc });
    const payer = await signer.publicKey();
    const blockhash = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn";
    const msg = k.pipe(
      k.createTransactionMessage({ version: 0 }),
      (x) => k.setTransactionMessageFeePayer(k.address(payer), x),
      (x) => k.setTransactionMessageLifetimeUsingBlockhash({ blockhash: k.blockhash(blockhash), lastValidBlockHeight: 100n }, x),
    );
    const unsigned: UnsignedPayload = {
      kind: "solana_tx", chain: "solana-devnet", fee_payer: payer, recent_blockhash: blockhash, last_valid_block_height: 100,
      transaction_base64: k.getBase64EncodedWireTransaction(k.compileTransaction(msg)),
    };
    const action: PrepareAction = {
      descriptor: descriptor("test.sol", ["sign", "broadcast"]),
      build: async () => ({
        params: {}, unsigned, summary: "s", fee_disclosure: null,
        facts: { action: "test.sol", chain: "solana-devnet", network: "fork", usd_value: 60, usd_spent_today: 0 },
      }),
    };
    // Asked at prepare (twice), before the reservation, by the kit before the signer, by the signer before it signs, and before it sends.
    let asked = 0;
    const stop: StopCheck = async () => { asked += 1; return on || (later && asked === 6) ? { stopped: true, reason: "owner" } : { stopped: false }; };
    const kit = kitOn(STORE_KINDS["memory store"]!(""), signer, { actions: [action], stop });
    const { intent_id } = await kit.prepare("test.sol", {});
    const e = (await thrown(kit.execute({ intent_id }))) as Coded;
    isStopped((later ? e.cause : e) as Coded);
    assert.deepEqual(calls, ["getGenesisHash"]);
    assert.deepEqual(await statuses(kit), ["prepared", later ? "failed" : "refused"]);
  }
});

// ── what went out before the stop ───────────────────────────────────────────

test("an uncertain send stays uncertain and reserved through stop and resume, and can be looked up while stopped", async () => {
  await inTemp(async (dir) => {
    const signer = stubSigner([], { async sendTransaction() { throw new Error("timeout after broadcast"); } });
    const kit = kitOn(fileStores(dir), signer, { actions: [payAction("test.pay", { count: 0 }), ...ACTIONS], stop: fileStop(dir) });
    const { intent_id } = await prep(kit, PAY);
    assert.ok((await thrown(kit.execute({ intent_id }))) instanceof UncertainSendError);
    const before = await kit.receipts.read();
    await setStop(dir);
    const looked = await prep(kit, PAY);
    assert.deepEqual([looked.intent_id, looked.request?.replayed, looked.request?.state], [intent_id, true, "uncertain"]);
    assert.match((await thrown(kit.execute({ intent_id }))).message, /already used/);
    assert.deepEqual(await kit.receipts.read(), before, "the stop writes no receipt");
    await endStop(dir);
    assert.deepEqual(await kit.receipts.read(), before);
    assert.equal(await spentToday(kit), 60);
    assert.equal((await prep(kit, PAY)).request?.state, "uncertain");
  });
});

test("a stop set while the signer sends does not touch that send: its outcome is recorded as it came back", async () => {
  await inTemp(async (dir) => {
    const signer = stubSigner([], { async sendTransaction() { await setStop(dir); return { tx_hash: `0x${"c".repeat(64)}` }; } });
    const kit = kitOn(fileStores(dir), signer, { stop: fileStop(dir) });
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    assert.equal((await kit.execute({ intent_id })).status, "executed");
    assert.deepEqual(await statuses(kit), ["prepared", "executed"]);
  });
});

test("an intent that expired during the stop is refused after it, and a fresh one runs", async () => {
  await inTemp(async (dir) => {
    let now = T0;
    const kit = kitOn(fileStores(dir), stubSigner([]), { stop: fileStop(dir), clock: () => now });
    const { intent_id } = await kit.prepare("test.spend_evm_tx", { n: 1 });
    await setStop(dir);
    isStopped(await thrown(kit.execute({ intent_id })));
    now = T0 + TTL_MS;
    await endStop(dir);
    assert.match((await thrown(kit.execute({ intent_id }))).message, /expired/);
    const fresh = await kit.prepare("test.spend_evm_tx", { n: 2 });
    assert.equal((await kit.execute({ intent_id: fresh.intent_id })).status, "executed");
  });
});

// ── the stop file ───────────────────────────────────────────────────────────

test("no file means not stopped; any file under that name means stopped, whatever is in it", async () => {
  await inTemp(async (dir) => {
    assert.deepEqual(await readStop(dir), { stopped: false });
    assert.deepEqual(await readStop(join(dir, "no", "such")), { stopped: false });
    const at = join(dir, "stop.json");
    const good = { schema: "sato.kit-stop/v1", stopped_at: "2026-09-26T12:00:00.000Z" };
    for (const text of [
      "", "{", "null", "[]", "false", '"x"', "{}", JSON.stringify({ stopped: false }), JSON.stringify({ ...good, schema: "sato.kit-stop/v2" }),
      JSON.stringify({ ...good, stopped_at: "yesterday" }), JSON.stringify({ ...good, stopped_at: 5 }), JSON.stringify(good).slice(0, 40), JSON.stringify(good) + " ".repeat(5000), "\u0000\uFFFD",
    ]) {
      await writeFile(at, text);
      assert.deepEqual(await readStop(dir), { stopped: true, reason: "unreadable" }, JSON.stringify(text.slice(0, 60)));
      const kit = kitOn(fileStores(dir), stubSigner([]), { stop: fileStop(dir) });
      const e = await thrown(kit.prepare("test.spend_evm_tx", { n: 1 }));
      isStopped(e);
      assert.match(e.message, /cannot be read/);
    }
    await writeFile(at, JSON.stringify(good));
    assert.deepEqual(await readStop(dir), { stopped: true, reason: "owner", since: good.stopped_at });
    await writeFile(at, "{");
    await setStop(dir, T0);
    assert.deepEqual(await readStop(dir), { stopped: true, reason: "owner", since: new Date(T0).toISOString() }, "stopping again repairs a damaged file");
  });
});

test("a folder, a link to nowhere, a pipe, a file that cannot be read and a path that cannot be reached all count as stopped", async (t) => {
  const make: Record<string, (at: string, dir: string) => Promise<unknown>> = {
    folder: (at) => mkdir(at),
    "link to nowhere": (at, dir) => symlink(join(dir, "gone"), at),
    pipe: async (at) => assert.equal(spawnSync("mkfifo", [at]).status, 0),
    ...(process.getuid?.() === 0 ? {} : { "no read permission": async (at: string) => { await writeFile(at, "{}"); await chmod(at, 0o000); } }),
  };
  for (const [name, put] of Object.entries(make)) {
    await t.test(name, () => inTemp(async (dir) => {
      await put(join(dir, "stop.json"), dir);
      assert.deepEqual(await readStop(dir), { stopped: true, reason: "unreadable" });
    }));
  }
  await t.test("a file where the folder should be", () => inTemp(async (dir) => {
    await writeFile(join(dir, "f"), "x");
    assert.deepEqual(await readStop(join(dir, "f")), { stopped: true, reason: "unreadable" });
  }));
  await t.test("a folder that cannot be entered", { skip: process.getuid?.() === 0 }, () => inTemp(async (dir) => {
    await mkdir(join(dir, "s"));
    await chmod(join(dir, "s"), 0o000);
    try {
      assert.deepEqual(await readStop(join(dir, "s")), { stopped: true, reason: "unreadable" });
    } finally {
      await chmod(join(dir, "s"), 0o700);
    }
  }));
});

test("the stop is written whole: a reader never sees part of one, nothing is left over, and only the owner may read it", async () => {
  await inTemp(async (dir) => {
    await setStop(dir);
    let writing = true;
    const reader = (async () => {
      let reads = 0;
      while (writing) { const s = await readStop(dir); assert.ok(s.stopped && s.reason === "owner", JSON.stringify(s)); reads += 1; }
      return reads;
    })();
    for (let i = 0; i < 15; i++) await Promise.all([setStop(dir), setStop(dir)]);
    writing = false;
    assert.ok((await reader) > 0);
    assert.deepEqual(await readdir(dir), ["stop.json"]);
    assert.equal((await stat(join(dir, "stop.json"))).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dir, "stop.json"), "utf8"))), ["schema", "stopped_at"]);
  });
});

test("a stop that cannot be written throws and leaves nothing; one that cannot be ended throws and stays", async () => {
  await inTemp(async (dir) => {
    await mkdir(join(dir, "a", "stop.json"), { recursive: true });
    await assert.rejects(setStop(join(dir, "a")));
    await assert.rejects(endStop(join(dir, "a")));
    assert.deepEqual(await readdir(join(dir, "a")), ["stop.json"], "no half-written file");
    assert.equal((await readStop(join(dir, "a"))).stopped, true);
    await writeFile(join(dir, "f"), "x");
    await assert.rejects(setStop(join(dir, "f")));
  });
});

test("ending a stop that is not there changes nothing, and two at once both succeed", async () => {
  await inTemp(async (dir) => {
    assert.deepEqual(await endStop(dir), { stopped: false });
    assert.deepEqual(await endStop(join(dir, "none")), { stopped: false });
    await setStop(dir);
    await Promise.all([endStop(dir), endStop(dir)]);
    assert.deepEqual(await readStop(dir), { stopped: false });
  });
});

// ── kits built in code ──────────────────────────────────────────────────────

test("only exactly { stopped: false } lets the kit go on: any other answer or an error counts as stopped", async () => {
  const odd: unknown[] = [undefined, null, {}, false, { stopped: 0 }, { stopped: "false" }, { stopped: null }, { stopped: true }, { stopped: true, reason: "x" }];
  for (const value of odd) {
    const stop = (async () => value) as unknown as StopCheck;
    assert.equal((await stopState(stop)).stopped, true, JSON.stringify(value));
    isStopped(await thrown(kitOn(STORE_KINDS["memory store"]!(""), stubSigner([]), { stop }).prepare("test.spend_evm_tx", { n: 1 })));
  }
  for (const stop of [async () => { throw new Error("https://secret.example/key"); }, () => { throw new Error("x"); }, null, "no"] as unknown as StopCheck[]) {
    const e = await thrown(kitOn(STORE_KINDS["memory store"]!(""), stubSigner([]), { stop }).prepare("test.spend_evm_tx", { n: 1 }));
    isStopped(e);
    assert.doesNotMatch(e.message, /secret/);
  }
  assert.throws(() => fileStop(""), /\.sato/);
});

test("a kit built in code without `stop` has none and does not see the file; with one never set, nothing it returns or writes differs", async () => {
  await inTemp(async (dir) => {
    await setStop(dir);
    const without = kitOn(fileStores(dir), stubSigner([]));
    assert.ok(!("stopState" in without));
    assert.deepEqual(Object.keys(without).sort(), ["describe", "execute", "outcome", "payment", "prepare", "read", "receipts", "search"]);
    const { intent_id } = await without.prepare("test.spend_evm_tx", { n: 1 });
    assert.equal((await without.execute({ intent_id })).status, "executed");
  });
  const seen: unknown[] = [];
  for (const withStop of [false, true]) {
    await inTemp(async (dir) => {
      const kit = kitOn(fileStores(dir), stubSigner([]), withStop ? { stop: fileStop(dir) } : {});
      if (withStop) assert.deepEqual(await kit.stopState!(), { stopped: false });
      const p = await kit.prepare("test.spend_evm_tx", { n: 1 });
      const r = await kit.execute({ intent_id: p.intent_id });
      const plain = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(p.intent_id, "ID").replace(/"((?:prev_)?hash)":"sha256:\w+"/g, '"$1":"H"')) as unknown; // the chain covers the random id
      seen.push([plain(p), plain(r), plain(await kit.receipts.read()), (await readdir(dir)).sort()]);
    });
  }
  assert.deepEqual(seen[0], seen[1]);
});

test("the package exports the stop and no way to end one", () => {
  for (const entry of [root, intentEntry] as Record<string, unknown>[]) {
    assert.equal(typeof entry.fileStop, "function");
    assert.equal(typeof entry.setStop, "function");
    assert.ok(!Object.keys(entry).some((k) => /endStop|resume|clearStop/i.test(k)));
  }
  assert.equal(typeof (root as Record<string, unknown>).KitStoppedError, "function");
  assert.equal(typeof (root as Record<string, unknown>).stopErrorDetails, "function");
});
