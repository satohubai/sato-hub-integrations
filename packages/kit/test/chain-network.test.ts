import { test } from "node:test";
import assert from "node:assert/strict";
import { chainNetwork, networkFact } from "../src/policy/chain-network.js";
import { SWAP_CHAINS } from "../src/actions/_util.js";
import { ERC8004_CHAINS } from "../src/actions/erc8004_lookup.js";
import { ODA_CHAINS } from "../src/spec/index.js";
import type { OdaChain } from "../src/spec/index.js";

test("every ODA chain is on the network its name says", () => {
  // Written out again on purpose: a wrong entry in the table fails here.
  const testnets = ["sepolia", "base-sepolia", "arbitrum-sepolia", "optimism-sepolia", "solana-devnet"];
  const mainnets = ["ethereum", "base", "arbitrum", "optimism", "polygon", "solana", "bnb"];
  assert.deepEqual([...testnets, ...mainnets].sort(), [...ODA_CHAINS].sort());
  for (const c of testnets) assert.equal(chainNetwork(c), "testnet", c);
  for (const c of mainnets) assert.equal(chainNetwork(c), "mainnet", c);
});

test("a table that leaves out a chain does not type-check", () => {
  // @ts-expect-error a Record over OdaChain needs every chain
  const partial = { base: "mainnet" } as const satisfies Record<OdaChain, "mainnet" | "testnet">;
  assert.ok(partial);
});

test("an unknown chain counts as mainnet, including names every object inherits", () => {
  for (const c of ["", "BASE-SEPOLIA", "base-goerli", "avalanche", "eip155:84532", "constructor", "toString", "__proto__"]) {
    assert.equal(chainNetwork(c), "mainnet", c);
  }
  assert.equal(chainNetwork(undefined as unknown as string), "mainnet");
});

test("networkFact: the chain decides under testnet and mainnet; a fork policy stays fork", () => {
  for (const policy of ["testnet", "mainnet"] as const) {
    assert.equal(networkFact(policy, "base"), "mainnet");
    assert.equal(networkFact(policy, "base-sepolia"), "testnet");
    // two chains (a bridge): one mainnet on either side makes it mainnet
    assert.equal(networkFact(policy, "base-sepolia", "base"), "mainnet");
    assert.equal(networkFact(policy, "base", "base-sepolia"), "mainnet");
    assert.equal(networkFact(policy, "base-sepolia", "sepolia"), "testnet");
  }
  assert.equal(networkFact("fork", "base"), "fork");
  assert.equal(networkFact("fork", "nowhere"), "fork");
});

test("swap, bridge and erc8004.register admit mainnets only today", () => {
  // If a testnet joins either list, add its testnet cases to network-fact.test.ts.
  for (const c of [...SWAP_CHAINS, ...ERC8004_CHAINS]) assert.equal(chainNetwork(c), "mainnet", c);
});
