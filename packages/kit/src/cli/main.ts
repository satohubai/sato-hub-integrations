#!/usr/bin/env node
// bin: sato-kit (npx @satohub/kit). CLI builder owns this file.
import { doorMessage } from "../send-errors.js";
import { runCli } from "./run.js";

runCli(process.argv.slice(2), {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  env: process.env,
  cwd: process.cwd(),
  isTTY: Boolean(process.stdout.isTTY),
}).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`${doorMessage(e)}\n`); process.exitCode = 1; },
);
