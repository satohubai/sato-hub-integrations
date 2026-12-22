// ACTIONS builder. token.approvals.revoke — the half of token_approvals.ts that
// builds a transaction, in a file of its own so research does not load it.
//
// revoke is a prepare: ERC-20 approve(spender, 0), or ERC-721/1155
// setApprovalForAll(operator, false). It returns an unsigned evm_tx the kit
// simulates, runs through the pre-flight and hands to execute(intent_id).
// A revoke transfers no tokens; its pre-flight facts name the token (as
// contract) and the spender.
import { encodeFunctionData, erc20Abi } from "viem";
import { ACTION_SCHEMA_ID, odaIdToToolName } from "../spec/index.js";
import type { ActionDescriptor, UnsignedEvmTx } from "../spec/index.js";
import type { ActionContext, PrepareAction, PrepareBuild } from "../types.js";
import { networkFact } from "../policy/chain-network.js";
import { EVM_CHAINS, EVM_CHAIN_IDS, VIEM_PIN, address, addressSchema, chainSchema, evmChain, obj } from "./_util.js";
import type { EvmChain } from "./_util.js";
import { OPERATOR_ABI, TOKEN_REVOKE_FIXTURES, kindOf, kindSchema } from "./token_approvals.js";
import type { ApprovalKind } from "./token_approvals.js";

const REVOKE_ID = "token.approvals.revoke";

export type TokenRevokeParams = { chain: EvmChain; owner: string; token: string; spender: string; kind: ApprovalKind; current: string | null };

export function tokenApprovalsRevokeDescriptor(): ActionDescriptor {
  return {
    schema: ACTION_SCHEMA_ID,
    id: REVOKE_ID,
    name: odaIdToToolName(REVOKE_ID),
    version: "0.1.0",
    title: "Prepare an approval revoke",
    description:
      "Builds the unsigned transaction that withdraws one approval: ERC-20 approve(spender, 0), or ERC-721/ERC-1155 setApprovalForAll(operator, false). It transfers no tokens. It returns an intent to review and runs the policy pre-flight, naming the token and the spender; nothing is sent until execute hands it to your signer.",
    effects: ["sign", "broadcast"],
    custody: { reads_key: false, sends_key: false, moves_funds: "with_approval" },
    chains: [...EVM_CHAINS],
    input_schema: {
      type: "object",
      properties: {
        chain: chainSchema(EVM_CHAINS),
        owner: addressSchema("The address that granted the approval; it signs the revoke."),
        token: addressSchema("The token contract."),
        spender: addressSchema("The spender or operator to revoke."),
        kind: kindSchema,
      },
      required: ["chain", "owner", "token", "spender"],
      additionalProperties: false,
    },
    output_schema: {
      type: "object",
      description: "A PreparedIntent (sato.action/v1 intent shape).",
      properties: {
        intent_id: { type: "string", pattern: "^si_[A-Za-z0-9_-]{43}$" },
        action: { type: "string" },
        expires_at: { type: "string" },
        summary: { type: "string" },
        policy: { type: "object" },
        simulation: { description: "SimulationResult, or null when the policy refused first." },
        fee_disclosure: { description: "Always null: no venue is involved." },
        unsigned: { type: "object", description: "UnsignedEvmTx calling the token contract." },
      },
      required: ["intent_id", "action", "expires_at", "summary", "policy", "simulation", "fee_disclosure", "unsigned"],
    },
    policy: {
      rules: ["network_mainnet_not_enabled", "chain_allowlist", "token_allowlist", "contract_allowlist", "intent_ttl", "simulation_required", "simulation_failed"],
    },
    receipt: true,
    fixtures: [...TOKEN_REVOKE_FIXTURES],
    upstream: { ...VIEM_PIN },
    sponsored: null,
  };
}

export async function buildTokenRevoke(input: unknown, ctx: ActionContext): Promise<PrepareBuild> {
  const o = obj(input, REVOKE_ID);
  const chain = evmChain(o.chain, EVM_CHAINS, REVOKE_ID);
  const owner = address(o.owner, "owner", REVOKE_ID);
  const token = address(o.token, "token", REVOKE_ID);
  const spender = address(o.spender, "spender", REVOKE_ID);
  const kind = kindOf(o.kind, REVOKE_ID);

  // The current approval, read so the summary can say what the revoke changes. A read failure is stated, not guessed.
  let current: string | null = null;
  try {
    const client = ctx.rpc(chain);
    current = kind === "erc20"
      ? (await client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] })).toString()
      : String(await client.readContract({ address: token, abi: OPERATOR_ABI, functionName: "isApprovedForAll", args: [owner, spender] }));
  } catch {
    // Unreadable (RPC down, or not that token standard): stated as unknown; the simulation decides whether the call works.
    current = null;
  }

  const data = kind === "erc20"
    ? encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, 0n] })
    : encodeFunctionData({ abi: OPERATOR_ABI, functionName: "setApprovalForAll", args: [spender, false] });
  const unsigned: UnsignedEvmTx = { kind: "evm_tx", chain, chain_id: EVM_CHAIN_IDS[chain], from: owner, to: token, data, value: "0" };
  const what = kind === "erc20" ? `approve(${spender}, 0)` : `setApprovalForAll(${spender}, false)`;
  const now = current === null ? "could not be read" : kind === "erc20" ? `${current} base units` : `approved_for_all ${current}`;
  const params: TokenRevokeParams = { chain, owner, token, spender, kind, current };
  return {
    params,
    unsigned,
    facts: {
      action: REVOKE_ID,
      chain,
      network: networkFact(ctx.policy.network, chain),
      token,
      token_amount_base_units: "0",
      // A revoke moves no tokens: the value transferred is zero (gas is not counted here, as for every action).
      usd_value: 0,
      usd_spent_today: null,
      contract: token,
      spender,
    },
    summary: `Revoke ${kind} approval on ${token} (${chain}) for ${spender} by calling ${what} from ${owner}. Current approval: ${now}. No tokens are transferred.`,
    fee_disclosure: null,
  };
}

export function tokenApprovalsRevokeAction(): PrepareAction {
  return { descriptor: tokenApprovalsRevokeDescriptor(), build: buildTokenRevoke };
}
