// One process of the outcome tests: waits for the file "go", then calls execute on
// one stored intent `times` times. argv[2] is JSON.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STORE_KINDS, spendKit, stubSigner } from "./spend-fixtures.js";

const o = JSON.parse(process.argv[2]!) as { dir: string; intent_id: string; times: number; name: string };
const parent = process.ppid;
const kit = spendKit(STORE_KINDS["file store"]!(o.dir), stubSigner([]));
writeFileSync(join(o.dir, `ready-${o.name}`), "");
while (!existsSync(join(o.dir, "go"))) {
  if (process.ppid !== parent || !existsSync(o.dir)) process.exit(1); // the test ended without saying "go"
  await new Promise((ok) => setTimeout(ok, 5));
}
let sent = 0;
for (let i = 0; i < o.times; i++) {
  await kit.execute({ intent_id: o.intent_id }).then(() => { sent++; }, () => {});
}
process.stdout.write(JSON.stringify({ sent }));
