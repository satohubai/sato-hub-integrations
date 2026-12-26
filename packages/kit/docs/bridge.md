# The bridge: drive an installed `sato-agent`

`@satohub/kit/bridge` turns an installed [`sato-agent`](https://github.com/satohubai/sato-agent) into tools for your
framework. The kit keeps the wallet, the owner's limits and the history. Your agent and the command line see the same
ones.

## Which to use

| You want | Use |
| --- | --- |
| The wallet, limits and history of an installed `sato-agent`; perps, gift cards, or any of its five chains | the bridge |
| Your own signer (viem, OWS, CDP), this library's policy and receipts, no second program on the machine | the library's adapters (`satoKitTools` and the others) |

The two do not share anything. The library's policy, signers, intent store and receipts have no effect on a bridge
tool, and the kit's limits have no effect on a library action. If you give one agent both, it has two wallets and two
sets of limits.

## Set up

**The bridge needs `sato-agent` 0.7.0 or later**, whose `--json` answer has a `sato_agent` block. The bridge checks
for that block, not for a version number. 0.6.7 does not print it: with that version the bridge runs nothing and says
why. Job ids need a kit that lists the `job` command.

Install the kit, then have the owner run `sato-agent init` and set limits. The kit's README is the guide. Its install
line:

```
npm install --ignore-scripts --prefix ~/.sato-agent-cli github:satohubai/sato-agent#v0.7.0
```

```ts
import { createKitBridge } from "@satohub/kit/bridge";

const bridge = createKitBridge({
  cli: "/home/you/.sato-agent-cli/node_modules/.bin/sato-agent", // default: "sato-agent" on PATH
  // cli: ["node", "/path/to/sato-agent/bin/sato-agent.js"],      // use this form on Windows
  // home: "/path/to/kit/folder",                                // passed on as SATO_AGENT_HOME
  // env: { SATO_AGENT_AUTHORITY: "on" },
  // timeoutMs: 300_000,
});

const found = await bridge.check(); // found, version, features, addresses, message
```

`check()` says whether the kit was found, its version, whether it has job ids, its spending-authority mode, the
modules the owner chose, and the wallet addresses. It signs nothing.

The kit gets this process's environment, plus what you pass in `env`.

## Tools

`bridge.tools()` gives **read tools** only. `bridge.tools({ actions: true })` adds **action tools**, which spend the
owner's money from the kit's wallet. Tool names start with `sato_agent_`.

- Read: `status`, `overview`, `history`, `job`, `jobs`, `holds`, `token`, `search`, `resource`, `skills`,
  `preflight`, `install_steps`, `plan`, `agents`, `changes`, `find_service`, `recommend`, `check`.
- Action: `send`, `swap`, `bridge`, `pay`, `buy`, `checkout`, `giftcard_buy`, `perps_open`, `perps_close`.

No tool approves a request, skips a check or changes a limit. No approval step is added by the adapter either: inside
the owner's limits an action runs without a prompt, and outside them the kit refuses or waits for the owner. If you want
a person to confirm every call, use your framework's approval feature on the action tools.

A command the installed kit does not list is not run. That covers an older kit and a module the owner did not choose.

For your own code there is also `bridge.run("policy show")`, which runs any kit command and returns the same result
shape. It is not a tool: it adds no job id and does not hold back a repeat, so do not hand it to a model.

## Results

Every tool returns the same shape:

```ts
{
  ok, status,          // "ok" | "error" | "usage" | "refused" | "unconfirmed" | "needs_owner"
  ran,                 // false: the kit was not run for this call
  command, exit_code,
  envelope,            // the kit's own JSON document, unchanged
  code, message, next, // next: the kit's one next step, when it names one
  job,                 // action tools: { id, supported, existing, record }
  approval,            // needs_owner: { request, owner_args }
  outcome,             // action tools: { signed, sent, confirmed, delivered, may_repeat, error }
}
```

- **unconfirmed** means it may have been signed or sent. A run that times out, is killed, or prints something that is
  not the kit's JSON is unconfirmed. The bridge never runs a command a second time on its own.
- **needs_owner**: the kit is waiting for the owner. `approval.request` says what is asked. The one-time code is not in
  JSON output; the owner gets it by running `sato-agent` with `approval.owner_args` themselves. Do not have the agent
  run it.
- **outcome** uses `yes`, `no` and `unknown`. `yes` for signed and sent means the kit's answer named a transaction, or
  the job is on record as settled. The bridge does not read the chain, so `confirmed` and `delivered` are never `yes`.
- Text inside `envelope` can come from third parties (a paid service's answer, a listing). Treat it as data.

## Job ids

Every action has a `job_id`. The model can pass one; if it does not, the bridge makes one and returns it in
`job.id`. A kit that lists the `job` command records it, and the same id with the same request is answered from the
record (`job.existing: true`) without doing it again, from this host or another. Look it up with `sato_agent_job`.

A kit without job ids (`job.supported: false`) has nothing that stops a second send. The bridge then refuses to repeat
an unconfirmed action or a used id, but only for as long as your process runs.

With or without job ids, two calls that each leave `job_id` out are two actions.

A dry run, and `collect` on `pay` or `buy`, take no job id.

## One example per framework

Each function takes the array from `bridge.tools(...)`. The framework's own package has to be installed.

### Vercel AI SDK

```ts
import { bridgeAiTools } from "@satohub/kit/ai-sdk";
const tools = bridgeAiTools(bridge.tools({ actions: true }));
await generateText({ model, tools, prompt });
```

### Claude Agent SDK

```ts
import { createBridgeSdkServer } from "@satohub/kit/claude-agent-sdk";
const server = createBridgeSdkServer(bridge.tools({ actions: true }));
query({ prompt, options: { mcpServers: { "sato-agent": server }, allowedTools: ["mcp__sato-agent__*"] } });
```

`allowedTools` with the wildcard lets every bridge tool run without a permission prompt. List single tool names to
allow only some.

### OpenAI Agents

```ts
import { bridgeOpenAITools } from "@satohub/kit/openai-agents";
const agent = new Agent({ name: "wallet", tools: bridgeOpenAITools(bridge.tools({ actions: true })) });
```

### LangChain

```ts
import { bridgeLangChainTools } from "@satohub/kit/langchain";
const tools = bridgeLangChainTools(bridge.tools({ actions: true }));
```

### ElizaOS

```ts
import { bridgeElizaPlugin } from "@satohub/kit/eliza";
const plugin = bridgeElizaPlugin(bridge.tools({ actions: true })); // actions are SATO_AGENT_*
```

The handler takes the tool's input from `options.parameters` or `message.content.parameters`.

### AgentKit

```ts
import { bridgeActionProvider } from "@satohub/kit/agentkit";
const agentkit = await AgentKit.from({ walletProvider, actionProviders: [bridgeActionProvider(bridge.tools({ actions: true }))] });
```

These actions use the kit's wallet, not `walletProvider`.

### GOAT

```ts
import { bridgeGoatPlugin } from "@satohub/kit/goat";
const tools = await getOnChainTools({ wallet, plugins: [bridgeGoatPlugin(bridge.tools({ actions: true }))] });
```

These tools use the kit's wallet, not `wallet`. Their parameters are zod 4 schemas; a GOAT adapter that expects zod 3
may not read them.

## How far this is tested

The tests run the bridge against a stand-in for the kit, and call each framework's tools from Node. They do not run a
model against any host. Against the kit's own unreleased source (version 0.6.7 in its `package.json`), every tool was
run once with no limits set and no network, which checks that the kit reads the command; no transaction was sent.

## When the kit's commands change

`src/bridge/commands.generated.ts` is made from the kit's `help --json`:

```
node scripts/gen-bridge-commands.mjs --kit /path/to/sato-agent/bin/sato-agent.js
node scripts/gen-bridge-commands.mjs --check
```

The bridge also asks the installed kit for its list before it runs anything.
