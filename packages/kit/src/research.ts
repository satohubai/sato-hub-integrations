// @satohub/kit/research — the narrow entry point: a kit that reads and quotes.
// Importing it loads no signer, key provider, Safe or intent-store code, which
// the root entry cannot promise: it exports all of them.
import { researchActions } from "./actions/modules/research.js";
import { createReadOnlyKit } from "./read-only-kit.js";
import type { ReadOnlyKitOptions } from "./read-only-kit.js";
import type { Kit } from "./types.js";

export type ResearchKitOptions = Omit<ReadOnlyKitOptions, "modules">;

/** A kit with the research module and no other. `actions` defaults to the built-in ones. */
export function createResearchKit(opts: ResearchKitOptions): Kit {
  return createReadOnlyKit({ ...opts, actions: opts.actions ?? researchActions(), modules: ["research"] });
}

export { researchActions };
export { ACTION_MODULES, KIT_MODULES, ModuleNotEnabledError, parseKitModules } from "./modules.js";
export type { KitModule } from "./modules.js";
export type { ActionContext, AnyAction, Kit, KitFetch, ReadAction, RpcProvider, SolanaRpcProvider } from "./types.js";
export { POLICY_SCHEMA_ID, parsePolicyFile } from "./spec/index.js";
export type { ActionDescriptor, SatoPolicy } from "./spec/index.js";
