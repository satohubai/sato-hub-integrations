// The built-in actions of the trading module.
import type { AnyAction } from "../../types.js";
import { safeInfoAction, safeProposeAction } from "../../safe/actions.js";
import { bridgePrepareAction } from "../bridge_prepare.js";
import { solanaSwapPrepareAction } from "../solana_swap.js";
import { swapPrepareAction } from "../swap_prepare.js";
import { tokenApprovalsRevokeAction } from "../token_approvals.js";

export function tradingActions(): readonly AnyAction[] {
  return [swapPrepareAction(), tokenApprovalsRevokeAction(), bridgePrepareAction(), safeInfoAction(), safeProposeAction(), solanaSwapPrepareAction()];
}
