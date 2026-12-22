// A kit that reads and quotes and can do nothing else. It holds no signer, no
// intent store and no secret, and this file imports none of them: that is what
// keeps them out of a research process. createKit is the kit for the rest.
import { parseExecuteRequest } from "./spec/index.js";
import { nothingToExecute } from "./modules.js";
import { readSide } from "./read-side.js";
import type { ActionContext, CreateKitOptions, Kit } from "./types.js";
import { KIT_USER_AGENT } from "./version.js";

export type ReadOnlyKitOptions = Pick<CreateKitOptions, "policy" | "rpc" | "solanaRpc" | "actions" | "fetch" | "clock" | "fixtures" | "userAgent" | "modules" | "outside">;

export function createReadOnlyKit(opts: ReadOnlyKitOptions): Kit {
  const side = readSide(opts.actions ?? [], opts.modules, opts.outside);
  const ctx: ActionContext = {
    fetch: opts.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args)),
    clock: opts.clock ?? (() => Date.now()),
    rpc: opts.rpc,
    solanaRpc: opts.solanaRpc,
    policy: opts.policy,
    userAgent: opts.userAgent ?? KIT_USER_AGENT,
    fixtures: opts.fixtures,
  };
  return {
    ...(side.gate ? { modules: side.gate.modules } : {}),
    ...(opts.outside ? { outside: opts.outside } : {}),
    read: (id, input) => side.read(id, input, ctx),
    async prepare(id) {
      const a = side.lookup(id);
      throw new Error("build" in a ? `this kit only reads: it does not prepare "${id}"` : `action "${id}" has no prepare step; use read`);
    },
    async execute(req) {
      const parsed = parseExecuteRequest(req);
      if (!parsed.ok) throw new Error(parsed.error);
      if (side.gate) throw nothingToExecute(side.gate.modules);
      throw new Error(`unknown intent_id ${parsed.request.intent_id}`);
    },
    payment: async () => { throw new Error("this kit only reads: it holds no intents, so it has no payment to look at"); },
    outcome: async () => { throw new Error("this kit only reads: it holds no intents, so it has no outcome to show"); },
    describe: side.describe,
    search: side.search,
    receipts: {
      durable: false,
      append: async () => { throw new Error("this kit only reads: it writes no receipt"); },
      read: async () => [],
      verify: async () => ({ ok: true, broken_at: null }),
    },
  };
}
