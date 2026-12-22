// BRIDGE. One run of the installed `sato-agent` command line. An argument
// array, never a shell. Nothing here opens the kit's folder, wallet or ledger:
// the kit is the only reader of its own files.
import { spawn } from "node:child_process";

export type CliRun = {
  /** false: the process never started, so nothing happened. */
  started: boolean;
  exitCode: number | null;
  stdout: string;
  /** true: the bridge stopped the process (time limit, or too much output). */
  stopped: "timeout" | "output_limit" | null;
  /** Node's error code when the process never started ("ENOENT"), else null. */
  startError: string | null;
};

export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const KILL_AFTER_MS = 2_000;
const CLOSE_AFTER_EXIT_MS = 1_000;

export function runCli(command: readonly string[], args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<CliRun> {
  const [file, ...first] = command;
  const never = (startError: string): CliRun => ({ started: false, exitCode: null, stdout: "", stopped: null, startError });
  return new Promise((resolve) => {
    let child;
    try {
      // stderr is not collected: the bridge never repeats it, and everything it
      // needs is in the JSON document on stdout.
      child = spawn(file!, [...first, ...args], { shell: false, stdio: ["ignore", "pipe", "ignore"], env, windowsHide: true });
    } catch (e) {
      resolve(never((e as NodeJS.ErrnoException).code ?? "EINVAL"));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let started = false;
    let done = false;
    let stopped: CliRun["stopped"] = null;
    const timers: NodeJS.Timeout[] = [];
    const finish = (run: CliRun) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      child.stdout?.destroy();
      resolve(run);
    };
    const ended = (exitCode: number | null) => finish({ started: true, exitCode, stdout: Buffer.concat(chunks).toString("utf8"), stopped, startError: null });
    const stop = (why: "timeout" | "output_limit") => {
      if (stopped) return;
      stopped = why;
      child.kill("SIGTERM");
      timers.push(setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS));
    };
    child.on("spawn", () => { started = true; });
    child.on("error", (e: NodeJS.ErrnoException) => {
      // An error after the start (a failed kill) is not "it never ran": the exit tells.
      if (!started) finish(never(e.code ?? "EINVAL"));
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) return stop("output_limit");
      chunks.push(chunk);
    });
    // "close" comes once the output is read to its end. A process the kit left
    // behind could hold the pipe open, so "exit" closes it after a short wait.
    child.on("close", ended);
    child.on("exit", (code) => { timers.push(setTimeout(() => ended(code), CLOSE_AFTER_EXIT_MS)); });
    timers.push(setTimeout(() => stop("timeout"), timeoutMs));
  });
}
