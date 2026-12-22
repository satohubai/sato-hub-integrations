// An action that needs an EVM account, on a kit whose signer has none: the error
// names the signer and what it supports. Offline: no action here reaches an RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { erc20ActionProvider } from "@coinbase/agentkit";
import { z as z3 } from "zod/v3";
import { fromAgentKitProvider } from "../src/adapters/agentkit.js";
import { fromGoatPlugin } from "../src/adapters/goat.js";
import type { GoatPlugin } from "../src/adapters/goat.js";
import { createKit } from "../src/kit.js";
import { coreActions } from "../src/index.js";
import { humanApprove, solanaLocalSigner } from "../src/signers/index.js";
import { noEvmAccount } from "../src/signers/family.js";
import type { ActionContext, AnySigner, PrepareAction } from "../src/types.js";
import { SECRET, T0, descriptor, policy, rpc } from "./kit-fixtures.js";
import { stubSigner, thrown } from "./spend-fixtures.js";

const TOKEN = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const DEST = "0x2222222222222222222222222222222222222222";
const goat: GoatPlugin = {
  name: "erc20", supportsChain: () => true, supportsSmartWallets: () => true,
  getTools: async () => [{ name: "transfer", description: "Transfer a token", parameters: z3.object({ to: z3.string() }), execute: async () => assert.fail("no account, so it must not run") }],
} as unknown as GoatPlugin;

const kitOf = (actions: Parameters<typeof createKit>[0]["actions"], signer?: AnySigner) =>
  createKit({ policy, rpc, secret: SECRET, clock: () => T0, actions, signer, fetch: (async () => { throw new Error("no network in tests"); }) as typeof fetch });

const NAMED = /\. The configured signer "solana-local" has no EVM account; it supports: Solana \(sign a transaction without sending it\)$/;

test("Safe and AgentKit actions name a configured signer that has no EVM account", async () => {
  const agentkit = fromAgentKitProvider(erc20ActionProvider(), { chain: "base" }).actions;
  const cases: Array<[string, unknown, Parameters<typeof createKit>[0]["actions"], RegExp]> = [
    ["safe.propose", { chain: "base-sepolia", safe_address: DEST, call: { to: DEST, value: "0" } }, coreActions(), /no signer configured; pass signer \(an owner's address\)/],
    ["agentkit.erc20.transfer", { amount: "2.5", tokenAddress: TOKEN, destinationAddress: DEST }, agentkit, /no sender; configure a signer or pass \{ from \}/],
  ];
  for (const [id, input, actions, asks] of cases) {
    const named = await thrown(kitOf(actions, solanaLocalSigner({ generate: true })).prepare(id, input));
    assert.match(named.message, asks, id);
    assert.match(named.message, NAMED, id);
    // With no signer at all there is nothing to name.
    const none = await thrown(kitOf(actions).prepare(id, input));
    assert.match(none.message, asks, id);
    assert.doesNotMatch(none.message, /configured signer "/, id);
  }
});

test("GOAT: the same, for a plugin tool", async () => {
  const { actions, not_consumable } = await fromGoatPlugin(goat, { chain: "base" });
  assert.deepEqual(not_consumable, []);
  const e = await thrown(kitOf(actions, solanaLocalSigner({ generate: true })).prepare("goat.erc20.transfer", { to: DEST }));
  assert.match(e.message, /no sender; configure a signer or pass \{ from \}/);
  assert.match(e.message, NAMED);
});

test("an action sees the signer it was configured with, and ctx.signer only when that has an EVM account", async () => {
  const seen: Array<Pick<ActionContext, "signer" | "configuredSigner">> = [];
  const look: PrepareAction<object> = { descriptor: descriptor("test.look", ["sign"]), async build(_input, ctx) { seen.push({ signer: ctx.signer, configuredSigner: ctx.configuredSigner }); throw new Error("seen"); } };
  const solana = solanaLocalSigner({ generate: true });
  const evm = stubSigner([]);
  for (const signer of [solana, evm, undefined]) await thrown(kitOf([look], signer).prepare("test.look", {}));
  assert.ok(seen[0]!.configuredSigner === solana && seen[0]!.signer === undefined);
  assert.ok(seen[1]!.configuredSigner === evm && seen[1]!.signer === evm);
  assert.deepEqual(seen[2], { signer: undefined, configuredSigner: undefined });
});

test("noEvmAccount names the signer as it is wrapped, and says nothing for one with an EVM account", () => {
  const solana = solanaLocalSigner({ generate: true, rpc: () => ({ request: async () => null }) });
  assert.equal(noEvmAccount({ configuredSigner: humanApprove(solana, async () => true) }),
    '. The configured signer "human-approve" has no EVM account; it supports: Solana (send a transaction, sign a transaction without sending it)');
  assert.equal(noEvmAccount({ configuredSigner: stubSigner([]) }), "");
  assert.equal(noEvmAccount({}), "");
  // A signer that has the methods and states it serves no EVM family.
  const said = Object.assign(stubSigner([]), { signerDescription: { families: {} } });
  assert.match(noEvmAccount({ configuredSigner: said }), /has no EVM account; it supports: nothing the kit can use$/);
});
