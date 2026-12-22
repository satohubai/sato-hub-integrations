// @satohub/kit/goat — consume a GOAT SDK plugin as kit actions (see goat-consume.ts),
// and give a GOAT agent the installed kit's tools (bridgeGoatPlugin).
import type { BridgeTool } from "../bridge/index.js";

export * from "./goat-consume.js";

/**
 * The bridge's tools as a GOAT plugin, for getOnChainTools({ wallet, plugins }).
 * No runtime import of @goat-sdk. The tools use the installed kit's wallet,
 * never the GOAT wallet client. Their `parameters` are zod 4 schemas.
 */
export function bridgeGoatPlugin(tools: readonly BridgeTool[]) {
  const list = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.schema,
    execute: async (input: unknown) => t.execute(input),
  }));
  return {
    name: "sato-agent",
    toolProviders: [] as object[],
    supportsChain: (_chain: unknown) => true,
    getTools: (_walletClient?: unknown) => list,
  };
}
