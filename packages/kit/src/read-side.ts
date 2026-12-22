// What every kit does with an action before anything is prepared: find it, hold
// it to the chosen modules, run it when it only reads, describe it, search.
// Shared by createKit and the read-only kit, so the two cannot drift apart.
import { approvalHints } from "./spec/index.js";
import type { ActionDescriptor } from "./spec/index.js";
import { PASSIVE_EFFECTS, moduleGate, parseKitModules } from "./modules.js";
import type { KitModule, ModuleGate } from "./modules.js";
import type { OutsideCatalog } from "./outside/catalog.js";
import { assertNoneOutside } from "./outside/errors.js";
import type { ActionContext, AnyAction, ReadAction } from "./types.js";

function isReadAction(a: AnyAction): a is ReadAction {
  return typeof (a as ReadAction).run === "function";
}

export type ReadSide = {
  /** Null when no modules were chosen: then nothing is held back. */
  gate: ModuleGate | null;
  lookup(id: string): AnyAction;
  read<O>(id: string, input: unknown, ctx: ActionContext): Promise<O>;
  describe(id: string): ActionDescriptor;
  search(q: string): ActionDescriptor[];
};

export function readSide(registered: readonly AnyAction[], modules: readonly KitModule[] | undefined, outside?: OutsideCatalog): ReadSide {
  assertNoneOutside(registered, outside);
  const actions = new Map<string, AnyAction>();
  for (const a of registered) {
    if (actions.has(a.descriptor.id)) throw new Error(`duplicate action id "${a.descriptor.id}"`);
    actions.set(a.descriptor.id, a);
  }
  const gate = modules === undefined ? null : moduleGate(parseKitModules(modules), registered);

  function lookup(id: string): AnyAction {
    const refused = gate?.refusal(id);
    if (refused) throw refused;
    const a = actions.get(id);
    // Only for a name no action of this kit has: an outside entry is never found in the place of one.
    if (!a) throw outside?.refusal(id) ?? new Error(`unknown action "${id}"`);
    return a;
  }

  return {
    gate,
    lookup,
    async read<O>(id: string, input: unknown, ctx: ActionContext): Promise<O> {
      const a = lookup(id);
      const effects = a.descriptor.effects;
      if (!isReadAction(a) || effects.length === 0 || !effects.every((e) => PASSIVE_EFFECTS.includes(e))) {
        throw new Error(`action "${id}" is not read-only (effects: ${effects.join(", ") || "none"}); use prepare`);
      }
      return (await a.run(input, ctx)) as O;
    },
    describe(id) {
      const d = lookup(id).descriptor;
      return { ...d, approval_hints: approvalHints(d.effects) } as ActionDescriptor;
    },
    search(q) {
      const needle = q.trim().toLowerCase();
      return [...actions.values()]
        .filter((a) => !gate || gate.allows(a))
        .map((a) => a.descriptor)
        .filter((d) => !needle || d.id.toLowerCase().includes(needle) || d.title.toLowerCase().includes(needle));
    },
  };
}
