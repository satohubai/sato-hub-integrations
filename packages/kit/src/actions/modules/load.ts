// The loaders. Each module's actions are imported when that module is chosen,
// so a process started without it never loads their code.
import type { AnyAction } from "../../types.js";
import { inTableOrder } from "../../modules.js";
import type { KitModule } from "../../modules.js";

const LOADERS: Record<KitModule, () => Promise<readonly AnyAction[]>> = {
  research: async () => (await import("./research.js")).researchActions(),
  trading: async () => (await import("./trading.js")).tradingActions(),
  payments: async () => (await import("./payments.js")).paymentsActions(),
  identity: async () => (await import("./identity.js")).identityActions(),
  automation: async () => [],
};

export async function loadModuleActions(modules: readonly KitModule[]): Promise<readonly AnyAction[]> {
  return inTableOrder((await Promise.all(modules.map((m) => LOADERS[m]()))).flat());
}

/** What `--mode research` offers when no modules are chosen: every built-in read, the Safe lookup included. */
export async function loadResearchModeActions(): Promise<readonly AnyAction[]> {
  const [research, { safeInfoAction }] = await Promise.all([LOADERS.research(), import("../../safe/actions.js")]);
  return inTableOrder([...research, safeInfoAction()]);
}
