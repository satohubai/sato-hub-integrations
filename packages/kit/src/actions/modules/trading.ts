// The built-in actions this module's code brings. safe.propose comes from the
// same file as safe.info and needs more than trading: loadModuleActions leaves
// it out until every module the table names for it is chosen.
import type { AnyAction } from "../../types.js";
import { safeInfoAction, safeProposeAction } from "../../safe/actions.js";
import { bridgePrepareAction } from "../bridge_prepare.js";
import { solanaSwapPrepareAction } from "../solana_swap_prepare.js";
import { swapPrepareAction } from "../swap_prepare.js";
import { tokenApprovalsRevokeAction } from "../token_approvals_revoke.js";

export function tradingActions(): readonly AnyAction[] {
  return [swapPrepareAction(), tokenApprovalsRevokeAction(), bridgePrepareAction(), safeInfoAction(), safeProposeAction(), solanaSwapPrepareAction()];
}
