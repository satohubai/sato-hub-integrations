// A valid outside descriptor for the tests, made new each time. Its package and hosts do not exist.
import { OUTSIDE_SCHEMA_ID } from "../src/outside/index.js";
import type { OutsideDescriptor } from "../src/outside/index.js";

export const INTEGRITY = `sha512-${"A".repeat(86)}==`;

export function outside(over: Record<string, unknown> = {}): OutsideDescriptor {
  return {
    schema: OUTSIDE_SCHEMA_ID,
    id: "acme.pool.read",
    version: "0.2.0",
    title: "Read a pool",
    description: "Reads the reserves of one pool.",
    author: { id: "acme", name: "Acme Labs" },
    source: { kind: "npm", package: "@acme/pool", version: "0.2.0", integrity: INTEGRITY, entry: "dist/read.js", export: "readPool" },
    dependencies: [{ package: "left-pool", version: "1.2.3", integrity: INTEGRITY }],
    kind: "read",
    effects: ["read"],
    network: ["api.acme.example"],
    module: "research",
    input_schema: { type: "object", properties: { pool: { type: "string" } }, required: ["pool"] },
    output_schema: { type: "object", properties: { reserve: { type: "string" } } },
    fixtures: [{ name: "one_pool", input: { pool: "a" }, expected: { reserve: "10", hops: [1, 2] } }],
    ...over,
  } as OutsideDescriptor;
}

export const builder = (over: Record<string, unknown> = {}) =>
  outside({ id: "acme.pool.join", title: "Join a pool", kind: "unsigned_builder", effects: ["quote", "build_unsigned"], module: "trading", ...over });

export const gitSource = { kind: "git", repository: "https://git.acme.example/acme/pool", commit: "a".repeat(40), integrity: INTEGRITY, entry: "src/read.js", export: "readPool" };
