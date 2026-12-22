// ACTIONS builder. token.approvals.list. token.approvals.revoke is in
// token_approvals_revoke.ts.
//
// list reads, for ONE token and the spenders the caller names, what the owner
// has granted: ERC-20 allowance(owner, spender), or ERC-721/1155
// isApprovedForAll(owner, operator). No log scanning, so it never claims to
// know spenders it was not asked about.
import { erc20Abi, maxUint256 } from "viem";
import { ACTION_SCHEMA_ID, odaIdToToolName } from "../spec/index.js";
import type { ActionDescriptor } from "../spec/index.js";
import type { ActionContext, ReadAction } from "../types.js";
import { ActionInputError, EVM_CHAINS, VIEM_PIN, address, addressSchema, chainSchema, evmChain, isoNow, obj } from "./_util.js";
import type { EvmChain } from "./_util.js";

const LIST_ID = "token.approvals.list";
export const APPROVAL_KINDS = ["erc20", "erc721", "erc1155"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
export const MAX_SPENDERS = 25;
export const TOKEN_REVOKE_FIXTURES = ["test/fixtures/token-revoke.base.json"];

/** setApprovalForAll / isApprovedForAll share this signature on ERC-721 and ERC-1155. */
export const OPERATOR_ABI = [
  { type: "function", name: "isApprovedForAll", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "operator", type: "address" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "setApprovalForAll", stateMutability: "nonpayable", inputs: [{ name: "operator", type: "address" }, { name: "approved", type: "bool" }], outputs: [] },
] as const;

export const kindSchema = { type: "string", enum: [...APPROVAL_KINDS], description: "Token standard. erc20 reads allowance; erc721 and erc1155 read operator approval for all. Default erc20." };

export function kindOf(v: unknown, id: string): ApprovalKind {
  if (v === undefined || v === null) return "erc20";
  if (typeof v !== "string" || !(APPROVAL_KINDS as readonly string[]).includes(v)) throw new ActionInputError(`${id}: kind must be one of ${APPROVAL_KINDS.join(", ")}`);
  return v as ApprovalKind;
}

export type ApprovalRow = {
  spender: string;
  /** ERC-20: allowance in base units (decimal string); null for erc721/erc1155. */
  allowance: string | null;
  /** ERC-20: true when the allowance equals 2^256-1; null for erc721/erc1155. */
  is_max_uint256: boolean | null;
  /** erc721/erc1155: isApprovedForAll; null for erc20. */
  approved_for_all: boolean | null;
};

export type TokenApprovalsListOutput = {
  chain: EvmChain;
  owner: string;
  token: string;
  kind: ApprovalKind;
  approvals: ApprovalRow[];
  /** What this read covers, stated so an empty-looking answer is not read as "no approvals anywhere". */
  coverage: string;
  as_of: string;
};

export function tokenApprovalsListDescriptor(): ActionDescriptor {
  return {
    schema: ACTION_SCHEMA_ID,
    id: LIST_ID,
    name: odaIdToToolName(LIST_ID),
    version: "0.1.0",
    title: "Read token approvals for named spenders",
    description:
      "Reads what an owner has granted on one token to each spender you name: the ERC-20 allowance, or the ERC-721/ERC-1155 operator approval for all. Read-only. It does not scan logs, so it reports only the spenders you pass and says nothing about any others.",
    effects: ["read"],
    custody: { reads_key: false, sends_key: false, moves_funds: "never" },
    chains: [...EVM_CHAINS],
    input_schema: {
      type: "object",
      properties: {
        chain: chainSchema(EVM_CHAINS),
        owner: addressSchema("The address that granted the approvals."),
        token: addressSchema("The token contract."),
        kind: kindSchema,
        spenders: { type: "array", items: addressSchema("A spender or operator address."), minItems: 1, maxItems: MAX_SPENDERS, description: "Spenders or operators to read." },
      },
      required: ["chain", "owner", "token", "spenders"],
      additionalProperties: false,
    },
    output_schema: {
      type: "object",
      properties: {
        chain: chainSchema(EVM_CHAINS),
        owner: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
        token: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
        kind: { type: "string", enum: [...APPROVAL_KINDS] },
        approvals: {
          type: "array",
          items: {
            type: "object",
            properties: {
              spender: { type: "string" },
              allowance: { description: "ERC-20 allowance in base units, or null." },
              is_max_uint256: { description: "ERC-20: allowance equals 2^256-1, or null." },
              approved_for_all: { description: "ERC-721/1155 operator approval, or null." },
            },
            required: ["spender", "allowance", "is_max_uint256", "approved_for_all"],
          },
        },
        coverage: { type: "string" },
        as_of: { type: "string" },
      },
      required: ["chain", "owner", "token", "kind", "approvals", "coverage", "as_of"],
    },
    policy: { rules: [] },
    receipt: false,
    fixtures: [...TOKEN_REVOKE_FIXTURES],
    upstream: { ...VIEM_PIN },
    sponsored: null,
  };
}

export async function tokenApprovalsList(input: unknown, ctx: ActionContext): Promise<TokenApprovalsListOutput> {
  const o = obj(input, LIST_ID);
  const chain = evmChain(o.chain, EVM_CHAINS, LIST_ID);
  const owner = address(o.owner, "owner", LIST_ID);
  const token = address(o.token, "token", LIST_ID);
  const kind = kindOf(o.kind, LIST_ID);
  if (!Array.isArray(o.spenders) || o.spenders.length === 0 || o.spenders.length > MAX_SPENDERS) {
    throw new ActionInputError(`${LIST_ID}: spenders must be a list of 1..${MAX_SPENDERS} addresses`);
  }
  const spenders = o.spenders.map((s, i) => address(s, `spenders[${i}]`, LIST_ID));
  const client = ctx.rpc(chain);
  const approvals: ApprovalRow[] = [];
  for (const spender of spenders) {
    if (kind === "erc20") {
      const a = await client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
      approvals.push({ spender, allowance: a.toString(), is_max_uint256: a === maxUint256, approved_for_all: null });
    } else {
      const b = await client.readContract({ address: token, abi: OPERATOR_ABI, functionName: "isApprovedForAll", args: [owner, spender] });
      approvals.push({ spender, allowance: null, is_max_uint256: null, approved_for_all: b });
    }
  }
  return {
    chain, owner, token, kind, approvals,
    coverage: `Only the ${spenders.length} spender(s) passed in were read; approvals to any other address were not looked for.`,
    as_of: isoNow(ctx),
  };
}

export function tokenApprovalsListAction(): ReadAction<unknown, TokenApprovalsListOutput> {
  return { descriptor: tokenApprovalsListDescriptor(), run: tokenApprovalsList };
}
