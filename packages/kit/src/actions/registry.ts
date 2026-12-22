// ACTIONS builder. The core action set, in a stable order: every module's
// actions, in the order of the one module table (src/modules.ts).
import type { AnyAction } from "../types.js";
import { inTableOrder } from "../modules.js";
import { identityActions } from "./modules/identity.js";
import { paymentsActions } from "./modules/payments.js";
import { researchActions } from "./modules/research.js";
import { tradingActions } from "./modules/trading.js";

export function coreActions(): readonly AnyAction[] {
  return inTableOrder([...researchActions(), ...tradingActions(), ...paymentsActions(), ...identityActions()]);
}

/** Lazily built so importing the module never throws. */
export const CORE_ACTIONS: { readonly list: () => readonly AnyAction[] } = { list: () => coreActions() };
