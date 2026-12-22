import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_FORK_RPC_URL, KitConfigError, loadKitFromEnv, rpcEnvName } from "../src/index.js";
import { repeatedKey } from "../src/config/repeated-key.js";

const fakeClient = (url: string) => ({ url }) as any;

async function dir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "sato-kit-config-"));
}

test("no policy.json → default fork policy, .sato created with a 0600 key, no signer", async () => {
  const cwd = await dir();
  try {
    const l = await loadKitFromEnv({ cwd, env: {}, makeClient: fakeClient });
    assert.equal(l.policyPath, null);
    assert.equal(l.network, "fork");
    assert.equal(l.policy.network, "fork");
    assert.equal(l.signer, null);
    assert.equal(l.rpcUrl("base"), DEFAULT_FORK_RPC_URL);
    const st = await stat(join(cwd, ".sato", "intent.key"));
    assert.equal(st.mode & 0o777, 0o600);
    assert.match((await readFile(join(cwd, ".sato", "intent.key"), "utf8")).trim(), /^[0-9a-f]{64}$/);
    await assert.rejects(l.kit.execute({ intent_id: "si_" + "a".repeat(43) }), /unknown intent_id/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

/** Loads a policy.json with exactly this text. */
async function loadText(text: string) {
  const cwd = await dir();
  try {
    await writeFile(join(cwd, "policy.json"), text);
    return await loadKitFromEnv({ cwd, env: {}, makeClient: fakeClient });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("a key written twice in policy.json is refused at any level, and the error names it", async () => {
  const file = (rest: string) => `{"schema":"sato.policy/v1",${rest}}`;
  const twice: [string, string][] = [
    [file(`"max_per_trade":{"base:USDC":"5","base:USDC":"500"}`), "base:USDC"],
    [file(`"max_per_trade":{"base:USDC":"500","base:USDC":"5"}`), "base:USDC"],
    [file(`"max_per_trade":{"base:USDC":"5","base:USDC":"5"}`), "base:USDC"],
    [file(`"max_per_trade" : { "base:USDC" : "5" ,\n "base:ETH" : "1" ,\n "base:USDC" : "500" }`), "base:USDC"],
    // The same key to JSON, though its text differs.
    [file(`"max_per_trade":{"base:USDC":"5","\\u0062ase:USDC":"500"}`), "base:USDC"],
    [file(`"max_usd_per_trade":5,"max_usd_per_trade":500`), "max_usd_per_trade"],
    [file(`"max_per_trade":{"base:USDC":"5"},"max_per_trade":{}`), "max_per_trade"],
    [`{"schema":"sato.policy/v1","schema":"sato.policy/v1"}`, "schema"],
    // Brackets, commas, colons and quotes inside a text are not structure.
    [file(`"allow_venues":["}","]","{\\"a\\":1,","\\\\"],"max_per_trade":{"base:USDC":"5","base:USDC":"500"}`), "base:USDC"],
    // Under a property the policy does not have, and inside an array.
    [file(`"allow_venues":[{"a":[{"b":1,"b":2}]}]`), "b"],
    [file(`"__proto__":1,"__proto__":2`), "__proto__"],
  ];
  for (const [text, key] of twice) {
    await assert.rejects(loadText(text), (e: Error) => {
      assert.ok(e instanceof KitConfigError, text);
      assert.ok(e.message.endsWith(`policy.json: ${JSON.stringify(key)} is written twice in the same object, and only the last one would count. Keep one.`), e.message);
      return true;
    }, text);
  }
});

test("a key written twice that is long or not plain is refused without being repeated", async () => {
  // As in src/spec/policy.ts: up to 24 letters, digits, "_", ".", ":" and "-" are shown.
  const token = "base:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  for (const key of ["https://rpc.example/v2/madeUpKey", "rpc.example/madeUpKey", "k".repeat(5_000), "k".repeat(25), "base:}", "a b", "", token]) {
    await assert.rejects(loadText(`{"${key}":1,"${key}":2}`), (e: Error) => {
      assert.ok(e instanceof KitConfigError, key);
      assert.ok(e.message.endsWith("policy.json: a key (its name is long or has other characters, so it is not repeated) is written twice in the same object, and only the last one would count. Keep one."), e.message);
      return true;
    }, key);
  }
  await assert.rejects(loadText(`{"${"k".repeat(24)}":1,"${"k".repeat(24)}":2}`), /policy\.json: "k{24}" is written twice/);
});

test("a key that comes up in two different objects, or only as a value, is not written twice", async () => {
  const { policy } = await loadText(`{"schema":"sato.policy/v1","allow_venues":["schema"],"max_per_trade":{"base:USDC":"5","base:ETH":"5"}}`);
  assert.deepEqual(policy.max_per_trade, { "base:USDC": "5", "base:ETH": "5" });
  assert.deepEqual(policy.allow_venues, ["schema"]);
  assert.equal(repeatedKey(`{"a":"a\\":","b":"{\\"a\\":1,\\"a\\":2}","c":["{","\\\\"],"d":"a"}`), null);
  assert.equal(repeatedKey(`[{"a":1},{"a":{"a":[{"a":1},{"a":2}]}},"a","a"]`), null);
  assert.equal(repeatedKey(`"a"`), null);
  assert.equal(repeatedKey(`{}`), null);
});

test("RPC: opts wins over env, env over the fork default; testnet without a URL names the variable", async () => {
  const cwd = await dir();
  try {
    await writeFile(join(cwd, "policy.json"), JSON.stringify({ schema: "sato.policy/v1", network: "testnet" }));
    const env = { [rpcEnvName("base-sepolia")]: "https://env.example/bs" };
    assert.equal(rpcEnvName("base-sepolia"), "SATO_RPC_URL_BASE_SEPOLIA");
    const l = await loadKitFromEnv({ cwd, env, makeClient: fakeClient });
    assert.equal(l.network, "testnet");
    assert.equal(l.rpcUrl("base-sepolia"), "https://env.example/bs");
    assert.throws(() => l.rpcUrl("sepolia"), /SATO_RPC_URL_SEPOLIA/);
    const l2 = await loadKitFromEnv({ cwd, env, rpc: { "base-sepolia": "https://opt.example" }, makeClient: fakeClient });
    assert.equal(l2.rpcUrl("base-sepolia"), "https://opt.example");
    const l3 = await loadKitFromEnv({ cwd, env, rpc: "https://all.example", network: "fork", makeClient: fakeClient });
    assert.equal(l3.network, "fork");
    assert.equal(l3.rpcUrl("sepolia"), "https://all.example");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("network can only be as permissive as the policy file", async () => {
  const cwd = await dir();
  try {
    await assert.rejects(loadKitFromEnv({ cwd, env: {}, network: "mainnet", makeClient: fakeClient }), KitConfigError);
    await assert.rejects(loadKitFromEnv({ cwd, env: {}, network: "testnet", makeClient: fakeClient }), /policy allows "fork"/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a policy file that does not parse is an error, never the default", async () => {
  const cwd = await dir();
  try {
    await writeFile(join(cwd, "policy.json"), JSON.stringify({ schema: "sato.policy/v1", surprise: 1 }));
    await assert.rejects(loadKitFromEnv({ cwd, env: {}, makeClient: fakeClient }), /unknown property/);
    await assert.rejects(loadKitFromEnv({ cwd, env: {}, policyPath: "missing.json", makeClient: fakeClient }), /cannot read policy file/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("signer: only SATO_SIGNER=viem-local-fork, only on fork", async () => {
  const cwd = await dir();
  try {
    const l = await loadKitFromEnv({ cwd, env: { SATO_SIGNER: "viem-local-fork" }, makeClient: fakeClient });
    assert.equal(l.signer?.kind, "viem-local");
    await assert.rejects(loadKitFromEnv({ cwd, env: { SATO_SIGNER: "cdp" }, makeClient: fakeClient }), /not supported/);
    await writeFile(join(cwd, "policy.json"), JSON.stringify({ schema: "sato.policy/v1", network: "testnet" }));
    await assert.rejects(loadKitFromEnv({ cwd, env: { SATO_SIGNER: "viem-local-fork" }, makeClient: fakeClient }), /fork network only/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
