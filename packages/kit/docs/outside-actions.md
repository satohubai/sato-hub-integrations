# Outside actions

An outside action is a read or an unsigned builder written by someone else, that this package does not contain.

**Outside code does not run yet.** The kit reads an author's description of an action, checks its form, and lists it. It never fetches, installs, imports or calls the code. Every outside entry is shown with `callable: false` and the reason, and calling one by name is refused in code, in the CLI, over MCP and in the adapters. No setting changes that.

There is no sandbox in this package, and nothing here should be read as one.

## The descriptor

A descriptor is one JSON object, `sato.outside-action/v1`. The JSON Schema is `OUTSIDE_ACTION_JSON_SCHEMA` and the type is `OutsideDescriptor`, both from `@satohub/kit/outside`.

```json
{
  "schema": "sato.outside-action/v1",
  "id": "acme.pool.read",
  "version": "0.2.0",
  "title": "Read a pool",
  "description": "Reads the reserves of one pool.",
  "author": { "id": "acme", "name": "Acme Labs" },
  "source": {
    "kind": "npm",
    "package": "@acme/pool",
    "version": "0.2.0",
    "integrity": "sha512-<base64 of 64 bytes>",
    "entry": "dist/read.js",
    "export": "readPool"
  },
  "dependencies": [
    { "package": "left-pool", "version": "1.2.3", "integrity": "sha512-<base64 of 64 bytes>" }
  ],
  "kind": "read",
  "effects": ["read"],
  "network": ["api.acme.example"],
  "module": "research",
  "input_schema": { "type": "object", "properties": { "pool": { "type": "string" } }, "required": ["pool"] },
  "output_schema": { "type": "object", "properties": { "reserve": { "type": "string" } } },
  "fixtures": [
    { "name": "one_pool", "input": { "pool": "a" }, "expected": { "reserve": "10" } }
  ]
}
```

| Field | What it may hold |
|---|---|
| `id` | Lowercase parts joined by dots; the first part is `author.id`. It may not be, or read like, a name this package uses. No word in it may be one of those under [Words that are refused](#words-that-are-refused). |
| `source` | An npm package at one exact version, or a git repository at one full commit id: `{ "kind": "git", "repository": "https://…", "commit": "…", "integrity": "…", "entry": "…", "export": "…" }`. For npm, `integrity` is the registry's `dist.integrity`. For git it is the sha512 of `git archive --format=tar <commit>`, written the same way. |
| `dependencies` | Every package the source loads, those its dependencies load included, each at one exact version with its integrity. |
| `kind` | `read` or `unsigned_builder`. |
| `effects` | From `read`, `quote`, `simulate`, `build_unsigned`. An `unsigned_builder` must state `build_unsigned`; a `read` may not. |
| `network` | Exact host names. No wildcard, address, port, path or IP number, and no name on the local machine or network. |
| `module` | `research`, `trading`, `payments` or `identity`: the module it would need. An `unsigned_builder` cannot be in `research`. |
| `fixtures` | Examples: a name, an input and the expected result. |

A field, kind, effect or schema version that is not in this list is refused, not ignored. So is a property name, in a schema or a fixture, that could not be shown exactly as it was written.

A descriptor only states what its action needs. It cannot turn on a module, raise a limit, name a signer, change the policy or mark itself reviewed.

### Words that are refused

Whether an entry was reviewed comes only from the list inside this package, so an author may not say it. These words are refused in `id`, `author.id`, `author.name`, `title` and `description`: reviewed, verified, audited, approved, certified, endorsed, official, officially, trusted, trustworthy, vetted.

- **In an id** the check looks at each part between dots, and at each piece of a part between underscores. What the word is about does not matter: `acme.approved_spenders.read` is refused because of `approved`. `acme.spenders.read` or `acme.approvals.read` is taken.
- **In a text** it looks at whole words, and an underscore ends a word. "Unofficial" and "approvals" are taken.
- **Accents and look-alikes count as the letter they read as**, digits too: "revíewed" and "rev1ewed" are refused. "ERC-20", "v1", "24h" and "x402" are not.

A title or description also may not claim that the action is safe, secure, best or guaranteed, and has no dates, counts or prices. A number right before a plural reads as a count, so "ERC-4626 balances" is refused and "balances of ERC-4626" is taken. The check finds words, not meaning: it does not find a claim in other words, in another language, or with its letters spaced apart.

**What is not checked.** The kit does not compare a descriptor with the code it names. The effects, hosts and dependencies are the author's statement. Nor does it check that an author owns the name, package or repository they give, or that a fixture's input and result fit the two schemas.

## Listing and describing

```bash
sato-kit outside descriptors.json
sato-kit outside descriptors.json acme.pool.read
```

The file holds one descriptor or a list. It must be a `.json` file on this machine; an address is refused. The command opens that file and no other project file, makes no request and loads no wallet, policy or signer.

In code:

```ts
import { outsideCatalog, readOutsideFile } from "@satohub/kit/outside";

const catalog = outsideCatalog(descriptors);        // an object or a list you already have
const fromFile = await readOutsideFile("descriptors.json");

catalog.list();                      // each with callable: false, why_not and reviewed
catalog.describe("acme.pool.read");  // the author's part is under stated_by_author
catalog.refused;                     // the descriptors left out, with every reason
```

To have a kit answer an outside name with a specific refusal and not "unknown action", give it the catalog: `createKit({ …, outside: catalog })`, or set `SATO_OUTSIDE_ACTIONS=descriptors.json` for the CLI and the MCP server. The refusal is an `OutsideActionError` with the code `outside_action_not_run`, the entry's id and a next step.

The catalog also holds what is stored already. An intent whose action id is exactly the id of an entry is refused at `execute`. A payment whose action id is one is not asked for again (`kit.payment` with `ask_again`): the refusal then says what the payment's own state allows, and you can still look the payment up.

**One refused descriptor stops the start.** With `SATO_OUTSIDE_ACTIONS` set, a file that cannot be read, or that holds one descriptor the kit refuses, stops `sato-kit read`, `prepare`, `execute` and `payment --ask-again`, and the MCP server does not start, so its `status` tool does not answer either. An empty `SATO_OUTSIDE_ACTIONS` does the same. The message gives the reasons. This lasts until the file is corrected or the variable is unset. `sato-kit payment` without `--ask-again`, `outcome`, `stop` and `resume` do not read the file and still work, `sato-kit doctor` reports the file on a line of its own, and `sato-kit outside <file.json>` lists the other entries.

The author's text is data. Before it is shown it is cut to a length, and control, invisible and direction-changing characters are taken out. It can still say anything in plain words, so a model should not follow what it reads there.

## The reviewed list

`REVIEWED_OUTSIDE` is a list inside this package. An entry counts as reviewed only when its id, version and digest are all on it. `outsideDigest` covers the whole descriptor, so another source, dependency, host or fixture is another entry. The list is empty. Being on it would not make an entry callable.

## Comparing a result with the fixtures

```ts
import { checkFixtures } from "@satohub/kit/outside";

checkFixtures(descriptor, { one_pool: { reserve: "10" } });
```

You bring the result; the kit compares two values. It runs no code of the author's, so a match says only that the values are equal, not where the result came from.

## What must be demonstrated before outside code runs

None of this exists today. Each point needs a test that tries to break it, on every platform the kit supports, before the refusal above is lifted for any entry.

1. **No wallet, no signer.** The code runs in a process that never held a key, a signer, an approval or the intent secret, and cannot reach the process that does. `.sato/`, wallet files and the system's key store cannot be read from it.
2. **No inherited credentials.** It starts with an empty environment and no open files of its parent, and cannot read the home folder, package manager tokens, git credentials or cloud metadata addresses.
3. **Only the declared hosts.** Every connection goes through something outside the process that allows the declared names and no other, also after a redirect, a DNS answer that points at a local address, or a direct IP connection.
4. **Only the pinned bytes.** The source and every dependency are checked against their integrity before anything loads them. No install script runs. Nothing is fetched while it runs.
5. **Limits outside its control.** Time, memory, output size and number of processes are bounded from the outside, and a stop ends it.
6. **Its output is only a proposal.** A result is checked against `output_schema`. An unsigned payload is decoded by the kit itself, and the policy, the simulation and the owner's approval judge what was decoded, never the author's summary of it.
7. **No way to widen itself.** Its descriptor, its output and its files cannot change the module list, the policy, the limits, the reviewed list or another action.
8. **A review with a record.** Who reviewed which digest, what they checked and when, and how an entry is taken off the list.

A worker thread or Node's `vm` module does not meet these points: both share the process, and Node's documentation says `vm` is not a security mechanism.

## Your own actions

An action you pass to `createKit({ actions })` is your code, and it runs in your process as before. A kit refuses to start when one of them is an outside descriptor or reads like an entry in its catalog. If you import someone else's code yourself and register it as your action, the kit cannot tell, and nothing on this page applies to it.
