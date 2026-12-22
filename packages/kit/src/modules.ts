// MODULES. What an owner can switch on when a kit is started, and which module
// every built-in action belongs to. The one table: the kit, the MCP server, the
// CLI, the adapters and the loaders all go by it.
//
// Pure: type imports only, so asking which module an action needs loads none of them.
import type { OdaEffect } from "./spec/index.js";
import type { AnyAction } from "./types.js";

/** Every module there is. "research" is always on. */
export const KIT_MODULES = ["research", "trading", "payments", "identity", "automation"] as const;
export type KitModule = (typeof KIT_MODULES)[number];

/** The modules whose actions prepare something a signer can be asked to sign. */
export const GRANT_MODULES = ["trading", "payments", "identity"] as const satisfies readonly KitModule[];

/** "automation" is a name an owner can already choose; nothing runs under it. */
export const AUTOMATION_NOTE = "The automation module has nothing to run yet: this kit has no automation action.";

/** Effects that change nothing. kit.read takes no action with any other. */
export const PASSIVE_EFFECTS: readonly OdaEffect[] = ["read", "quote", "simulate"];

/** Built-in action id -> its one module, in the order of coreActions(). */
export const ACTION_MODULES: Readonly<Record<string, KitModule>> = Object.freeze({
  "chain.read": "research",
  "swap.quote": "research",
  "swap.prepare": "trading",
  "x402.prepare": "payments",
  "erc8004.lookup": "research",
  "tx.simulate": "research",
  "token.approvals.list": "research",
  // Only ever lowers what a trading venue may take, but it is a transaction on a trading approval.
  "token.approvals.revoke": "trading",
  "erc8004.register": "identity",
  "bridge.quote": "research",
  "bridge.prepare": "trading",
  // A read, kept with the proposals it serves: research loads no Safe code.
  "safe.info": "trading",
  // Its inner call can be anything, a trade included.
  "safe.propose": "trading",
  "swap.preview": "research",
  "solana.read": "research",
  "solana.transfer": "payments",
  "solana.swap.quote": "research",
  "solana.swap.prepare": "trading",
});

/** The module of a built-in action, or null for an id the kit does not ship. */
export function builtInModule(id: string): KitModule | null {
  return Object.hasOwn(ACTION_MODULES, id) ? ACTION_MODULES[id]! : null;
}

/** Built-in actions in the order of the table; one the table does not have goes last, never missing. */
export function inTableOrder(actions: readonly AnyAction[]): readonly AnyAction[] {
  const at = new Map(Object.keys(ACTION_MODULES).map((id, i) => [id, i]));
  const rank = (a: AnyAction) => at.get(a.descriptor.id) ?? at.size;
  return [...actions].sort((a, b) => rank(a) - rank(b));
}

function isModule(v: unknown): v is KitModule {
  return (KIT_MODULES as readonly unknown[]).includes(v);
}

/**
 * A chosen set as given: a list, or names separated by commas. Research is added,
 * repeats count once, and the result is in the order of KIT_MODULES. An empty
 * list and a name that is not exactly one of the modules are errors, so a slip
 * never means a wider set, or silently a narrower one.
 */
export function parseKitModules(given: unknown): readonly KitModule[] {
  const parts: unknown = typeof given === "string" ? given.split(",") : given;
  const known = `the modules are ${KIT_MODULES.join(", ")}`;
  if (!Array.isArray(parts)) throw new Error(`modules must be a list of names or names separated by commas; ${known}`);
  const names = parts.map((p: unknown) => (typeof p === "string" ? p.trim() : p));
  if (names.length === 0 || names.every((n) => n === "")) throw new Error(`the list of modules is empty; name at least one (research alone is a choice); ${known}`);
  for (const n of names) {
    if (!isModule(n)) throw new Error(`unknown module ${typeof n === "string" ? JSON.stringify(n.slice(0, 40)) : `of type ${n === null ? "null" : typeof n}`}; ${known}, spelled exactly so`);
  }
  return Object.freeze(KIT_MODULES.filter((m) => m === "research" || names.includes(m)));
}

/** True when the set holds a module that can prepare something to sign. */
export function hasGrant(modules: readonly KitModule[]): boolean {
  return modules.some((m) => (GRANT_MODULES as readonly KitModule[]).includes(m));
}

const HOW = "Only the owner can add a module, when the kit is started: --modules or SATO_MODULES for the CLI and the MCP server, the modules option in code. Nothing in this session can add one.";

/** An action the chosen modules do not cover. `module` is the one it needs, or null when no single module would allow it. */
export class ModuleNotEnabledError extends Error {
  readonly code = "module_not_enabled" as const;
  constructor(message: string, readonly action: string, readonly module: KitModule | null) {
    super(message);
    this.name = "ModuleNotEnabledError";
  }
}

/** { code, module } of a module refusal, for a door that reports codes; null for any other error. */
export function moduleErrorDetails(e: unknown): { code: "module_not_enabled"; module?: KitModule } | null {
  if (!(e instanceof ModuleNotEnabledError)) return null;
  return { code: e.code, ...(e.module ? { module: e.module } : {}) };
}

const enabled = (modules: readonly KitModule[]) => `enabled here: ${modules.join(", ")}`;

/** The refusal of `execute` where no module that prepares anything is enabled. */
export function nothingToExecute(modules: readonly KitModule[]): ModuleNotEnabledError {
  return new ModuleNotEnabledError(
    `execute runs an intent that a trading, payments or identity action prepared, and none of those modules is on (${enabled(modules)}). Nothing was signed. ${HOW}`,
    "execute", null,
  );
}

export type ModuleGate = {
  readonly modules: readonly KitModule[];
  /** The module of an action known by this id, else null. */
  moduleOf(id: string): KitModule | null;
  /** Why the action with this id may not be found, described, read or prepared; null when it may, or when nothing is known by that id. */
  refusal(id: string): ModuleNotEnabledError | null;
  /** The same for running an intent that names this action. An action nothing is known about is refused. */
  executeRefusal(id: string): ModuleNotEnabledError | null;
  /** The same for what a caller typed: an action id or a tool name. */
  refusalForName(name: string): ModuleNotEnabledError | null;
  allows(a: AnyAction): boolean;
};

/**
 * The check for one chosen set. A built-in id has the module of the table,
 * whatever the object registered under it says. A custom action has the module
 * it states; with none stated it is refused, as is a "research" action that
 * prepares something or declares an effect beyond read, quote and simulate, and
 * any action that states "automation". Read once, when the kit is made.
 */
export function moduleGate(modules: readonly KitModule[], actions: readonly AnyAction[]): ModuleGate {
  const own = new Map<string, { module: KitModule | null; problem: string | null }>();
  const names = new Map<string, string>();
  for (const id of Object.keys(ACTION_MODULES)) names.set(id, id).set(id.replace(/\./g, "_"), id);
  for (const a of actions) {
    const { id, name, effects } = a.descriptor;
    const stated: unknown = a.module;
    if (stated !== undefined && !isModule(stated)) throw new Error(`action "${id}" states an unknown module ${JSON.stringify(stated)}; the modules are ${KIT_MODULES.join(", ")}`);
    const module = builtInModule(id) ?? stated ?? null;
    const passive = typeof (a as { build?: unknown }).build !== "function" && effects.length > 0 && effects.every((e) => PASSIVE_EFFECTS.includes(e));
    const problem = module === null ? `does not say which module it belongs to; its developer states one with "module" on the action`
      : module === "automation" ? `states the automation module, and nothing runs under that one yet`
      : module === "research" && !passive ? "cannot be a research action: it prepares something, or declares an effect other than read, quote and simulate"
      : null;
    own.set(id, { module, problem });
    names.set(id, id).set(name, id);
  }

  function refusal(id: string): ModuleNotEnabledError | null {
    const a = own.get(id) ?? { module: builtInModule(id), problem: null };
    if (a.problem) return new ModuleNotEnabledError(`"${id}" ${a.problem}. While modules are chosen (${enabled(modules)}) it is refused.`, id, null);
    if (a.module === null || modules.includes(a.module)) return null;
    return new ModuleNotEnabledError(`"${id}" needs the ${a.module} module, which is not on (${enabled(modules)}). ${HOW}`, id, a.module);
  }

  const moduleOf = (id: string) => own.get(id)?.module ?? builtInModule(id);

  return {
    modules,
    moduleOf,
    refusal,
    executeRefusal(id) {
      const r = refusal(id);
      if (r) return r;
      const module = moduleOf(id);
      if (module !== null && module !== "research") return null;
      return new ModuleNotEnabledError(`this kit cannot tell which module "${id}" belongs to, so while modules are chosen (${enabled(modules)}) it does not run its intent. Nothing was signed.`, id, null);
    },
    refusalForName(name) {
      const q = String(name).trim();
      if (q.toLowerCase() === "execute") return hasGrant(modules) ? null : nothingToExecute(modules);
      const id = names.get(q) ?? names.get(q.toLowerCase());
      return id === undefined ? null : refusal(id);
    },
    allows: (a) => refusal(a.descriptor.id) === null,
  };
}
