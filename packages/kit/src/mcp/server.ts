// The kit's local MCP server. Its tools are exactly toolDefinitions({ actions,
// toolsets, mode, tools }) — the ONE tool surface — with that mode's instructions.
//
// The mode (KIT_MODES) is read once, when the server is built. In research mode
// a name the server does not list is not found by actions_search, not described
// and not run, whatever spelling it comes in: every lookup goes through `defs`.
// There is no tool that changes the mode, proxies another server or runs a command.
//
// The modules are the kit's own (kit.modules), never an option or an argument
// here: the kit refuses what they do not cover, and this server lists, finds and
// describes only what they do.
//
// - read tools      → kit.read
// - prepare tools   → kit.prepare. A refused intent (policy.ok false) is a
//                     normal result: the refusals are in structuredContent.
// - execute         → kit.execute({ intent_id }) and nothing else.
// - status / actions_search / actions_describe → meta handlers here.
//
// Every result carries structuredContent (verification data lives there) and a
// text mirror capped at TEXT_MIRROR_MAX_CHARS (~5K tokens), truncated with a note.
// runStdio is the ONLY path that attaches a signer: the server is never served
// over HTTP from this package.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ActionDescriptor, SatoPolicy } from "../spec/index.js";
import { POLICY_SCHEMA_ID, approvalHints, parsePolicyFile } from "../spec/index.js";
import type { AnyAction, Kit, KitFetch } from "../types.js";
import {
  readActionsStatusDoc,
  type StatusFetch,
  PASSIVE_EFFECTS,
  RESEARCH_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
  buildStatus,
  moduleInstructions,
  notOfferedInResearch,
  parseKitMode,
  resolveTool,
  toolDefinitions,
} from "../surface/index.js";
import type { KitMode, ToolDef, Toolsets } from "../surface/index.js";
import { lookAtPayment, paymentWords } from "../surface/payment.js";
import { doorMessage, sendErrorDetails } from "../send-errors.js";
import { chosenModules, loadKitFromEnv, modeFromEnv } from "../config/index.js";
import type { LoadKitOptions } from "../config/index.js";
import { GRANT_MODULES, builtInModules, hasGrant, moduleErrorDetails, moduleGate } from "../modules.js";
import { outsideErrorDetails } from "../outside/errors.js";
import { stopErrorDetails } from "../stop.js";
import { KIT_USER_AGENT, KIT_VERSION } from "../version.js";

export const SERVER_NAME = "sato-kit";
/** ~5K tokens at ~4 characters per token. */
export const TEXT_MIRROR_MAX_CHARS = 20_000;
export const STATUS_FETCH_TIMEOUT_MS = 5_000;

export type KitMcpServerOptions = {
  /**
   * What this server may offer at all (see KIT_MODES). Default "trade": a kit
   * does not say whether it has a signer, so the server cannot tell for a host
   * that builds it in code. Pass "research" for a server with no way to spend.
   */
  mode?: KitMode;
  toolsets?: Toolsets;
  /** Exactly these tools (names or action ids), instead of `toolsets`. An error when the mode does not allow one. */
  tools?: readonly string[];
  /** The actions the kit was built with. Without them the tools are derived from kit.search(""). */
  actions?: readonly AnyAction[];
  /** The policy in force (for status). Default: the default policy. */
  policy?: SatoPolicy;
  /** Signer kind for status, or null for none. */
  signerKind?: string | null;
  /** Fetch for actions-status.json. Default globalThis.fetch. */
  fetch?: KitFetch;
  /** Overrides ACTIONS_STATUS_URL (tests). */
  actionsStatusUrl?: string;
};
/** `mode` defaults to modeFromEnv(): "trade" when a signer is configured, "research" when none is. */
export type RunStdioOptions = LoadKitOptions & Pick<KitMcpServerOptions, "toolsets" | "tools">;

/**
 * Stand-ins for actions known only by descriptor: prepare iff any effect is not
 * passive. A kit with modules lists only what they allow, but not under which
 * one: a custom action is then listed under research when it only reads, else
 * under the first other module. The kit holds the real one when it runs.
 */
function actionsFromKit(kit: Kit): AnyAction[] {
  const grant = kit.modules && GRANT_MODULES.find((m) => kit.modules!.includes(m));
  return kit.search("").map((d: ActionDescriptor) => {
    const passive = d.effects.length > 0 && d.effects.every((e) => PASSIVE_EFFECTS.includes(e));
    const module = kit.modules && !builtInModules(d.id) ? (passive ? "research" : grant) : undefined;
    return {
      descriptor: d,
      ...(module ? { module } : {}),
      [passive ? "run" : "build"]: async () => { throw new Error("stand-in"); },
    } as unknown as AnyAction;
  });
}

function defaultPolicy(): SatoPolicy {
  const p = parsePolicyFile({ schema: POLICY_SCHEMA_ID });
  if (!p.ok) throw new Error(p.error);
  return p.policy;
}

export function textMirror(header: string, value: unknown): string {
  let body: string;
  try {
    body = JSON.stringify(value, null, 2) ?? "null";
  } catch {
    body = String(value);
  }
  const full = `${header}\n${body}`;
  if (full.length <= TEXT_MIRROR_MAX_CHARS) return full;
  const note = "\n… [truncated: the text mirror is capped; the complete result is in structuredContent]";
  return full.slice(0, TEXT_MIRROR_MAX_CHARS - note.length) + note;
}

function ok(header: string, structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: textMirror(header, structured) }], structuredContent: structured };
}

/**
 * Meta key for a failed call's machine-readable detail: the error message, and
 * either `refusals` or, for a send that may have or did go out, `code`
 * ("uncertain_send" | "sent_not_recorded"), `send_state`, `counted`,
 * `intent_id`, `receipt` and any hash or signature. A call that needs a module
 * this server was not started with has `code` "module_not_enabled" and `module`.
 * One refused by the owner's stop has `code` "kit_stopped". No tool here ends a stop.
 * One that names an outside action has `code` "outside_action_not_run", `action` and `next`.
 */
export const ERROR_META_KEY = "ai.satohub/error";

// A failed call carries no structuredContent: clients validate structuredContent
// against the tool's outputSchema even when isError is set. The detail goes in
// _meta (and the text mirror) instead.
function fail(message: string, extra: Record<string, unknown> = {}): CallToolResult {
  return { isError: true, content: [{ type: "text", text: textMirror(`Error: ${message}`, extra) }], _meta: { [ERROR_META_KEY]: { error: message, ...extra } } };
}

async function fetchActionsStatus(f: KitFetch, url: string | undefined): Promise<unknown | null> {
  // An explicit URL (tests) is read alone; the default reads the status branch
  // with the 404-only fallback to the frozen main copy.
  const r = await readActionsStatusDoc(f as unknown as StatusFetch, {
    timeoutMs: STATUS_FETCH_TIMEOUT_MS,
    headers: { "user-agent": KIT_USER_AGENT },
    ...(url ? { primaryUrl: url, fallbackUrl: null } : {}),
  });
  return r.doc;
}

function toMcpTool(d: ToolDef): Tool {
  return {
    name: d.name,
    title: d.title,
    description: d.description,
    inputSchema: d.inputSchema as Tool["inputSchema"],
    outputSchema: d.outputSchema as Tool["outputSchema"],
    annotations: { title: d.title, ...d.annotations, openWorldHint: d.kind !== "meta" || d.name === "payment" },
    _meta: { ...d._meta },
  };
}

export function createKitMcpServer(kit: Kit, opts: KitMcpServerOptions = {}): Server {
  const mode = parseKitMode(opts.mode ?? "trade");
  const actions = opts.actions ?? actionsFromKit(kit);
  const modules = kit.modules;
  const gate = modules ? moduleGate(modules, actions) : null;
  const defs = toolDefinitions({ actions, toolsets: opts.toolsets ?? "default", mode, tools: opts.tools, modules });
  // The trade mode's search and describe also cover registered actions that its toolset does not list,
  // as they always did. Research, chosen modules and an explicit tool list know only what is offered.
  const onlyOffered = mode === "research" || modules !== undefined || opts.tools !== undefined;
  const notOffered = (name: string, otherwise: string) => {
    const refused = gate?.refusalForName(name);
    if (refused) return fail(refused.message, moduleErrorDetails(refused)!);
    const outside = kit.outside?.refusal(name);
    if (outside) return fail(outside.message, outsideErrorDetails(outside)!);
    return fail(mode === "research" ? notOfferedInResearch(name) : otherwise);
  };
  const byName = new Map(defs.map((d) => [d.name, d]));
  const policy = opts.policy ?? defaultPolicy();
  const fetchImpl: KitFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  const statusUrl = opts.actionsStatusUrl;

  const validator = new AjvJsonSchemaValidator();
  const inputValidators = new Map<string, (v: unknown) => { valid: boolean; errorMessage?: string }>();
  function validateInput(d: ToolDef, args: unknown): string | null {
    let v = inputValidators.get(d.name);
    if (!v) {
      try {
        const compiled = validator.getValidator(d.inputSchema as never);
        v = (x: unknown) => compiled(x);
      } catch (e) {
        return `input schema for ${d.name} could not be compiled: ${(e as Error).message}`;
      }
      inputValidators.set(d.name, v);
    }
    const r = v(args);
    return r.valid ? null : r.errorMessage ?? "input does not match the schema";
  }

  function instructionsFor(): string {
    if (mode === "research" && (!modules || hasGrant(modules))) return RESEARCH_INSTRUCTIONS; // the mode is the narrower of the two
    return modules ? moduleInstructions(modules, byName.get("payment")?.kind === "meta") : SERVER_INSTRUCTIONS;
  }

  const server = new Server(
    { name: SERVER_NAME, version: KIT_VERSION, title: "Sato Kit" },
    { capabilities: { tools: { listChanged: false } }, instructions: instructionsFor() },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: defs.map(toMcpTool) }));

  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const d = byName.get(req.params.name);
    if (!d) return notOffered(req.params.name, `unknown tool "${req.params.name}"`);
    const args = req.params.arguments ?? {};
    const invalid = validateInput(d, args);
    if (invalid) return fail(`invalid arguments for ${d.name}: ${invalid}`);
    try {
      switch (d.kind) {
        case "read": {
          const out = await kit.read(d.oda_id!, args);
          const structured = (out && typeof out === "object" && !Array.isArray(out) ? out : { result: out }) as Record<string, unknown>;
          return ok(`${d.name}: result`, structured);
        }
        case "prepare": {
          const intent = await kit.prepare(d.oda_id!, args);
          const head = intent.policy.ok
            ? `${d.name}: prepared intent ${intent.intent_id} (expires ${intent.expires_at}). ${intent.summary}`
            : `${d.name}: refused by the policy pre-flight — ${intent.policy.refusals.map((r) => r.rule).join(", ")}. ${intent.summary}`;
          return ok(head, intent as unknown as Record<string, unknown>);
        }
        case "execute": {
          const { intent_id } = args as { intent_id: string };
          const receipt = await kit.execute({ intent_id });
          return ok(`execute: ${receipt.status}${receipt.tx_hash ? ` ${receipt.tx_hash}` : ""}${receipt.payment ? `; ${paymentWords(receipt.payment)}` : ""}`, receipt as unknown as Record<string, unknown>);
        }
        case "meta":
          return await meta(d.name, args as Record<string, unknown>);
      }
    } catch (e) {
      const refusals = (e as { refusals?: unknown }).refusals;
      return fail(doorMessage(e), sendErrorDetails(e) ?? moduleErrorDetails(e) ?? outsideErrorDetails(e) ?? stopErrorDetails(e) ?? (Array.isArray(refusals) ? { refusals } : {}));
    }
  });

  async function meta(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    if (name === "payment") {
      const p = await lookAtPayment(kit, args);
      return ok(`${paymentWords(p)}. ${p.next}`, p as unknown as Record<string, unknown>);
    }
    if (name === "status") {
      const doc = await fetchActionsStatus(fetchImpl, statusUrl);
      const s = buildStatus({ policy, tools: defs, signerKind: opts.signerKind ?? null, actionsStatus: doc, mode, modules, stop: await kit.stopState?.() });
      return ok(`status: ${s.stopped ? "STOPPED (prepare and execute refuse; ending the stop is the owner's decision), " : ""}kit ${s.kit_version}, ${s.mode ? `mode ${s.mode}, ` : ""}${s.modules ? `modules ${s.modules.join(" + ")}, ` : ""}network ${s.network}, signer ${s.signer}, Sato Status ${s.status_source}`, s as unknown as Record<string, unknown>);
    }
    if (name === "actions_search") {
      const q = typeof args.query === "string" ? args.query : "";
      const results = kit.search(q).filter((x) => !onlyOffered || defs.some((d) => d.oda_id === x.id)).map((x) => ({ id: x.id, name: x.name, title: x.title, effects: [...x.effects] }));
      return ok(`actions_search: ${results.map((r) => r.name).join(", ") || "no match"}`, { results });
    }
    if (name === "actions_describe") {
      const want = String(args.action);
      const def = resolveTool(defs, want);
      const id = def?.oda_id ?? (onlyOffered ? undefined : kit.search("").find((x) => x.id === want || x.name === want)?.id);
      // A meta tool (status) is offered, but is not an action and has no descriptor.
      if (!id) return def ? fail(`no action "${want}"`) : notOffered(want, `no action "${want}"`);
      const descriptor = kit.describe(id);
      return ok(`actions_describe: ${descriptor.id} — ${descriptor.title}`, { descriptor, approval_hints: approvalHints(descriptor.effects) });
    }
    return fail(`unknown meta tool "${name}"`);
  }

  return server;
}

/**
 * Builds the kit from cwd/env and serves it over stdio. The only signer path.
 * Without `mode`, a process with no signer configured serves the research set
 * and loads no signer, key, intent secret or .sato/ folder. Chosen modules
 * decide instead when there are any.
 */
export async function runStdio(opts: RunStdioOptions): Promise<void> {
  const modules = chosenModules(opts.modules, opts.env);
  const loaded = await loadKitFromEnv({ ...opts, mode: opts.mode ?? (modules ? undefined : modeFromEnv(opts.env)) });
  const server = createKitMcpServer(loaded.kit, {
    mode: loaded.mode,
    toolsets: opts.toolsets,
    tools: opts.tools,
    actions: loaded.actions,
    policy: loaded.policy,
    signerKind: loaded.signer?.kind ?? null,
    fetch: opts.fetch,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    server.onclose = () => resolve();
    // The SDK transport does not end when stdin closes; the host closing stdin ends the session.
    process.stdin.once("end", () => { void server.close(); });
    process.stdin.once("close", () => { void server.close(); });
  });
}
