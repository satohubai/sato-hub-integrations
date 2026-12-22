// The loaders. Each module's actions are imported when that module is chosen,
// so a process started without it does not load the files that build its
// transactions. Shared files are loaded by several modules: the venue clients
// and helpers whose names start with "_", and the read half of a pair such as
// solana_swap.ts. With trading on, safe/actions.ts is loaded whole, and
// safe.propose is then offered only when every module it needs is on.
import type { AnyAction } from "../../types.js";
import { inTableOrder, moduleGate } from "../../modules.js";
import type { KitModule } from "../../modules.js";

const LOADERS: Record<KitModule, () => Promise<readonly AnyAction[]>> = {
  research: async () => (await import("./research.js")).researchActions(),
  trading: async () => (await import("./trading.js")).tradingActions(),
  payments: async () => (await import("./payments.js")).paymentsActions(),
  identity: async () => (await import("./identity.js")).identityActions(),
  automation: async () => [],
};

/** The built-in actions these modules allow. */
export async function loadModuleActions(modules: readonly KitModule[]): Promise<readonly AnyAction[]> {
  const loaded = (await Promise.all(modules.map((m) => LOADERS[m]()))).flat();
  return inTableOrder(loaded.filter(moduleGate(modules, loaded).allows));
}

/** What `--mode research` offers when no modules are chosen: every built-in read, the Safe lookup included. */
export async function loadResearchModeActions(): Promise<readonly AnyAction[]> {
  const [research, { safeInfoAction }] = await Promise.all([LOADERS.research(), import("../../safe/actions.js")]);
  return inTableOrder([...research, safeInfoAction()]);
}
