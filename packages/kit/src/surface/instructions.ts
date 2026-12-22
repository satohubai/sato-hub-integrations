// SKELETON (M1). The MCP server instructions (≤2048 characters, asserted in tests).
// Stable text: no dates, counts, prices or sponsorship.
import { AUTOMATION_NOTE, hasGrant } from "../modules.js";
import type { KitModule } from "../modules.js";

export const SERVER_INSTRUCTIONS_MAX = 2048;

const LOST_ANSWER = " If an x402 answer was lost, call payment with its intent_id; do not pay again.";

export const SERVER_INSTRUCTIONS = [
  "Sato Kit prepares onchain actions and executes only what was prepared.",
  "Network: fork by default. Prepared transactions still carry the real chain id, so do not submit `unsigned` through another wallet unless policy.json says mainnet. Testnet and mainnet are opt-in in policy.json; call status to see which is in force.",
  "Flow: read tools (chain_read, swap_quote) change nothing. A prepare tool (swap_prepare, x402_prepare) builds the unsigned transaction, simulates it, runs the policy pre-flight and returns an intent with an intent_id, a one-sentence summary, the simulation and the fee disclosure. Show those to the person. execute takes that intent_id and nothing else; to change an amount, recipient or venue, prepare a new intent." + LOST_ANSWER,
  "Policy: the pre-flight explains refusals before anything is signed; every refusal names its rule, limit and observed value. The signer enforces; a pre-flight pass is not permission to skip the signer's own checks. When a price or a check is unknown the default is to refuse.",
  "Quotes: swap_quote returns quotes unranked; pick with the person, not for them. Sato Swap is the labelled default venue and its fee is disclosed in every quote and intent. Pass venue \"direct\" to skip Sato Hub: the EVM swap tools then ask LI.FI, the Solana ones Jupiter. Either may charge its own fees.",
  "Discovery: actions_search and actions_describe list the actions and their descriptors (effects, custody declaration, chains, schemas, upstream versions). status reports the kit version, network mode, policy summary and when each tool last passed the nightly Sato Status checks.",
  "Verification data (digests, receipts, simulation details) is in structured content; the text mirror is a summary.",
].join("\n");

/** What a server in research mode says instead. It names only tools that mode can offer. */
export const RESEARCH_INSTRUCTIONS = [
  "Sato Kit, in research mode: it reads onchain data and asks for prices.",
  "Offered: read, quote, preview, search, describe and status tools. No tool here prepares, signs or sends a transaction. The mode is set when the server starts, by whoever starts it; no tool changes it.",
  "Network: fork by default; call status to see which is in force. chain_read answers only from a node: the RPC configured for that chain or, on the fork network, a local fork that is running. With neither, it fails.",
  "Live prices: quotes and previews do not use the fork. On every network they ask live services over the internet (Sato Hub or the venue).",
  "Quotes: swap_quote returns quotes unranked; pick with the person, not for them. Each says where it came from and what fee it carries. Pass venue \"direct\" to skip Sato Hub. A quote or a preview is an estimate: it reserves nothing and starts nothing.",
  "Discovery: actions_search and actions_describe list the actions this server offers and their descriptors (effects, custody declaration, chains, schemas, upstream versions).",
  "Complete results are in structured content; the text mirror is a summary.",
].join("\n");

/** What a server with chosen modules says. It names no prepare tool: the set decides which there are. `payment`: whether that tool is offered. */
export function moduleInstructions(modules: readonly KitModule[], payment = false): string {
  const grant = hasGrant(modules);
  return [
    `Sato Kit, started with these modules: ${modules.join(", ")}. A call that needs another module is refused, and the refusal names it. The set is chosen when the server starts, by whoever starts it; no tool changes it.`,
    ...(modules.includes("automation") ? [AUTOMATION_NOTE] : []),
    grant
      ? "Network: fork by default. Prepared transactions still carry the real chain id, so do not submit `unsigned` through another wallet unless policy.json says mainnet. Call status to see which network is in force."
      : "Network: fork by default; call status to see which is in force. No tool here prepares, signs or sends a transaction.",
    ...(grant ? [
      "Flow: read tools change nothing. A prepare tool builds the unsigned payload, runs the policy pre-flight and returns an intent with an intent_id, a one-sentence summary, the simulation when there is one, and the fee disclosure. Show those to the person. execute takes that intent_id and nothing else; to change an amount or a recipient, prepare a new intent." + (payment ? LOST_ANSWER : ""),
      "Policy: every refusal names its rule, limit and observed value. The signer enforces; a pre-flight pass is not permission to skip the signer's own checks. When a price or a check is unknown the default is to refuse.",
    ] : []),
    "Quotes: swap_quote returns quotes unranked; pick with the person, not for them. Each says where it came from and what fee it carries. Pass venue \"direct\" to skip Sato Hub. A quote is an estimate: it reserves nothing and starts nothing.",
    "Discovery: actions_search and actions_describe list the actions this server offers and their descriptors.",
    "Complete results are in structured content; the text mirror is a summary.",
  ].join("\n");
}
