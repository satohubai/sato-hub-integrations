// BRIDGE. Lets a framework drive an installed `sato-agent` kit, so both use one
// wallet, one set of limits and one history. The kit decides everything about
// money; this file builds a command line, runs it and reads the answer. It never
// opens the kit's folder, wallet or ledger, and it never runs a command twice.
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { KIT_COMMANDS } from "./commands.generated.js";
import { outcomeFor, parseEnvelope, statusOf } from "./result.js";
import type { BridgeResult, BridgeStatus, KitEnvelope } from "./result.js";
import { runCli } from "./run.js";
import { ACTION_TOOLS, JOB_ID_PATTERN, READ_TOOLS } from "./specs.js";
import type { KitArgs, ToolGroup, ToolSpec } from "./specs.js";

export { SNAPSHOT_KIT_VERSION, KIT_COMMANDS } from "./commands.generated.js";
export { READ_TOOLS, ACTION_TOOLS, JOB_ID_PATTERN } from "./specs.js";
export type { ToolSpec, ToolGroup, KitArgs } from "./specs.js";
export type { BridgeResult, BridgeStatus, BridgeOutcome, KitEnvelope } from "./result.js";

/** Long, because stopping a run that spends leaves its outcome unknown. A gift card alone can wait 240 s. */
export const DEFAULT_TIMEOUT_MS = 300_000;

/** The kit's README install line. */
export const KIT_INSTALL_COMMAND = "npm install --ignore-scripts --prefix ~/.sato-agent-cli github:satohubai/sato-agent#v0.6.7";

/** v0.6.7 does not print the document the bridge reads; change the tag above with the first release that does. */
export const KIT_TOO_OLD = "The bridge needs a sato-agent release newer than 0.6.7, one whose --json answer has a `sato_agent` block.";

export type KitBridgeOptions = {
  /** The kit's program, or a program with its first arguments, such as ["node", "/path/bin/sato-agent.js"]. Default "sato-agent". */
  cli?: string | readonly string[];
  /** The kit's folder, passed to it as SATO_AGENT_HOME. The bridge does not open it. */
  home?: string;
  /** Extra variables for the kit, over this process's own. */
  env?: Record<string, string | undefined>;
  /** Time limit for one run. A run that is stopped is "unconfirmed". */
  timeoutMs?: number;
};

export type BridgeTool = {
  name: string;
  title: string;
  group: ToolGroup;
  command: string;
  description: string;
  schema: z.ZodType<Record<string, unknown>>;
  /** The same schema as JSON Schema. */
  jsonSchema: Record<string, unknown>;
  execute(input?: unknown): Promise<BridgeResult>;
};

export type BridgeCheck = {
  found: boolean;
  /** The kit's version, or null when it could not be read. */
  version: string | null;
  features: {
    /** Job ids: the same id is never sent twice, from any host. */
    job_ids: boolean;
    /** The kit's spending-authority mode as it reports it, or null when it does not say. */
    authority_mode: string | null;
    /** The modules the owner chose, or null when none were chosen (or it could not be read). */
    modules: string[] | null;
  };
  /** Commands the bridge has a tool for that this kit does not list. */
  missing_commands: string[];
  addresses: { evm: string | null; solana: string | null };
  message: string;
};

type Listed = { version: string | null; commands: Set<string>; modules: string[] | null };

type Call = {
  command: string;
  args: KitArgs;
  spends: boolean;
  job?: { id: string | null; supported: boolean };
};

const jsonOf = (schema: z.ZodType): Record<string, unknown> => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
};

const spendingCommands = new Set<string>(KIT_COMMANDS.filter((c) => c.kind === "spend").map((c) => c.command));

export type KitBridge = ReturnType<typeof createKitBridge>;

export function createKitBridge(opts: KitBridgeOptions = {}) {
  const command = typeof opts.cli === "string" ? [opts.cli] : [...(opts.cli ?? ["sato-agent"])];
  if (!command[0]) throw new TypeError("cli names no program");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = (): NodeJS.ProcessEnv => ({ ...process.env, ...opts.env, ...(opts.home ? { SATO_AGENT_HOME: opts.home } : {}) });

  // Held only while this process runs: what was tried and left unconfirmed, and,
  // for a kit without job ids, which ids this bridge has already run.
  const unconfirmed = new Map<string, string | null>();
  const usedIds = new Set<string>();
  let listed: Promise<Listed | null> | null = null;
  // Why the list could not be read: a program ran but did not answer as the kit does with --json.
  let ranUnreadably = false;

  function refusedHere(name: string, status: BridgeStatus, code: string, message: string, call?: Pick<Call, "spends" | "job">): BridgeResult {
    return {
      ok: false, status, ran: false, command: name, exit_code: null, envelope: null, code, message, next: null,
      job: call?.spends && call.job ? { ...call.job, existing: false, record: null } : null,
      approval: null,
      outcome: call?.spends ? outcomeFor({ status, ran: false, dryRun: false, code, envelope: null }) : null,
    };
  }

  async function invoke(call: Call): Promise<BridgeResult> {
    const { args } = call;
    const words = call.command.split(" ");
    const tail = [
      ...args.options.map(([flag, value]) => `--${flag}=${value}`),
      ...args.flags.map((flag) => `--${flag}`),
      ...(call.job?.supported && call.job.id ? [`--job-id=${call.job.id}`] : []),
      ...(args.positionals.length ? ["--", ...args.positionals] : []),
    ];
    if (tail.some((a) => a.includes("\0"))) return refusedHere(call.command, "usage", "invalid_input", "An argument holds a zero byte. Nothing ran.", call);
    const run = await runCli(command, [...words, "--json", ...tail], env(), timeoutMs);
    if (!run.started) {
      const missing = run.startError === "ENOENT";
      return refusedHere(call.command, "error", "not_configured", missing ? notFound() : `The kit could not be started (${run.startError}). Nothing ran.`, call);
    }

    const envelope = parseEnvelope(run.stdout);
    const status = statusOf(run, envelope);
    const own = envelope?.sato_agent ?? null;
    const code = own?.error?.code ?? (run.stopped ?? (envelope ? null : "no_document"));
    const message = own?.error?.message
      ?? (run.stopped === "timeout" ? `The kit was stopped after ${timeoutMs} ms. What it did is not known.`
        : run.stopped === "output_limit" ? "The kit was stopped: its answer was too long. What it did is not known."
        : envelope ? null : "The kit gave no document that can be read. What it did is not known.");
    const dryRun = args.flags.includes("dry-run");
    const existing = envelope?.existing === true;
    const jobId = typeof envelope?.job_id === "string" ? envelope.job_id : call.job?.id ?? null;
    return {
      ok: status === "ok",
      status,
      ran: true,
      command: call.command,
      exit_code: run.exitCode,
      envelope,
      code,
      message,
      next: own?.next ?? null,
      job: call.spends && call.job ? { id: jobId, supported: call.job.supported, existing, record: existing ? envelope?.job ?? null : null } : null,
      approval: status === "needs_owner"
        ? {
            request: envelope?.needs_approval ?? null,
            owner_args: [...words, ...tail],
          }
        : null,
      outcome: call.spends ? outcomeFor({ status, ran: true, dryRun, code, envelope }) : null,
    };
  }

  const notFound = () =>
    `The sato-agent kit was not found (${command.join(" ")}). Install it with:\n  ${KIT_INSTALL_COMMAND}\n${KIT_TOO_OLD}\nThen pass cli: "${join(homedir(), ".sato-agent-cli", "node_modules", ".bin", "sato-agent")}" to createKitBridge.`;

  const whyNoList = () => (ranUnreadably ? `${command.join(" ")} ran and did not answer with the kit's --json document. ${KIT_TOO_OLD}` : notFound());

  /** The installed kit's own command list, read once. null: it could not be read (asked again next time). */
  function commandList(): Promise<Listed | null> {
    listed ??= invoke({ command: "help", args: { options: [], flags: [], positionals: [] }, spends: false }).then((r) => {
      const doc = r.ok ? r.envelope : null;
      ranUnreadably = r.ran && (!doc || !Array.isArray(doc.commands));
      if (!doc || !Array.isArray(doc.commands)) {
        listed = null;
        return null;
      }
      const modules = (doc.modules as { chosen?: unknown } | undefined)?.chosen;
      return {
        version: doc.sato_agent.version ?? null,
        commands: new Set((doc.commands as Array<{ command?: unknown }>).map((c) => String(c.command))),
        modules: Array.isArray(modules) ? modules.map(String) : null,
      };
    });
    return listed;
  }

  async function execute(spec: ToolSpec, input: unknown): Promise<BridgeResult> {
    const spends = spec.group === "action";
    const parsed = spec.schema.safeParse(input ?? {});
    if (!parsed.success) {
      const why = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
      return refusedHere(spec.command, "usage", "invalid_input", `${why}. Nothing ran.`, { spends, job: spends ? { id: null, supported: false } : undefined });
    }
    const data = parsed.data;
    const list = await commandList();
    const none = { spends, job: spends ? { id: null, supported: false } : undefined };
    if (!list) return refusedHere(spec.command, "error", "not_configured", `The kit's command list could not be read, so nothing ran. ${whyNoList()}`, none);
    if (!list.commands.has(spec.command)) {
      return refusedHere(spec.command, "error", "not_in_kit", `This installed kit (${list.version ?? "version not known"}) does not list \`${spec.command}\`, for its version or for the modules the owner chose. Nothing ran.`, none);
    }
    const args = spec.args(data);
    if (!spends) return invoke({ command: spec.command, args, spends: false });

    const dry = args.flags.includes("dry-run");
    const supported = list.commands.has("job");
    // `--collect` asks for an earlier payment's answer: the kit takes no job id with it.
    const collect = args.flags.includes("collect");
    if (dry || collect) return invoke({ command: spec.command, args, spends: true, job: { id: null, supported } });

    const given = typeof data.job_id === "string" ? data.job_id : null;
    const id = given ?? `job_${randomBytes(8).toString("hex")}`;
    const job = { id, supported };
    const key = JSON.stringify([spec.command, args]);
    if (!supported) {
      if (unconfirmed.has(key)) return refusedHere(spec.command, "refused", "repeat_of_unconfirmed", "This same action was tried and is unconfirmed, and the installed kit has no job ids, so it is not run again. Look it up with sato_agent_history or `sato-agent reconcile`.", { spends, job });
      if (given && usedIds.has(given)) return refusedHere(spec.command, "refused", "job_id_used", `The installed kit has no job ids, so this bridge does not run job_id ${given} a second time.`, { spends, job });
      usedIds.add(id);
    } else if (!given && unconfirmed.has(key)) {
      const earlier = unconfirmed.get(key)!;
      return refusedHere(spec.command, "refused", "repeat_of_unconfirmed", `This same action was tried as job ${earlier} and is unconfirmed, so it is not run as a new one. Pass job_id "${earlier}" to look it up, or a new job_id of your own only if it is meant to happen a second time.`, { spends, job: { id: earlier, supported } });
    }
    const result = await invoke({ command: spec.command, args, spends: true, job });
    if (result.status === "unconfirmed") unconfirmed.set(key, result.job?.id ?? id);
    else if (result.ran && (result.ok || result.job?.id === unconfirmed.get(key))) unconfirmed.delete(key);
    return result;
  }

  const tool = (spec: ToolSpec): BridgeTool => ({
    name: spec.name,
    title: spec.title,
    group: spec.group,
    command: spec.command,
    description: spec.description,
    schema: spec.schema,
    jsonSchema: jsonOf(spec.schema),
    execute: (input) => execute(spec, input),
  });

  return {
    /**
     * Run one kit command yourself. `words` is the command ("policy show"), `options` become `--name=value` (true: `--name`,
     * false or undefined: left out), `positionals` go after `--`. No job id is added here.
     */
    run(words: string, input: { options?: Record<string, string | number | boolean | readonly string[] | undefined>; positionals?: readonly string[] } = {}): Promise<BridgeResult> {
      if (!/^[a-z][a-z0-9-]*( [a-z][a-z0-9-]*)*$/.test(words)) return Promise.resolve(refusedHere(words, "usage", "invalid_input", "Not a command name. Nothing ran."));
      const args: KitArgs = { options: [], flags: [], positionals: [...(input.positionals ?? [])] };
      for (const [name, value] of Object.entries(input.options ?? {})) {
        if (!/^[a-z][a-z0-9-]*$/.test(name) || name === "json") return Promise.resolve(refusedHere(words, "usage", "invalid_input", `Not an option name: ${name}. Nothing ran.`));
        if (value === true) args.flags.push(name);
        else if (value !== false && value !== undefined) for (const one of Array.isArray(value) ? value : [value]) args.options.push([name, String(one)]);
      }
      return invoke({ command: words, args, spends: spendingCommands.has(words) });
    },

    /** READ tools only, unless `actions` is true. */
    tools(toolOpts: { actions?: boolean } = {}): BridgeTool[] {
      return [...READ_TOOLS, ...(toolOpts.actions === true ? ACTION_TOOLS : [])].map(tool);
    },

    /** Is the kit there, what does it list, and which addresses does it have. It signs nothing. */
    async check(): Promise<BridgeCheck> {
      listed = null;
      const list = await commandList();
      if (!list) {
        // found: a program answered to that name, whether or not the bridge can read it.
        return { found: ranUnreadably, version: null, features: { job_ids: false, authority_mode: null, modules: null }, missing_commands: [], addresses: { evm: null, solana: null }, message: whyNoList() };
      }
      // `doctor` makes no network call and prints the two addresses, never a key.
      const doctor = await invoke({ command: "doctor", args: { options: [], flags: [], positionals: [] }, spends: false });
      const d: Partial<KitEnvelope> = doctor.ok && doctor.envelope ? doctor.envelope : {};
      const str = (v: unknown) => (typeof v === "string" ? v : null);
      const missing = [...READ_TOOLS, ...ACTION_TOOLS].map((t) => t.command).filter((c) => !list.commands.has(c));
      const jobIds = list.commands.has("job");
      const addresses = { evm: str(d.evm_address), solana: str(d.solana_address) };
      return {
        found: true,
        version: list.version,
        features: { job_ids: jobIds, authority_mode: str(d.authority), modules: list.modules },
        missing_commands: missing,
        addresses,
        message: [
          `sato-agent ${list.version ?? "(version not read)"} was found.`,
          jobIds ? "It has job ids." : "It has no job ids: do not repeat an action whose outcome is unconfirmed, because nothing stops it from being sent twice.",
          addresses.evm || addresses.solana ? null : "No wallet address was read: the owner runs `sato-agent init` once.",
        ].filter(Boolean).join(" "),
      };
    },
  };
}

