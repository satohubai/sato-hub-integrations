// A stand-in for `sato-agent`: it records the arguments it was given and answers
// from envelopes.json. No wallet, no network. FAKE_KIT_MODE picks the answer to
// a command; `help` and `doctor` always answer.
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const env = process.env;
if (env.FAKE_KIT_LOG) appendFileSync(env.FAKE_KIT_LOG, `${JSON.stringify({ args, home: env.SATO_AGENT_HOME ?? null })}\n`);

const read = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const envelopes = read("./envelopes.json");
const answer = (doc) => {
  process.stdout.write(`${JSON.stringify(doc)}\n`);
  process.exitCode = doc.sato_agent?.exit_code ?? 0;
};

const mode = env.FAKE_KIT_MODE ?? "ok_read";
if (args[0] === "help") {
  const help = read("./help.json");
  if (env.FAKE_KIT_NO_JOBS) help.commands = help.commands.filter((c) => !["job", "jobs", "holds"].includes(c.command));
  if (env.FAKE_KIT_MODULES) {
    help.commands = help.commands.filter((c) => !c.command.startsWith("perps"));
    help.modules = { chosen: ["payments"], unreadable: false };
  }
  answer(help);
} else if (args[0] === "doctor") {
  answer(envelopes.doctor);
} else if (mode === "timeout") {
  setInterval(() => {}, 1_000);
} else if (mode === "garbage") {
  process.stdout.write("Segmentation fault\n");
} else if (mode === "silent") {
  process.exitCode = Number(env.FAKE_KIT_EXIT ?? 0);
} else if (mode === "ok_but_unknown") {
  answer({ sato_agent: { ...envelopes.ok_read.sato_agent, result: "unknown" } });
} else {
  // As the kit does: the answer names the job it was given.
  const given = args.find((a) => a.startsWith("--job-id="))?.slice("--job-id=".length);
  const doc = envelopes[mode];
  answer(given && doc.job_id ? { ...doc, job_id: given } : doc);
}
