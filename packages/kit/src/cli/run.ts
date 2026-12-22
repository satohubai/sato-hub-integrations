// CLI builder owns this file.
// runCli(argv, io) → exit code: 0 ok, 2 refused by policy, 1 error.
// Commands: read | prepare | execute --intent <id> | payment --intent <id> | outcome --intent <id> | mcp [--toolsets] | doctor | stop | resume | outside; all take --json.
//
// `resume` is the only way in this package to end a stop. The CLI cannot tell
// who types it: an agent with a shell in the project's folder can too.
//
// Cold start matters (npx sato-kit --help must answer in well under 10 s), so
// this file imports nothing heavy at the top: the config loader (viem), the
// tool surface and the MCP server are loaded only by the command that needs them.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { KIT_VERSION } from "../version.js";
// drift.ts imports only node:fs and node:path, so it is cheap to load eagerly for its formatter.
import { driftLines } from "./drift.js";
import type { DriftReport } from "./drift.js";
// send-errors.ts loads only the Solana codec, which needs node:crypto and no package.
import { doorMessage, redactText, sendErrorDetails } from "../send-errors.js";
import type { SendErrorDetails } from "../send-errors.js";
// modules.ts imports nothing.
import { AUTOMATION_NOTE, hasGrant, moduleErrorDetails, moduleGate } from "../modules.js";
import type { KitModule } from "../modules.js";
// outside/errors.ts imports nothing.
import { outsideErrorDetails } from "../outside/errors.js";
// stop.ts imports nothing.
import { stopErrorDetails, stoppedField } from "../stop.js";
import type { StoppedField } from "../stop.js";
import type { AnyAction, Kit } from "../types.js";

export type CliIo = {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: Record<string, string | undefined>;
  cwd: string;
  isTTY: boolean;
  /** Used by doctor to read Sato Status and template drift. Defaults to globalThis.fetch. */
  fetch?: typeof fetch;
};

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_REFUSED = 2;

/** How long doctor waits for Sato Status before reporting it unavailable. */
export const DOCTOR_STATUS_TIMEOUT_MS = 3_000;
/** How long doctor waits for the template drift check before reporting it unavailable. */
export const DOCTOR_DRIFT_TIMEOUT_MS = 3_000;

export const HELP = `sato-kit ${KIT_VERSION} — prepare -> execute for onchain agent actions

Usage:
  sato-kit read <action> --input '<json>'      run a read-only action
  sato-kit prepare <action> --input '<json>'   build an intent; nothing is signed
  sato-kit execute --intent <intent_id>        hand one prepared intent to the signer
  sato-kit payment --intent <intent_id>        where an x402 payment stands; signs nothing
  sato-kit outcome --intent <intent_id>        what happened to an intent, from the local records
  sato-kit mcp [--mode research|trade] [--toolsets default|all]  local MCP server over stdio
  sato-kit doctor                              check config, Sato Status and template drift
  sato-kit stop | resume                       stop this folder's kit; only its owner should resume it
  sato-kit outside <file.json> [<id>]          what outside descriptors state; none of them can run

<action> is an action id (swap.prepare) or a tool name (swap_prepare).
mcp --mode: research reads and quotes only; trade also has the prepare tools and
execute. Without --mode it is trade when SATO_SIGNER is set, else research.
--modules <list> holds the command to these, separated by commas:
  research    reads and quotes; always on, and alone it loads no signer, key or .sato/
  trading     swaps, bridges, approval revokes, multisig lookups (proposals need payments and identity too)
  payments    x402 payments, Solana transfers; with trading, bridges to another address
  identity    ERC-8004 registration
  automation  nothing to run yet
SATO_MODULES holds every command but stop, resume and outside; --modules can only name fewer. A flag holds only the command
it is given to: with SATO_MODULES unset, execute without --modules runs any prepared intent.
payment --ask-again <when> asks the seller for the resource once more, with the authorization
already signed: if-settled only when the chain shows the payment settled; always also when that
is not known, and the seller may then settle it.
Options: --json  --policy <file>  --rpc <url>  --modules <list>  --help  --version
Config: ./policy.json, ./.sato/, SATO_RPC_URL_<CHAIN>, SATO_SIGNER, SATO_MODULES, SATO_OUTSIDE_ACTIONS. Fork network by default.
Exit: 0 ok, 2 refused by policy, 1 error.
`;

type Command = "read" | "prepare" | "execute" | "payment" | "outcome" | "mcp" | "doctor" | "stop" | "resume" | "outside";
const COMMANDS: readonly Command[] = ["read", "prepare", "execute", "payment", "outcome", "mcp", "doctor", "stop", "resume", "outside"];

/** Value flags each command accepts (--json is accepted everywhere). */
const VALUE_FLAGS: Record<Command, readonly string[]> = {
  read: ["--input", "--policy", "--rpc", "--modules"],
  prepare: ["--input", "--policy", "--rpc", "--modules"],
  // execute takes no parameter but the intent id: every other one was bound at prepare.
  // --modules can only refuse the intent, never change it.
  execute: ["--intent", "--modules"],
  payment: ["--intent", "--ask-again", "--modules"],
  outcome: ["--intent", "--modules"],
  mcp: ["--mode", "--modules", "--toolsets", "--policy", "--rpc"],
  doctor: ["--policy", "--rpc", "--modules"],
  stop: [],
  resume: [],
  outside: [],
};

type Refusal = { rule: string; limit: string; observed: string; message: string };
/** `module` is present only with the code "module_not_enabled", when one module would allow the action. */
type CliErrorBody = { code: string; message: string; refusals?: Refusal[]; module?: KitModule } & Partial<Omit<SendErrorDetails, "code">>;

class CliError extends Error {
  constructor(public code: string, message: string, public exit: number = EXIT_ERROR, public refusals?: Refusal[], public sent?: SendErrorDetails, public module?: KitModule) {
    super(message);
  }
}

type Parsed = { command: Command | null; positionals: string[]; flags: Map<string, string>; json: boolean; help: boolean; version: boolean };

function parseArgs(argv: readonly string[]): Parsed {
  const out: Parsed = { command: null, positionals: [], flags: new Map(), json: false, help: false, version: false };
  const all = new Set(Object.values(VALUE_FLAGS).flat());
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") { out.json = true; continue; }
    if (a === "--help" || a === "-h") { out.help = true; continue; }
    if (a === "--version" || a === "-v") { out.version = true; continue; }
    if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(0, eq) : a;
      let value: string | undefined = eq > 0 ? a.slice(eq + 1) : undefined;
      if (!all.has(name)) {
        const why = out.command === "execute" ? "; execute takes only --intent <intent_id> and --modules (every parameter was bound when the intent was prepared)" : "";
        throw new CliError("usage", `unknown option ${name}${why}`);
      }
      if (value === undefined) {
        value = argv[i + 1];
        if (value === undefined) throw new CliError("usage", `${name} needs a value`);
        i++;
      }
      if (out.flags.has(name)) throw new CliError("usage", `${name} given more than once`);
      out.flags.set(name, value);
      continue;
    }
    if (out.command === null && out.positionals.length === 0) {
      if (!(COMMANDS as readonly string[]).includes(a)) throw new CliError("usage", `unknown command "${a}"; expected one of ${COMMANDS.join(", ")}`);
      out.command = a as Command;
      continue;
    }
    out.positionals.push(a);
  }
  return out;
}

function checkFlags(p: Parsed, cmd: Command): void {
  for (const name of p.flags.keys()) {
    if (!VALUE_FLAGS[cmd].includes(name)) {
      const why = cmd === "execute" ? "; execute takes only --intent <intent_id> and --modules (every parameter was bound when the intent was prepared)" : "";
      throw new CliError("usage", `${cmd} does not accept ${name}${why}`);
    }
  }
}

function parseInput(p: Parsed): unknown {
  const raw = p.flags.get("--input");
  if (raw === undefined) throw new CliError("usage", "--input '<json>' is required");
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new CliError("usage", `--input is not valid JSON: ${(e as Error).message}`);
  }
}

function refusalsOf(e: unknown): Refusal[] | undefined {
  const r = (e as { refusals?: unknown } | null)?.refusals;
  return Array.isArray(r) && r.length > 0 ? (r as Refusal[]) : undefined;
}

function toCliError(e: unknown): CliError {
  // A usage error quotes what was typed, and an RPC URL or a key can be typed in the wrong place.
  if (e instanceof CliError) return new CliError(e.code, redactText(e.message), e.exit, e.refusals, e.sent, e.module);
  const message = doorMessage(e);
  const sent = sendErrorDetails(e);
  if (sent) return new CliError(sent.code, message, EXIT_ERROR, undefined, sent);
  const outside = moduleErrorDetails(e);
  if (outside) return new CliError(outside.code, message, EXIT_ERROR, undefined, undefined, outside.module);
  const stopped = stopErrorDetails(e) ?? outsideErrorDetails(e);
  if (stopped) return new CliError(stopped.code, message);
  const refusals = refusalsOf(e);
  if (refusals) return new CliError("refused", message, EXIT_REFUSED, refusals);
  if (/refused by the policy pre-flight/.test(message)) return new CliError("refused", message, EXIT_REFUSED);
  if (e instanceof Error && e.name === "KitConfigError") return new CliError("config", message);
  if (e instanceof Error && e.name === "ActionInputError") return new CliError("invalid_input", message);
  return new CliError("error", message);
}

async function loadKit(p: Parsed, io: CliIo) {
  const { loadKitFromEnv } = await import("../config/index.js");
  const loaded = await loadKitFromEnv({
    cwd: io.cwd,
    env: io.env,
    policyPath: p.flags.get("--policy"),
    rpc: p.flags.get("--rpc"),
    modules: p.flags.get("--modules"),
    fetch: io.fetch,
  });
  noteAutomation(loaded.modules, io);
  return loaded;
}

/**
 * For a command that does not use the file of outside actions, so that a wrong one does not stop it.
 * Laid over the environment and not a copy of it: a copy would read every setting, a signer's key too.
 */
function withoutOutside(io: CliIo): CliIo {
  return { ...io, env: Object.create(io.env, { SATO_OUTSIDE_ACTIONS: { value: undefined } }) as CliIo["env"] };
}

function noteAutomation(modules: readonly KitModule[] | undefined, io: CliIo): void {
  if (modules?.includes("automation")) io.stderr(`sato-kit: ${AUTOMATION_NOTE}\n`);
}

async function resolveAction(loaded: { kit: Kit; actions: readonly AnyAction[]; modules?: readonly KitModule[] }, name: string | undefined, want: "read" | "prepare") {
  if (!name) throw new CliError("usage", `${want} needs an <action> (an action id like chain.read or a tool name like chain_read)`);
  const outside = loaded.modules && moduleGate(loaded.modules, loaded.actions).refusalForName(name);
  if (outside) throw outside;
  const { toolDefinitions, resolveTool } = await import("../surface/index.js");
  const defs = toolDefinitions({ actions: loaded.actions, toolsets: "all", modules: loaded.modules });
  const def = resolveTool(defs, name);
  if (!def || !def.oda_id) throw loaded.kit.outside?.refusal(name) ?? new CliError("unknown_action", `unknown action "${name}"`);
  if (def.kind !== want) {
    const other = def.kind === "prepare" ? "prepare" : "read";
    throw new CliError("wrong_command", `${def.oda_id} is a ${def.kind} action; use sato-kit ${other} ${def.name}`);
  }
  return def.oda_id;
}

type Out = Record<string, unknown>;

async function cmdRead(p: Parsed, io: CliIo): Promise<Out> {
  if (p.positionals.length > 1) throw new CliError("usage", `unexpected argument "${p.positionals[1]}"`);
  const input = parseInput(p);
  const loaded = await loadKit(p, io);
  const id = await resolveAction(loaded, p.positionals[0], "read");
  const result = await loaded.kit.read(id, input);
  return { action: id, result };
}

async function cmdPrepare(p: Parsed, io: CliIo): Promise<Out> {
  if (p.positionals.length > 1) throw new CliError("usage", `unexpected argument "${p.positionals[1]}"`);
  const input = parseInput(p);
  const loaded = await loadKit(p, io);
  const id = await resolveAction(loaded, p.positionals[0], "prepare");
  const intent = await loaded.kit.prepare(id, input);
  if (!intent.policy.ok) {
    const list = intent.policy.refusals.map((r) => `${r.rule} (limit ${r.limit}, observed ${r.observed})`).join("; ");
    throw new CliError("refused", `${id}: the policy pre-flight refused intent ${intent.intent_id}: ${list}`, EXIT_REFUSED, intent.policy.refusals as Refusal[]);
  }
  return { action: id, intent };
}

async function cmdOutside(p: Parsed, io: CliIo): Promise<Out> {
  const [file, id, extra] = p.positionals;
  if (file === undefined || extra !== undefined) throw new CliError("usage", "outside takes a .json file of descriptors and, to see one of them, its id");
  const { showOutside } = await import("./outside.js");
  return showOutside(file, id, io.cwd);
}

async function cmdExecute(p: Parsed, io: CliIo): Promise<Out> {
  if (p.positionals.length > 0) throw new CliError("usage", `unexpected argument "${p.positionals[0]}"; execute takes only --intent <intent_id> and --modules`);
  const id = p.flags.get("--intent");
  if (!id) throw new CliError("usage", "execute needs --intent <intent_id>");
  const loaded = await loadKit(p, io);
  const receipt = await loaded.kit.execute({ intent_id: id });
  return { receipt };
}

async function cmdPayment(p: Parsed, io: CliIo): Promise<Out> {
  if (p.positionals.length > 0) throw new CliError("usage", `unexpected argument "${p.positionals[0]}"; payment takes only --intent <intent_id>, --ask-again and --modules`);
  const id = p.flags.get("--intent");
  if (!id) throw new CliError("usage", "payment needs --intent <intent_id>");
  const when = p.flags.get("--ask-again");
  if (when !== undefined && when !== "if-settled" && when !== "always") throw new CliError("usage", "--ask-again must be if-settled or always");
  const loaded = await loadKit(p, when === undefined ? withoutOutside(io) : io); // the catalog can refuse only the asking
  return { payment: await loaded.kit.payment(id, when === undefined ? {} : { ask_again: when === "always" ? true : "if_settled" }) };
}

async function cmdOutcome(p: Parsed, io: CliIo): Promise<Out> {
  if (p.positionals.length > 0) throw new CliError("usage", `unexpected argument "${p.positionals[0]}"; outcome takes only --intent <intent_id> and --modules`);
  const id = p.flags.get("--intent");
  if (!id) throw new CliError("usage", "outcome needs --intent <intent_id>");
  const loaded = await loadKit(p, withoutOutside(io));
  return { outcome: await loaded.kit.outcome(id) };
}

/**
 * The project's .sato/, where config/index.ts has it too. Spelled out so that
 * stop, resume and doctor's stop line need no config: a broken policy, a wrong
 * setting or a missing package must not keep an owner from stopping the kit.
 */
const satoDirOf = (io: CliIo) => join(io.cwd, ".sato");

async function cmdStop(p: Parsed, io: CliIo): Promise<Out> {
  if (p.positionals.length > 0) throw new CliError("usage", `unexpected argument "${p.positionals[0]}"; stop takes none`);
  const { STOP_FILE, readStop, setStop, stopEntry } = await import("../intent/stop-file.js");
  const dir = satoDirOf(io);
  const newHere = !existsSync(dir);
  // Only a stop this command can see counts, before and after: readStop alone also says stopped where this user cannot look.
  const was = (await stopEntry(dir)) === "there";
  let failed: unknown = null;
  if (!was) await setStop(dir).catch((e: unknown) => { failed = e; });
  const now = await readStop(dir); // what the kits in this folder will read
  const seen = await stopEntry(dir);
  if (!now.stopped || seen !== "there") {
    const why = failed ? ` (${doorMessage(failed)})` : "";
    throw new CliError("stop_failed", (seen === "unseen"
      ? `no stop was written: this user cannot look into ${dir}${why}. A kit that another user runs there may still be running. Run stop as the user who runs the kit. If you cannot, close`
      : `this folder's kit is NOT stopped: the stop could not be written${why}. Close`) +
      " the programs that use the kit, or take its signer away, until it can be.");
  }
  return {
    result: {
      ...stoppedResult(was, true, io),
      reason: now.reason,
      ...(now.since ? { since: now.since } : {}),
      file: join(dir, STOP_FILE),
      ...(newHere ? { note: "there was no .sato/ folder here before: check that this is the folder the kit runs in" } : {}),
    },
  };
}

async function cmdResume(p: Parsed, io: CliIo): Promise<Out> {
  if (p.positionals.length > 0) throw new CliError("usage", `unexpected argument "${p.positionals[0]}"; resume takes none`);
  const { STOP_FILE, endStop, readStop, stopEntry } = await import("../intent/stop-file.js");
  const dir = satoDirOf(io);
  let failed: unknown = null;
  const was = await endStop(dir).catch((e: unknown) => { failed = e; return null; });
  const why = failed ? ` (${doorMessage(failed)})` : "";
  const seen = await stopEntry(dir);
  // Removed, and only the last sync failed: the kits here read no stop, so "still stopped" would be wrong.
  if (was === null && seen === "absent") {
    return { result: { ...stoppedResult(true, false, io), note: `the removal could not be put on the disk${why}, so the stop may come back after a power cut. Look again after one` } };
  }
  if (was === null || (await readStop(dir)).stopped) {
    throw new CliError("stop_not_ended", seen === "unseen"
      ? `this command ended no stop: this user cannot look into ${dir}${why}, so whether one is set there is not known. A kit that cannot look there either is still stopped. Run resume as the user who runs the kit.`
      : `this folder's kit is still stopped: ${failed ? `the stop could not be removed${why}` : "it was stopped again at the same moment"}. See ${join(dir, STOP_FILE)}.`);
  }
  return { result: stoppedResult(was.stopped, false, io) };
}

const stoppedResult = (was_stopped: boolean, stopped: boolean, io: CliIo) => ({ stopped, was_stopped, folder: io.cwd });

async function readActionsStatus(fetchFn: typeof fetch | undefined): Promise<{ doc: unknown | null; reason?: string; url: string; source: string | null }> {
  const { readActionsStatusDoc } = await import("../surface/index.js");
  const f = fetchFn ?? globalThis.fetch;
  const r = await readActionsStatusDoc(f as never, {
    timeoutMs: DOCTOR_STATUS_TIMEOUT_MS,
    headers: { "user-agent": `@satohub/kit/${KIT_VERSION}` },
  });
  if (r.doc === null) return { doc: null, reason: r.reason, url: r.url, source: null };
  const doc = r.doc as { schema?: unknown; actions?: unknown };
  if (!doc || doc.schema !== "sato.action-status/v1" || !Array.isArray(doc.actions)) {
    return { doc: null, reason: `Sato Status did not return a sato.action-status/v1 document at ${r.url}`, url: r.url, source: null };
  }
  return { doc, url: r.url, source: r.source };
}

async function cmdDoctor(p: Parsed, io: CliIo): Promise<Out> {
  if (p.positionals.length > 0) throw new CliError("usage", `unexpected argument "${p.positionals[0]}"`);
  const [{ toolDefinitions, buildStatus }, { chosenModules }] = await Promise.all([
    import("../surface/index.js"),
    import("../config/index.js"),
  ]);
  const modules = chosenModules(p.flags.get("--modules"), io.env); // a wrong list is an error, not a finding
  const actions = modules
    ? await (await import("../actions/modules/load.js")).loadModuleActions(modules)
    : (await import("../actions/registry.js")).coreActions();
  const statusP = readActionsStatus(io.fetch);
  const { readTemplateDrift } = await import("./drift.js");
  const driftP = readTemplateDrift(io.cwd, (io.fetch ?? globalThis.fetch) as never, {
    timeoutMs: DOCTOR_DRIFT_TIMEOUT_MS,
    userAgent: `@satohub/kit/${KIT_VERSION}`,
  });

  let policy: Out;
  let network: string | null = null;
  let signer: Out = { configured: false };
  let status: ReturnType<typeof buildStatus> | null = null;
  // Core actions only: the rows Sato Status checks nightly for this kit.
  const defs = toolDefinitions({ actions, toolsets: "all", modules }).filter((d) => d.kind === "read" || d.kind === "prepare");
  const outside = await doctorOutside(io);
  try {
    // Without the outside file, which has a line of its own: a wrong one says nothing about the policy or the network.
    const loaded = await loadKit(p, withoutOutside(io));
    policy = { valid: true, path: loaded.policyPath, source: loaded.policyPath ? "file" : "default" };
    network = loaded.network;
    if (loaded.signer) signer = { configured: true, kind: loaded.signer.kind };
    const s = await statusP;
    status = buildStatus({ policy: loaded.policy, tools: defs, signerKind: loaded.signer?.kind ?? null, actionsStatus: s.doc });
  } catch (e) {
    policy = { valid: false, error: doorMessage(e) };
  }
  // Read here, not from the kit: it also counts when the policy above did not load. A research process does not look in .sato/.
  const stop = modules && !hasGrant(modules) ? {} : await doctorStop(satoDirOf(io));
  const s = await statusP;
  const drift = await driftP;
  const rows = status
    ? status.tools
    : defs.map((d) => ({ name: d.name, result: s.doc ? "not_evaluated" : "unknown" }));
  return {
    result: {
      kit_version: KIT_VERSION,
      node_version: process.versions.node,
      ...stop,
      policy,
      network,
      signer,
      ...(outside ? { outside } : {}),
      ...(modules ? { modules } : {}),
      status_url: s.url,
      status_source: s.doc ? "reachable" : "unreachable",
      status_answered_by: s.source,
      ...(s.reason ? { status_reason: s.reason } : {}),
      actions: rows.map((r) => {
        const d = defs.find((x) => x.name === r.name);
        return { id: d?.oda_id ?? null, ...r };
      }),
      drift,
    },
  };
}

type DoctorOutside = { valid: true; entries: number } | { valid: false; error: string };

/** The file SATO_OUTSIDE_ACTIONS names, or null when it is not set. */
async function doctorOutside(io: CliIo): Promise<DoctorOutside | null> {
  const file = io.env.SATO_OUTSIDE_ACTIONS;
  if (file === undefined) return null;
  const { outsideFrom } = await import("../config/index.js");
  return outsideFrom(file, io.cwd).then(
    (catalog) => ({ valid: true as const, entries: catalog.list().length }),
    (e: unknown) => ({ valid: false as const, error: doorMessage(e) }),
  );
}

function outsideLine(o: DoctorOutside | undefined): string[] {
  if (!o) return [];
  return [o.valid
    ? `outside actions: ${o.entries} described, none of them can run`
    : `outside actions: INVALID, so read, prepare, execute, payment --ask-again and mcp do not start — ${o.error}`];
}

/** `note` only when this user cannot look into the folder: a kit it runs counts as stopped, one that another user runs may not be. */
type DoctorStop = { stopped?: NonNullable<StoppedField["stopped"]> & { note?: string } };

async function doctorStop(dir: string): Promise<DoctorStop> {
  const { readStop, stopEntry } = await import("../intent/stop-file.js");
  const { stopped } = stoppedField(await readStop(dir));
  if (!stopped) return {};
  if (stopped.reason === "owner" || (await stopEntry(dir)) !== "unseen") return { stopped };
  return { stopped: { ...stopped, note: `this user cannot look into ${dir}, so whether a stop is set there is not known. A kit this user runs refuses to prepare and execute; one that another user runs may still be running` } };
}

function stopLine(s: DoctorStop["stopped"]): string[] {
  if (!s) return [];
  if (s.note) return [`STOP NOT KNOWN: ${s.note}.`];
  const why = s.reason === "owner" ? ` since ${s.since}` : ": the stop file cannot be read or is not what the kit writes, which counts as stopped";
  return [`STOPPED${why}. prepare and execute refuse; reads work. Only the owner should end it (sato-kit resume).`];
}

function human(command: Command, out: Out): string {
  if (command === "doctor") {
    const r = out.result as Out & { actions: Array<Out> };
    const pol = r.policy as Out;
    const sig = r.signer as Out;
    const modules = r.modules as readonly KitModule[] | undefined;
    const noSigner = modules && !hasGrant(modules) ? "not looked for (no enabled module prepares anything)" : "none configured (prepare works; execute refuses)";
    const lines = [
      `sato-kit ${r.kit_version} on node ${r.node_version}`,
      ...stopLine(r.stopped as DoctorStop["stopped"]),
      ...(modules ? [`modules: ${modules.join(", ")}`] : []),
      `policy: ${pol.valid ? (pol.path ?? "default (no policy.json)") : `INVALID — ${pol.error}`}`,
      `network: ${r.network ?? "unknown"}`,
      `signer: ${sig.configured ? sig.kind : noSigner}`,
      ...outsideLine(r.outside as DoctorOutside | undefined),
      `Sato Status: ${r.status_source}${r.status_reason ? ` — ${r.status_reason}` : ""}`,
    ];
    for (const a of r.actions) {
      const extra = a.result === "red" ? ` (failing step ${a.failing_step ?? "?"}, upstream ${a.upstream_version ?? "?"})` : "";
      lines.push(`  ${String(a.id ?? a.name).padEnd(18)} ${a.result}${a.last_green ? `, last passed its checks ${a.last_green}` : ""}${extra}`);
    }
    if (r.drift) lines.push(...driftLines(r.drift as DriftReport));
    return lines.join("\n") + "\n";
  }
  if (command === "stop") {
    const r = out.result as { was_stopped: boolean; since?: string; folder: string; note?: string };
    return [
      `${r.was_stopped ? "Already stopped" : "Stopped"}: the kit in ${r.folder}${r.since ? `, since ${r.since}` : ""}.`,
      "Every process that uses this folder with this version or a later one now refuses to prepare and execute. Older versions do not look.",
      "What was already handed to a signer or sent cannot be called back. Reads, status and receipts still work.",
      "The owner ends it here with: sato-kit resume",
      ...(r.note ? [`Note: ${r.note}.`] : []),
    ].join("\n") + "\n";
  }
  if (command === "resume") {
    const r = out.result as { was_stopped: boolean; folder: string; note?: string };
    return r.was_stopped
      ? `The stop has ended: the kit in ${r.folder} can prepare and execute again.\nAn intent prepared before the stop can run too, until it expires.\n${r.note ? `Note: ${r.note}.\n` : ""}`
      : `The kit in ${r.folder} was not stopped. Nothing changed.\n`;
  }
  return JSON.stringify(out.result ?? out.intent ?? out.receipt ?? out.payment ?? out.outcome, null, 2) + "\n";
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let p: Parsed | null = null;
  // Known before parsing, so a usage error still names its command.
  let command: Command | null = (argv.find((a) => (COMMANDS as readonly string[]).includes(a)) as Command | undefined) ?? null;
  const json = argv.includes("--json");
  try {
    p = parseArgs(argv);
    command = p.command;
    if (p.version && !command) {
      io.stdout(json ? JSON.stringify({ ok: true, command: "version", result: { kit_version: KIT_VERSION } }) + "\n" : `${KIT_VERSION}\n`);
      return EXIT_OK;
    }
    if (p.help || !command) {
      if (!command && !p.help) throw new CliError("usage", "no command given; run sato-kit --help");
      io.stdout(HELP);
      return EXIT_OK;
    }
    checkFlags(p, command);
    if (command === "mcp") {
      if (p.positionals.length > 0) throw new CliError("usage", `unexpected argument "${p.positionals[0]}"`);
      const toolsets = p.flags.get("--toolsets") ?? "default";
      if (toolsets !== "default" && toolsets !== "all") throw new CliError("usage", "--toolsets must be default or all");
      const mode = p.flags.get("--mode");
      if (mode !== undefined && mode !== "research" && mode !== "trade") throw new CliError("usage", "--mode must be research or trade");
      const [{ runStdio }, { chosenModules }] = await Promise.all([import("../mcp/index.js"), import("../config/index.js")]);
      const modules = chosenModules(p.flags.get("--modules"), io.env);
      noteAutomation(modules, io); // stderr: stdout is the protocol
      await runStdio({ cwd: io.cwd, env: io.env, policyPath: p.flags.get("--policy"), rpc: p.flags.get("--rpc"), toolsets, mode, modules });
      return EXIT_OK;
    }
    const out = command === "read" ? await cmdRead(p, io)
      : command === "prepare" ? await cmdPrepare(p, io)
      : command === "execute" ? await cmdExecute(p, io)
      : command === "payment" ? await cmdPayment(p, io)
      : command === "outcome" ? await cmdOutcome(p, io)
      : command === "stop" ? await cmdStop(p, io)
      : command === "resume" ? await cmdResume(p, io)
      : command === "outside" ? await cmdOutside(p, io)
      : await cmdDoctor(p, io);
    const shown = command === "outside" ? (await import("./outside.js")).outsideLines : (o: Out) => human(command!, o);
    io.stdout(json ? JSON.stringify({ ok: true, command, ...out }) + "\n" : shown(out));
    return EXIT_OK;
  } catch (e) {
    const err = toCliError(e);
    const body: CliErrorBody = { ...err.sent, code: err.code, message: err.message };
    if (err.refusals) body.refusals = err.refusals;
    if (err.module) body.module = err.module;
    if (json) {
      io.stdout(JSON.stringify({ ok: false, command: command ?? null, error: body }) + "\n");
    } else {
      io.stderr(`sato-kit: ${err.message}\n`);
      for (const r of err.refusals ?? []) io.stderr(`  refused: ${r.rule} (limit ${r.limit}, observed ${r.observed}) — ${r.message}\n`);
      if (err.sent) io.stderr(`  ${err.code}: send_state ${err.sent.send_state}, counted in the daily USD total, receipt ${err.sent.receipt?.status ?? "not written"}\n`);
      // As a payment that went well prints it: this can be the only copy of what the seller delivered.
      if (err.sent?.payment) io.stdout(`${JSON.stringify({ payment: err.sent.payment }, null, 2)}\n`);
    }
    return err.exit;
  }
}
