// SKELETON (M1). loadKitFromEnv — the ONE way the CLI and the local MCP server
// build a kit from a working directory. Both doors call this; neither reads
// policy.json, .sato/ or the environment on its own.
//
// What it reads:
//   policy       <cwd>/policy.json, or opts.policyPath. Parsed with
//                parsePolicyFile. No file → the default policy (fork network).
//                A file that does not parse, or holds a key twice, is an error,
//                never silently the default.
//   network      opts.network ?? policy.network. The effective network can only
//                be as permissive as the policy file: asking for testnet or
//                mainnet when the policy says less is refused. Mainnet is
//                reached only by a policy.json that says "mainnet".
//   .sato/       <cwd>/.sato — intents/ (fileIntentStore), intent.key
//                (loadOrCreateIntentSecret, mode 0600), receipts.jsonl
//                (fileReceiptLog), stop.json while the owner's stop is on (fileStop).
//                Gitignore it: it holds a secret and unsigned payloads.
//   RPC          per chain: opts.rpc (a URL for every chain, or a map chain → URL),
//                else env SATO_RPC_URL_<CHAIN> (upper-case, "-" → "_", e.g.
//                SATO_RPC_URL_BASE_SEPOLIA), else — in fork mode only —
//                http://127.0.0.1:8545 (anvil). Testnet/mainnet with no URL for a
//                chain fails when that chain is first used, naming the variable.
//   signer       NONE by default: prepare works, execute refuses ("no signer
//                configured"). SATO_SIGNER=viem-local-fork (fork network only) adds
//                viemLocalSigner({ fork: true }) against the anvil RPC, keyed by
//                SATO_FORK_PRIVATE_KEY when set (an anvil dev key) or a throwaway
//                in-memory key otherwise. Any other SATO_SIGNER value is an error.
//                Real signers (OWS, CDP, …) are wired in code, not by env.
//
// mode "research" (see KIT_MODES) reads policy.json and the RPC settings and
// nothing else in this list: no signer setting, no key, no .sato/. Its kit has
// no prepare action registered and keeps nothing on the disk. Only the MCP
// server uses it; the CLI's own commands load "trade", the default.
//
// Modules (KIT_MODULES, opts.modules or env SATO_MODULES) narrow what is loaded
// and what the kit will run. Research alone is mode "research"; a set with
// anything to prepare is mode "trade" held to that set. The code that signs,
// stores an intent or prepares an action is behind import() for that reason:
// keep it out of the static imports below (test/module-loading.test.ts). The
// venue clients that quotes and prepares share are loaded with the quotes.
//
// SATO_OUTSIDE_ACTIONS names a JSON file of outside descriptors. The kit then
// refuses each of them by name; nothing in the file makes anything callable.
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createPublicClient, http, type PublicClient } from "viem";
import { POLICY_NETWORKS, POLICY_SCHEMA_ID, parsePolicyFile } from "../spec/index.js";
import type { OdaChain, PolicyNetwork, SatoPolicy } from "../spec/index.js";
import type { AnyAction, Clock, FixtureSource, Kit, KitFetch, RpcProvider, Signer } from "../types.js";
import { loadModuleActions, loadResearchModeActions } from "../actions/modules/load.js";
import { hasGrant, moduleGate, parseKitModules } from "../modules.js";
import type { KitModule } from "../modules.js";
import { createReadOnlyKit } from "../read-only-kit.js";
import { withReadable } from "../send-errors.js";
import { KIT_MODES, actionsInMode } from "../surface/index.js";
import type { KitMode } from "../surface/index.js";
import { repeatedKey } from "./repeated-key.js";

export const DEFAULT_FORK_RPC_URL = "http://127.0.0.1:8545";
export const SATO_DIR = ".sato";
export const POLICY_FILE = "policy.json";

export type LoadKitOptions = {
  cwd: string;
  policyPath?: string;
  /** One URL for every chain, or chain → URL. Wins over env. */
  rpc?: string | Partial<Record<OdaChain, string>>;
  network?: PolicyNetwork;
  /** Default "trade". "research" loads no signer, key or .sato/, and registers no prepare action. */
  mode?: KitMode;
  /** The modules to load (KIT_MODULES), as a list or comma-separated names. Default env SATO_MODULES; with neither, `mode` decides alone. */
  modules?: string | readonly KitModule[];
  /** Defaults to process.env. Injected in tests. */
  env?: Record<string, string | undefined>;
  fetch?: KitFetch;
  clock?: Clock;
  fixtures?: FixtureSource;
  /** Defaults to coreActions(), or to the actions of the chosen modules. */
  actions?: readonly AnyAction[];
  /** Test seam: builds the PublicClient for a URL. Default viem http transport. */
  makeClient?: (url: string, chain: OdaChain) => PublicClient;
};

export type LoadedKit = {
  kit: Kit;
  policy: SatoPolicy;
  network: PolicyNetwork;
  mode: KitMode;
  /** Absolute path of the policy file, or null when the default policy is in force. */
  policyPath: string | null;
  /** Where .sato/ is, or would be: mode "research" neither reads nor creates it. */
  satoDir: string;
  signer: Signer | null;
  /** The chosen modules, research included. Absent when none were chosen. */
  modules?: readonly KitModule[];
  /** The actions this kit may use. */
  actions: readonly AnyAction[];
  /** chain → URL resolved so far (fork default included). */
  rpcUrl(chain: OdaChain): string;
};

export class KitConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KitConfigError";
  }
}

const RANK: Record<PolicyNetwork, number> = { fork: 0, testnet: 1, mainnet: 2 };

export function rpcEnvName(chain: OdaChain): string {
  return `SATO_RPC_URL_${chain.toUpperCase().replace(/-/g, "_")}`;
}

/** The mode of an MCP server that was started without one: "trade" when a signer is configured (SATO_SIGNER), else "research". */
export function modeFromEnv(env: Record<string, string | undefined> = process.env): KitMode {
  return env.SATO_SIGNER ? "trade" : "research";
}

/**
 * The modules this process was started with, or undefined when none were chosen.
 * SATO_MODULES is the owner's bound: an option (or --modules) may name fewer
 * modules than it, never one it does not hold. A list that is set but empty, or
 * that names anything else, is an error.
 */
export function chosenModules(option: string | readonly KitModule[] | undefined, env: Record<string, string | undefined> = process.env): readonly KitModule[] | undefined {
  const parse = (v: unknown, from: string) => {
    try {
      return parseKitModules(v);
    } catch (e) {
      throw new KitConfigError(`${from}: ${(e as Error).message}`);
    }
  };
  const bound = env.SATO_MODULES === undefined ? undefined : parse(env.SATO_MODULES, "SATO_MODULES");
  if (option === undefined) return bound;
  const asked = parse(option, "modules");
  const beyond = bound ? asked.filter((m) => !bound.includes(m)) : [];
  if (beyond.length) throw new KitConfigError(`SATO_MODULES allows ${bound!.join(", ")} here, so ${beyond.join(", ")} cannot be added with --modules or the modules option`);
  return asked;
}

/** A name an error may repeat, the rule src/spec/policy.ts has for the same reason: a longer or stranger one can be a URL with a secret in it. */
const PLAIN_RE = /^[\w.:-]{1,24}$/;

async function readPolicy(path: string, explicit: boolean): Promise<{ policy: SatoPolicy; path: string | null }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !explicit) {
      const d = parsePolicyFile({ schema: POLICY_SCHEMA_ID });
      if (!d.ok) throw new KitConfigError(d.error);
      return { policy: d.policy, path: null };
    }
    throw withReadable(new KitConfigError(`cannot read policy file ${path}: ${(e as Error).message}`), path);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw withReadable(new KitConfigError(`${path} is not valid JSON: ${(e as Error).message}`), path);
  }
  const twice = repeatedKey(text);
  if (twice !== null) throw withReadable(new KitConfigError(`${path}: ${PLAIN_RE.test(twice) ? JSON.stringify(twice) : "a key (its name is long or has other characters, so it is not repeated)"} is written twice in the same object, and only the last one would count. Keep one.`), path);
  const parsed = parsePolicyFile(json);
  if (!parsed.ok) throw withReadable(new KitConfigError(`${path}: ${parsed.error}`), path);
  return { policy: parsed.policy, path };
}

export async function loadKitFromEnv(opts: LoadKitOptions): Promise<LoadedKit> {
  const env = opts.env ?? process.env;
  if (opts.mode !== undefined && !KIT_MODES.includes(opts.mode)) throw new KitConfigError(`mode must be ${KIT_MODES.join(" or ")}`);
  const modules = chosenModules(opts.modules, env);
  if (modules && opts.mode === "research" && hasGrant(modules)) {
    throw new KitConfigError(`mode "research" and the modules ${modules.slice(1).join(", ")} contradict each other: leave out the mode, or choose the research module alone`);
  }
  const mode: KitMode = modules && !hasGrant(modules) ? "research" : opts.mode ?? "trade";
  const cwd = resolve(opts.cwd);
  const explicit = opts.policyPath !== undefined;
  const policyFile = explicit ? (isAbsolute(opts.policyPath!) ? opts.policyPath! : join(cwd, opts.policyPath!)) : join(cwd, POLICY_FILE);
  const { policy: filePolicy, path: policyPath } = await readPolicy(policyFile, explicit);

  const network = opts.network ?? filePolicy.network;
  if (!(POLICY_NETWORKS as readonly string[]).includes(network)) {
    throw new KitConfigError(`network must be one of ${POLICY_NETWORKS.join(", ")}`);
  }
  if (RANK[network] > RANK[filePolicy.network]) {
    throw withReadable(
      new KitConfigError(
        `network "${network}" asked for, but the policy allows "${filePolicy.network}". Set "network": "${network}" in ${policyPath ?? POLICY_FILE} to opt in.`,
      ),
      policyPath,
    );
  }
  const policy: SatoPolicy = { ...filePolicy, network };

  const makeClient = opts.makeClient ?? ((url: string) => createPublicClient({ transport: http(url) }) as PublicClient);
  const clients = new Map<string, PublicClient>();
  function rpcUrl(chain: OdaChain): string {
    const o = opts.rpc;
    const fromOpts = typeof o === "string" ? o : o?.[chain];
    const url = fromOpts ?? env[rpcEnvName(chain)] ?? (network === "fork" ? DEFAULT_FORK_RPC_URL : undefined);
    if (!url) throw new KitConfigError(`no RPC URL for ${chain} on ${network}: set ${rpcEnvName(chain)} or pass --rpc`);
    return url;
  }
  const rpc: RpcProvider = (chain) => {
    const url = rpcUrl(chain);
    let c = clients.get(`${chain} ${url}`);
    if (!c) {
      c = makeClient(url, chain);
      clients.set(`${chain} ${url}`, c);
    }
    return c;
  };

  const satoDir = join(cwd, SATO_DIR);
  // `registered` is what the kit is given, `actions` what it may use: a kit with modules is told of the
  // rest of a developer's list, so that it can name the module a refused action needs.
  const registered = modules ? opts.actions ?? await loadModuleActions(modules)
    : actionsInMode(opts.actions ?? await (mode === "research" ? loadResearchModeActions() : allActions()), mode);
  const actions = modules ? registered.filter(moduleGate(modules, registered).allows) : registered;
  const outside = env.SATO_OUTSIDE_ACTIONS === undefined ? undefined : await outsideFrom(env.SATO_OUTSIDE_ACTIONS, cwd);
  const parts = { policy, rpc, actions: registered, fetch: opts.fetch, clock: opts.clock, fixtures: opts.fixtures, ...(modules ? { modules } : {}), ...(outside ? { outside } : {}) };
  const rest = { policy, network, mode, policyPath, satoDir, actions, rpcUrl, ...(modules ? { modules } : {}) };
  // Before any signer setting is read.
  if (mode === "research") return { kit: createReadOnlyKit(parts), signer: null, ...rest };
  const { loadGrantKit } = await import("./grant.js");
  return { ...(await loadGrantKit(parts, { env, network, satoDir })), ...rest };
}

/** The owner's file of outside descriptors. One that is refused stops the start, as a damaged policy file does. The doctor calls it by itself. */
export async function outsideFrom(path: string, cwd: string) {
  const { readOutsideFile, refusedLines } = await import("../outside/file.js");
  try {
    const catalog = await readOutsideFile(path, cwd);
    const refused = refusedLines(catalog);
    if (refused) throw new Error(refused);
    return catalog;
  } catch (e) {
    throw withReadable(new KitConfigError(`SATO_OUTSIDE_ACTIONS: ${(e as Error).message}. Correct the file or unset the variable`), path);
  }
}

/** Every built-in action, whatever its module: only a kit with no modules chosen loads them all. */
async function allActions(): Promise<readonly AnyAction[]> {
  return (await import("../actions/registry.js")).coreActions();
}
