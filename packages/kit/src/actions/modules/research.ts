// The built-in actions of the research module. A file here imports its own module's actions and no other's.
import type { AnyAction } from "../../types.js";
import { bridgeQuoteAction } from "../bridge_quote.js";
import { chainReadAction } from "../chain_read.js";
import { erc8004LookupAction } from "../erc8004_lookup.js";
import { solanaReadAction } from "../solana_read.js";
import { solanaSwapQuoteAction } from "../solana_swap.js";
import { swapPreviewAction } from "../swap_preview.js";
import { swapQuoteAction } from "../swap_quote.js";
import { tokenApprovalsListAction } from "../token_approvals.js";
import { txSimulateAction } from "../tx_simulate.js";

export function researchActions(): readonly AnyAction[] {
  return [chainReadAction(), swapQuoteAction(), erc8004LookupAction(), txSimulateAction(), tokenApprovalsListAction(),
    bridgeQuoteAction(), swapPreviewAction(), solanaReadAction(), solanaSwapQuoteAction()];
}
