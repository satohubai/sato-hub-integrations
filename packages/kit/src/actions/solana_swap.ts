// ACTIONS builder (K4). solana.swap.quote — venue-neutral Solana swaps
// (scope §0.3). solana.swap.prepare is in solana_swap_prepare.ts.
//
//   venue "sato" (default): Sato Route's Solana lane (fee disclosed verbatim)
//       AND a Jupiter quote requested with no platformFeeBps, side by side in
//       request order, unranked.
//   venue "direct" | "jupiter": Jupiter only. satohub.ai is not called.
import { ACTION_SCHEMA_ID, odaIdToToolName } from "../spec/index.js";
import type { ActionDescriptor } from "../spec/index.js";
import type { ActionContext, ReadAction } from "../types.js";
import { ActionInputError, baseUnits, isoNow, obj, slippage } from "./_util.js";
import {
  SOLANA_SWAP_CHAINS, SOLANA_SWAP_VENUES, cluster, clusterSchema,
  jupiterQuote, normaliseMint, pubkey, pubkeySchema, satoSolanaQuote,
} from "./_solana.js";
import type { SolanaSwapQuote, SolanaSwapRequest, SolanaSwapVenue } from "./_solana.js";
import { SOLANA_PUBKEY_PATTERN } from "../solana/codec.js";

const QUOTE_ID = "solana.swap.quote";

export const SOLANA_SWAP_NOTE =
  "Quotes are listed in the order they were requested and are not ranked. Compare out_amount, sato_fee_bps and upstream_fees yourself. A quote is not a fill.";

export const SOLANA_SWAP_QUOTE_FIXTURES = [
  "test/fixtures/sato-swap-recommend.solana.json",
  "test/fixtures/jupiter-quote.solana.json",
];

const MINT_PATTERN = `^(${SOLANA_PUBKEY_PATTERN.slice(1, -1)}|SOL)$`;

/** Shared with solana_swap_prepare.ts, as is `parse`. */
export function swapInputProperties() {
  return {
    chain: clusterSchema(SOLANA_SWAP_CHAINS),
    input_mint: { type: "string", pattern: MINT_PATTERN, description: "Mint to sell (base58), or SOL for native SOL." },
    output_mint: { type: "string", pattern: MINT_PATTERN, description: "Mint to buy (base58), or SOL for native SOL." },
    amount: { type: "string", pattern: "^[0-9]{1,20}$", description: "Amount to sell, in the input mint's base units." },
    taker: pubkeySchema("The public key that would sign the swap (fee payer)."),
    slippage_bps: { type: "integer", minimum: 0, maximum: 5000, description: "Slippage tolerance in basis points. Defaults to 50." },
    venue: {
      type: "string",
      enum: [...SOLANA_SWAP_VENUES],
      description: "sato (the labelled default, returned together with a Jupiter quote carrying no Sato fee) or direct / jupiter (Jupiter only; Sato is not called).",
    },
  };
}

export function parse(input: unknown, action: string, requireTaker: boolean): { request: SolanaSwapRequest; venue: SolanaSwapVenue } {
  const o = obj(input, action);
  const chain = cluster(o.chain, SOLANA_SWAP_CHAINS, action);
  const input_mint = normaliseMint(o.input_mint, "input_mint", action);
  const output_mint = normaliseMint(o.output_mint, "output_mint", action);
  if (input_mint === output_mint) throw new ActionInputError(`${action}: input_mint and output_mint are the same`);
  const amount = baseUnits(o.amount, "amount", action);
  if (BigInt(amount) === 0n || BigInt(amount) >= 2n ** 64n) throw new ActionInputError(`${action}: amount must be a positive u64`);
  const venue = (o.venue ?? "sato") as SolanaSwapVenue;
  if (!SOLANA_SWAP_VENUES.includes(venue)) throw new ActionInputError(`${action}: venue must be one of ${SOLANA_SWAP_VENUES.join(", ")}`);
  const taker = requireTaker || (o.taker !== undefined && o.taker !== null) ? pubkey(o.taker, "taker", action) : null;
  return { request: { chain, input_mint, output_mint, amount, slippage_bps: slippage(o.slippage_bps, action), taker }, venue };
}

function quoteItemSchema() {
  return {
    type: "object",
    properties: {
      venue: { type: "string", enum: ["sato", "jupiter"] },
      chain: { type: "string", enum: [...SOLANA_SWAP_CHAINS] },
      input_mint: { type: "string" },
      output_mint: { type: "string" },
      amount: { type: "string", pattern: "^[0-9]{1,20}$" },
      out_amount: { description: "Base units the venue quoted, or null." },
      out_amount_min: { description: "Minimum after slippage when the venue states it, or null." },
      route_via: { description: "The venue or route labels, or null." },
      sato_fee_bps: { description: "Sato's fee in basis points; 0 on the Jupiter quote." },
      sato_fee_recipient: { description: "The token account the Sato fee is paid into, or null." },
      fee_disclosure: { type: "string", description: "Sato's fee sentence verbatim, or the statement that no Sato fee is added." },
      upstream_fees: { description: "Jupiter's platformFee field as returned, or null." },
      swap_usd: { description: "Jupiter's swapUsdValue when returned, else null." },
      error: { description: "Why this quote is missing or partial, or null." },
      as_of: { type: "string" },
    },
    required: ["venue", "chain", "amount", "sato_fee_bps", "fee_disclosure", "error", "as_of"],
  };
}

export function solanaSwapQuoteDescriptor(): ActionDescriptor {
  return {
    schema: ACTION_SCHEMA_ID,
    id: QUOTE_ID,
    name: odaIdToToolName(QUOTE_ID),
    version: "0.1.0",
    title: "Quote a Solana swap",
    description:
      "Returns swap quotes for selling one Solana token for another. By default it returns the Sato Route quote, whose fee is disclosed in the response, together with a Jupiter quote that carries no Sato fee, side by side and unranked. Set venue to direct or jupiter for the Jupiter quote alone (Sato is not contacted). Quotes only: nothing is signed or sent.",
    effects: ["quote"],
    custody: { reads_key: false, sends_key: false, moves_funds: "never" },
    chains: [...SOLANA_SWAP_CHAINS],
    input_schema: {
      type: "object",
      properties: swapInputProperties(),
      required: ["chain", "input_mint", "output_mint", "amount"],
      additionalProperties: false,
    },
    output_schema: {
      type: "object",
      properties: {
        quotes: { type: "array", items: quoteItemSchema() },
        order: { type: "string", enum: ["as_requested"] },
        note: { type: "string" },
        as_of: { type: "string" },
      },
      required: ["quotes", "order", "note", "as_of"],
    },
    policy: { rules: [] },
    receipt: false,
    fixtures: [...SOLANA_SWAP_QUOTE_FIXTURES],
    upstream: {},
    sponsored: null,
  };
}

export type SolanaSwapQuoteOutput = { quotes: SolanaSwapQuote[]; order: "as_requested"; note: string; as_of: string };

export async function solanaSwapQuote(input: unknown, ctx: ActionContext): Promise<SolanaSwapQuoteOutput> {
  const { request, venue } = parse(input, QUOTE_ID, false);
  const as_of = isoNow(ctx);
  const quotes = venue === "sato"
    ? await Promise.all([satoSolanaQuote(ctx, request, as_of), jupiterQuote(ctx, request, as_of).then((j) => j.quote)])
    : [(await jupiterQuote(ctx, request, as_of)).quote];
  return { quotes, order: "as_requested", note: SOLANA_SWAP_NOTE, as_of };
}

export function solanaSwapQuoteAction(): ReadAction<unknown, SolanaSwapQuoteOutput> {
  return { descriptor: solanaSwapQuoteDescriptor(), run: solanaSwapQuote };
}
