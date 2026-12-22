// The built-in actions of the identity module.
import type { AnyAction } from "../../types.js";
import { erc8004RegisterAction } from "../erc8004_register.js";

export function identityActions(): readonly AnyAction[] {
  return [erc8004RegisterAction()];
}
