// The built-in actions of the payments module.
import type { AnyAction } from "../../types.js";
import { solanaTransferAction } from "../solana_transfer.js";
import { x402PrepareAction } from "../x402_prepare.js";

export function paymentsActions(): readonly AnyAction[] {
  return [x402PrepareAction(), solanaTransferAction()];
}
