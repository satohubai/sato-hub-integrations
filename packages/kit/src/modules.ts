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

/**
 * Built-in action id -> the modules it needs, in the order of coreActions().
 * Nearly every action needs one. One that names several needs ALL of them on.
 * What one call may need on top of this is in alsoNeeds, below.
 */
export const ACTION_MODULES: Readonly<Record<string, readonly KitModule[]>> = frozenTable({
  "chain.read": ["research"],
  "swap.quote": ["research"],
  "swap.prepare": ["trading"],
  "x402.prepare": ["payments"],
  "erc8004.lookup": ["research"],
  "tx.simulate": ["research"],
  "token.approvals.list": ["research"],
  // Only ever lowers what a trading venue may take, but it is a transaction on a trading approval.
  "token.approvals.revoke": ["trading"],
  "erc8004.register": ["identity"],
  "bridge.quote": ["research"],
  "bridge.prepare": ["trading"],
  // A read, kept out of research: research loads no Safe code.
  "safe.info": ["trading"],
  // Its inner call can be anything: a trade, a token transfer, a registration. So it needs all three.
  "safe.propose": ["trading", "payments", "identity"],
  "swap.preview": ["research"],
  "solana.read": ["research"],
  "solana.transfer": ["payments"],
  "solana.swap.quote": ["research"],
  "solana.swap.prepare": ["trading"],
});

function frozenTable(table: Record<string, KitModule[]>): Readonly<Record<string, readonly KitModule[]>> {
  for (const needs of Object.values(table)) Object.freeze(needs);
  return Object.freeze(table);
}

/** The modules a built-in action needs, all of them, or null for an id the kit does not ship. */
export function builtInModules(id: string): readonly KitModule[] | null {
  return Object.hasOwn(ACTION_MODULES, id) ? ACTION_MODULES[id]! : null;
}

/**
 * What one call needs on top of the table, by its terms: the input asked for, or
 * the params an intent holds. A bridge to an address other than the sender's pays
 * that address. Terms that do not name both are let through here, for `prepare`:
 * with no `to_address` a bridge goes to its sender, and with no sender
 * `bridge.prepare` gives its own input error. `execute` has no builder after it
 * to say so, and asks namesNoRecipient as well.
 */
function alsoNeeds(id: string, terms: unknown): { module: KitModule; why: string } | null {
  if (id !== "bridge.prepare") return null;
  const { from, to } = bridgeEnds(terms);
  if (typeof from !== "string" || typeof to !== "string" || from.toLowerCase() === to.toLowerCase()) return null;
  return { module: "payments", why: "this bridge pays another address (its to_address is not its from_address)" };
}

/**
 * A bridge intent whose params lack one of the two addresses, so nothing shows
 * whom it pays. The built-in builder stores both on every step; an action of
 * your own registered under its id may not.
 */
function namesNoRecipient(id: string, params: unknown): boolean {
  if (id !== "bridge.prepare") return false;
  const { from, to } = bridgeEnds(params);
  return typeof from !== "string" || typeof to !== "string";
}

function bridgeEnds(terms: unknown): { from?: unknown; to?: unknown } {
  if (typeof terms !== "object" || terms === null) return {};
  const { from_address: from, to_address: to } = terms as { from_address?: unknown; to_address?: unknown };
  return { from, to };
}

/**
 * Actions whose proceeds go to an address the intent names as the signer's own:
 * the bridge's `from_address`, the swap's `taker`. Where the signer's account is
 * not known, nothing shows that it is.
 */
const PAYS_NAMED_ACCOUNT: readonly string[] = ["swap.prepare", "bridge.prepare"];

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

const HOW = "Only the owner can add a module, when the kit is started: SATO_MODULES for the CLI and the MCP server, the modules option in code. --modules can only narrow SATO_MODULES; it is the list itself where SATO_MODULES is not set. Nothing in this session can add one.";

/** An action the chosen modules do not cover. `module` is the one that is missing, or null when no single module would allow it: the message names each. */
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
const and = (names: readonly KitModule[]) => names.join(", ").replace(/, ([^,]+)$/, " and $1");

/** The refusal of `execute` where no module that prepares anything is enabled. */
export function nothingToExecute(modules: readonly KitModule[]): ModuleNotEnabledError {
  return new ModuleNotEnabledError(
    `execute runs an intent that a trading, payments or identity action prepared, and none of those modules is on (${enabled(modules)}). Nothing was signed. ${HOW}`,
    "execute", null,
  );
}

export type ModuleGate = {
  readonly modules: readonly KitModule[];
  /** The modules an action known by this id needs, else null. */
  modulesOf(id: string): readonly KitModule[] | null;
  /** Why the action with this id may not be found, described, read or prepared; null when it may, or when nothing is known by that id. */
  refusal(id: string): ModuleNotEnabledError | null;
  /** Why this one call may not be prepared though its action may: its terms need one more module. */
  termsRefusal(id: string, terms: unknown): ModuleNotEnabledError | null;
  /** Both, for running an intent that names this action and holds these params. An action nothing is known about is refused, and so is a bridge that does not name both its addresses. */
  executeRefusal(id: string, params: unknown): ModuleNotEnabledError | null;
  /** Why an intent of this action may not go to a signer whose account is not known; null when it may. `renew` says how to prepare it again. */
  unknownAccountRefusal(id: string, intentId: string, renew: string): ModuleNotEnabledError | null;
  /** The same for what a caller typed: an action id or a tool name. */
  refusalForName(name: string): ModuleNotEnabledError | null;
  allows(a: AnyAction): boolean;
};

/**
 * The check for one chosen set. A built-in id needs the modules of the table,
 * all of them, whatever the object registered under it says. A custom action
 * needs the module it states; with none stated it is refused, as is a
 * "research" action that has a `build` or declares an effect beyond read, quote
 * and simulate, and any action that states "automation". What the code of a
 * custom action does is not looked at. Read once, when the kit is made.
 */
export function moduleGate(modules: readonly KitModule[], actions: readonly AnyAction[]): ModuleGate {
  const own = new Map<string, { needs: readonly KitModule[] | null; problem: string | null }>();
  const names = new Map<string, string>();
  for (const id of Object.keys(ACTION_MODULES)) names.set(id, id).set(id.replace(/\./g, "_"), id);
  for (const a of actions) {
    const { id, name, effects } = a.descriptor;
    const stated: unknown = a.module;
    if (stated !== undefined && !isModule(stated)) throw new Error(`action "${id}" states an unknown module ${JSON.stringify(stated)}; the modules are ${KIT_MODULES.join(", ")}`);
    const needs = builtInModules(id) ?? (stated ? [stated] : null);
    const passive = typeof (a as { build?: unknown }).build !== "function" && effects.length > 0 && effects.every((e) => PASSIVE_EFFECTS.includes(e));
    const problem = needs === null ? `does not say which module it belongs to; its developer states one with "module" on the action`
      : needs.includes("automation") ? `states the automation module, and nothing runs under that one yet`
      : needs.includes("research") && !passive ? "cannot be a research action: it prepares something, or declares an effect other than read, quote and simulate"
      : null;
    own.set(id, { needs, problem });
    names.set(id, id).set(name, id);
  }

  const modulesOf = (id: string) => own.get(id)?.needs ?? builtInModules(id);

  function refusal(id: string): ModuleNotEnabledError | null {
    const problem = own.get(id)?.problem;
    if (problem) return new ModuleNotEnabledError(`"${id}" ${problem}. While modules are chosen (${enabled(modules)}) it is refused.`, id, null);
    const needs = modulesOf(id) ?? [];
    const missing = needs.filter((m) => !modules.includes(m));
    if (missing.length === 0) return null;
    const what = needs.length === 1 ? `the ${needs[0]} module, which is not on`
      : `the ${and(needs)} modules together, and ${and(missing)} ${missing.length === 1 ? "is" : "are"} not on`;
    return new ModuleNotEnabledError(`"${id}" needs ${what} (${enabled(modules)}). ${HOW}`, id, missing.length === 1 ? missing[0]! : null);
  }

  function termsRefusal(id: string, terms: unknown): ModuleNotEnabledError | null {
    const more = alsoNeeds(id, terms);
    if (more === null || modules.includes(more.module)) return null;
    return new ModuleNotEnabledError(`"${id}" needs the ${more.module} module too here, because ${more.why}, and ${more.module} is not on (${enabled(modules)}). ${HOW}`, id, more.module);
  }

  return {
    modules,
    modulesOf,
    refusal,
    termsRefusal,
    executeRefusal(id, params) {
      const r = refusal(id) ?? termsRefusal(id, params);
      if (r) return r;
      if (!modules.includes("payments") && namesNoRecipient(id, params)) {
        return new ModuleNotEnabledError(`this "${id}" intent does not name both a from_address and a to_address, so it may pay another address. That needs the payments module too, and payments is not on (${enabled(modules)}). Nothing was signed. ${HOW}`, id, "payments");
      }
      const needs = modulesOf(id);
      if (needs !== null && !needs.includes("research")) return null;
      return new ModuleNotEnabledError(`this kit cannot tell which module "${id}" belongs to, so while modules are chosen (${enabled(modules)}) it does not run its intent. Nothing was signed.`, id, null);
    },
    unknownAccountRefusal(id, intentId, renew) {
      if (modules.includes("payments") || !PAYS_NAMED_ACCOUNT.includes(id)) return null;
      return new ModuleNotEnabledError(
        `intent ${intentId} was not signed: the configured signer states no account and its address() gave none, so the kit cannot tell whether "${id}" pays the signer's own account or another address. ` +
          `Paying another address needs the payments module too, and payments is not on (${enabled(modules)}). Nothing was signed or sent. This intent is out of use; ${renew}. ${HOW}`,
        id, "payments",
      );
    },
    refusalForName(name) {
      const q = String(name).trim();
      if (q.toLowerCase() === "execute") return hasGrant(modules) ? null : nothingToExecute(modules);
      const id = names.get(q) ?? names.get(q.toLowerCase())
        ?? (q.toLowerCase() === "payment" ? "x402.prepare" : undefined); // the tool that looks at what that action made
      return id === undefined ? null : refusal(id);
    },
    allows: (a) => refusal(a.descriptor.id) === null,
  };
}
