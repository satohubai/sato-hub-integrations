# @satohub/kit

**0.1.1 preview.**

Sato Kit wraps the tools agents already use (viem, signers, x402) with a prepare -> execute
contract: an action prepares an unsigned intent, a policy pre-flight explains any refusal,
the transaction is simulated, and `execute({ intent_id })` hands it to your signer and appends
a hash-chained `sato.receipt/v1` line.

What it is not: not a wallet, not a custodian, not an agent framework, and not a guarantee.
It never holds funds and ships no keys.

- **Fork by default.** A policy's `network` defaults to `fork`; mainnet needs an explicit opt-in.
  `testnet` refuses mainnet chains at prepare. `fork` accepts EVM mainnet chain names, because a
  local fork uses them, so an intent prepared under `fork` can carry a real mainnet chain id: do not
  submit one through another wallet. `execute` refuses a mainnet payload under either, unless the
  signer declares `testOnly` (see "Honest limits").
- **Pre-flight vs enforcement.** The kit's policy check runs before an intent is returned and says
  which rule refused and why. It does not enforce anything once a key is in play. Enforcement lives
  in the signer (e.g. a CDP policy compiled from the same file).
- **`scan.payto_changed`.** The `scan` block of `policy.json` records `payto_changed`
  (`caution` | `refuse` | `off`), but it is enforced only by hosts that implement it. The offline
  guard in `satohub-core` (`scanRecipient`) does not enforce it today: a changed x402 payTo needs the
  payee's earlier value, which the offline check is not given.
- **Swaps are venue-neutral.** Any venue is accepted. Sato Swap is the labelled default and its fee is
  disclosed on every response, with a no-Sato-fee quote alongside; `venue: "direct"` skips Sato entirely.

Contracts (`sato.action/v1`, `sato.policy/v1`, `sato.receipt/v1`) live in `src/spec` (see `VENDORED.md`).

## Install

```sh
npm install @satohub/kit viem
npx -y @satohub/kit@0.1 --help
```

Node 20 or later. `viem` 2.40.0 or later is a peer; every framework SDK below is an optional peer, installed only
if you use its subpath.

## Honest limits

- **Pre-flight, not enforcement.** `evaluatePreflight` runs before an intent is returned and names
  each refused rule with its limit and the observed value. Once a key is in play the kit enforces
  nothing: enforcement is the signer's (a CDP, Privy or Turnkey policy compiled from the same
  `policy.json`, or a Safe's owners). A local key enforces nothing: the mainnet refusal of
  `viemLocalSigner` is a check in the same process that holds the key. So is OWS's policy engine,
  which runs inside the process that signs.
- **The chain is read from the payload.** `prepare` and `execute` refuse a payload whose chain is not
  the one the action reports, or that names two chains, because the token, contract, recipient and
  amount limits are looked up by the reported chain. An `evaluate` of your own cannot drop this. Three
  limits:
  - When the action reports a chain the kit does not know, the payload is not compared with it. When it
    reports one the kit knows, every chain name and id in the payload must be that chain: a name or id
    the kit does not know is refused.
  - Chain id 31337 names no chain, so a local fork can keep the name of the chain it forked.
  - A typed-data signature that names no chain id is not tied to any chain, so the chain rule cannot
    see which chain it will be used on. This includes data that carries the chain only in `domain.salt`.
- **When an `evaluate` of your own says no, list a refusal under a rule that applies to the payload.** The kit
  goes by that list, not by `ok` alone.
  - An answer without `ok: true` and with an empty `refusals` list is a refusal, listed under
    `unknown_verdict` whatever the policy's `unknown_verdict` setting is. So is an entry in the list that
    is not an object with a `rule`.
  - **For x402 payments and typed data, `ok: false` with only `simulation_required` or `simulation_failed`
    in the list is allowed.** They have no transaction to simulate, so the kit sets those two rules aside.
    Its own check answers this way for an x402 payment it has nothing else against, and the kit cannot tell
    your `ok: false` from that. This matters if your `evaluate` wraps the kit's own check and changes only
    `ok`: add a refusal under another rule.
  - An answer whose `refusals` is not an array, such as a promise, makes the call throw. That call signs
    nothing. If it was asking again for a payment made earlier, that payment may already be out: the error
    says where it stands.
  - The kit keeps a refusal's `rule`, `limit`, `observed` and `message`, takes URLs and keys out of the last
    three, and drops every other field, because the model reads them. It does the same with the result of a
    `simulate` or `simulateSolana` of your own: it keeps `ok`, `method`, `block`, `gas_estimate`, `error` and
    `as_of`, with the texts cleaned, and only `ok: true` counts as a success.
- **The policy is the live object you gave `createKit`, not a copy.** Every check reads it anew, so a change
  made to it counts from the next check on. Your `evaluate` gets that same object and must not change it:
  the change would stay, and every later check would go by it. The `policy_digest` on receipts stays that of
  the policy as it was at `createKit`.
- **A policy you build yourself needs every field.** `null` is how a cap says "none". The kit's own check
  refuses a cap, list or lifetime it reads that is missing or malformed, and names the field.
  - `max_per_trade` must be a plain object that lists all its caps, and each `allow_*` list a plain array of
    texts. A `Map`, a class, inherited or hidden caps and an array with extra properties are refused. To
    build on defaults, copy them: `{ ...defaults, "base:USDC": "5" }`.
  - `parsePolicyFile` fills in the defaults and refuses some limits that the kit's own check lets through. See
    "`parsePolicyFile` refuses a limit that could not apply" below. It does not refuse everything that the check
    refuses: a list with extra properties loses them.
- **A `max_per_trade` cap covers one asset, however it is spelled.** The policy, the caller and the action may each
  write the asset their own way. Every cap that names it counts, the smallest applies, and a malformed one refuses.
  These are one asset, in capital or small letters:
  - An EVM chain's own coin: its symbol (`ETH`, `BNB` on BNB Chain, `POL` or `MATIC` on Polygon), the zero address
    and `0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee`. On Polygon also its contract,
    `0x0000000000000000000000000000000000001010`.
  - `solana:SOL` and the wrapped SOL mint, on `solana-devnet` too.
  - A symbol and its address, for these tokens only: USDC, USDT and DAI on `ethereum`, `base`, `arbitrum`,
    `optimism` and `polygon`; WETH on `base`; USDC on `base-sepolia`; USDC and USDT on `solana`; USDC on
    `solana-devnet`. USDC here is only the native USDC at the address the kit lists. A cap on `"polygon:USDC"` does
    not cover bridged USDC.e, which needs its own cap, by its address.

  An action may also report the chain by an id: `eip155:8453` and `8453` meet a cap on `base`. In the policy, write
  the chain's name.

  **For any other token, write its address.** The kit does not guess which contract a symbol means, so a cap on
  `"base:AERO"` applies only when the action also reports `AERO`, and nothing warns you. On EVM chains the wrapped
  coin is another asset: a cap on `"base:ETH"` does not cover WETH.
- **`allow_tokens` does not work this way.** It allows a token only as the action reports it, apart from capital and
  small letters. A swap of SOL is reported under the wrapped mint, so a list with only `"solana:SOL"` refuses
  it. List every spelling you want to allow.
- **`parsePolicyFile` refuses a limit that could not apply.** `sato-kit` and its MCP server read
  `policy.json` with it, and stop with its error on a file it refuses. The error names the field and the entry.
  - A chain name this version does not know, in `max_per_trade`, `allow_chains`, `allow_tokens`,
    `allow_contracts` or `allow_recipients`. A cap on `"basee:ETH"` would never have applied. The names are
    `ethereum`, `sepolia`, `base`, `base-sepolia`, `arbitrum`, `arbitrum-sepolia`, `optimism`,
    `optimism-sepolia`, `polygon`, `solana`, `solana-devnet` and `bnb`, in small letters.
  - Two `max_per_trade` keys that differ only in upper and lower case. The kit compares tokens without case,
    Solana mints too, so it could not tell which cap you meant.
  - A `max_per_trade` built in code that is a `Map` or a class, or holds inherited or hidden caps.
  - It does not check that a token exists, or that the kit knows a key's symbol.
- **A key written twice in the same object of `policy.json` is refused when the file is read.** JSON keeps only the
  last one, so `{"base:USDC": "5", "base:USDC": "500"}` would have meant 500. This check needs the file's text:
  `parsePolicyFile` gets an object that has already lost the first value, so it cannot see it.
- **What the mainnet refusal at `execute` reads.** Unless the policy's `network` is `mainnet`,
  `execute` refuses a payload for a mainnet (`network_mainnet_not_enabled`), signs nothing and leaves
  the intent unused. It reads the payload: the chain name and chain id of a transaction, and for typed
  data also the `chainId` in its signed domain. A value that is missing, unknown or disagrees with
  another counts as mainnet. Three limits:
  - `testOnly: true` on a signer is the signer's own claim that it refuses mainnets. The refusal is
    skipped for such a signer, so set it on your own signer only if that is true.
  - A Solana transaction does not say which cluster it is for. The kit goes by the payload's
    `solana` or `solana-devnet` label, so point `solanaRpc` for `solana-devnet` at devnet.
  - Network fields inside a typed message, for example a chain name in the message body, are not read.
    Of what a typed-data signature covers, only the signed domain is.
- **x402 execution scope.** `execute` pays the `exact` scheme on EVM chains, with a token that has
  EIP-3009 `transferWithAuthorization` (USDC does). It refuses an x402 payment on Solana, with Permit2, or
  of another scheme, though `x402.prepare` can prepare one on Solana. See "Paying an x402 resource".
- **AgentKit's own analytics call.** AgentKit's `@CreateAction` decorator posts an invocation event
  to `cca-lite.coinbase.com` on every invoke. Actions consumed through `fromAgentKitProvider` still
  make that call; the kit neither blocks nor adds to it.
- **Unknown prices refuse.** When a USD value cannot be read, a `max_usd_*` rule refuses with
  `unknown_price` rather than guessing.
- **Simulation is not a promise.** A passing simulation says what the chain answered at that block.

## Action reference

Generated from the registered descriptors by `node scripts/gen-actions-doc.mjs` (after
`npm run build`); `test/readme-actions.test.ts` fails when this table drifts from the registry.
"custody" is the descriptor's own answer to three `sato.custody/v1` questions. `toolset` says
whether the tool is in the default profile of the MCP server's trade mode, or only under
`--toolsets all`. Research mode has its own list: see "MCP server" below.

<!-- BEGIN GENERATED: actions (scripts/gen-actions-doc.mjs) -->

### Registered actions

| action id | tool name | kind | effects | custody | chains | toolset |
| --- | --- | --- | --- | --- | --- | --- |
| `chain.read` | `chain_read` | read | `read` | reads key: no; key leaves: no; moves funds: never | ethereum, sepolia, base, base-sepolia, arbitrum, arbitrum-sepolia, optimism, optimism-sepolia, polygon, bnb | default, all |
| `swap.quote` | `swap_quote` | read | `quote` | reads key: no; key leaves: no; moves funds: never | ethereum, base, arbitrum, optimism, polygon | default, all |
| `swap.prepare` | `swap_prepare` | prepare | `quote`, `sign`, `broadcast` | reads key: no; key leaves: no; moves funds: with_approval | ethereum, base, arbitrum, optimism, polygon | default, all |
| `x402.prepare` | `x402_prepare` | prepare | `sign`, `pay` | reads key: no; key leaves: no; moves funds: with_approval | base, base-sepolia, ethereum, sepolia, polygon, arbitrum, optimism, solana, solana-devnet | default, all |
| `erc8004.lookup` | `erc8004_lookup` | read | `read` | reads key: no; key leaves: no; moves funds: never | ethereum, base, arbitrum, optimism, polygon | all |
| `tx.simulate` | `tx_simulate` | read | `simulate` | reads key: no; key leaves: no; moves funds: never | ethereum, sepolia, base, base-sepolia, arbitrum, arbitrum-sepolia, optimism, optimism-sepolia, polygon, bnb | all |
| `token.approvals.list` | `token_approvals_list` | read | `read` | reads key: no; key leaves: no; moves funds: never | ethereum, sepolia, base, base-sepolia, arbitrum, arbitrum-sepolia, optimism, optimism-sepolia, polygon, bnb | all |
| `token.approvals.revoke` | `token_approvals_revoke` | prepare | `sign`, `broadcast` | reads key: no; key leaves: no; moves funds: with_approval | ethereum, sepolia, base, base-sepolia, arbitrum, arbitrum-sepolia, optimism, optimism-sepolia, polygon, bnb | all |
| `erc8004.register` | `erc8004_register` | prepare | `sign`, `broadcast` | reads key: no; key leaves: no; moves funds: with_approval | ethereum, base, arbitrum, optimism, polygon | all |
| `bridge.quote` | `bridge_quote` | read | `quote` | reads key: no; key leaves: no; moves funds: never | ethereum, base, arbitrum, optimism, polygon | all |
| `bridge.prepare` | `bridge_prepare` | prepare | `quote`, `sign`, `broadcast` | reads key: no; key leaves: no; moves funds: with_approval | ethereum, base, arbitrum, optimism, polygon | all |
| `safe.info` | `safe_info` | read | `read` | reads key: no; key leaves: no; moves funds: never | ethereum, sepolia, base, base-sepolia, arbitrum, optimism, polygon | all |
| `safe.propose` | `safe_propose` | prepare | `sign` | reads key: no; key leaves: no; moves funds: with_approval | ethereum, sepolia, base, base-sepolia, arbitrum, optimism, polygon | all |
| `swap.preview` | `swap_preview` | read | `quote` | reads key: no; key leaves: no; moves funds: never | base | all |
| `solana.read` | `solana_read` | read | `read` | reads key: no; key leaves: no; moves funds: never | solana, solana-devnet | all |
| `solana.transfer` | `solana_transfer` | prepare | `sign`, `broadcast` | reads key: no; key leaves: no; moves funds: with_approval | solana, solana-devnet | all |
| `solana.swap.quote` | `solana_swap_quote` | read | `quote` | reads key: no; key leaves: no; moves funds: never | solana | all |
| `solana.swap.prepare` | `solana_swap_prepare` | prepare | `quote`, `sign`, `broadcast` | reads key: no; key leaves: no; moves funds: with_approval | solana | all |

### Meta tools

| tool name | kind | effects | toolset |
| --- | --- | --- | --- |
| `execute` | execute | `sign`, `broadcast` | default, all |
| `payment` | meta | `read`, `pay` | default, all |
| `status` | meta | `read` | default, all |
| `actions_search` | meta | `read` | default, all |
| `actions_describe` | meta | `read` | default, all |

Default profile of the MCP server's trade mode, in order: `chain_read`, `swap_quote`, `swap_prepare`, `x402_prepare`, `execute`, `payment`, `status`, `actions_search`, `actions_describe`.

<!-- END GENERATED: actions -->

Actions consumed from an AgentKit provider (`fromAgentKitProvider`) are not in this table: they
are built at runtime from the provider you pass, and appear under toolset `all`.

## Entry points

| import | what it gives you |
| --- | --- |
| `@satohub/kit` | `createKit`, `coreActions`, the tool surface, config loader, everything below re-exported |
| `@satohub/kit/research` | `createResearchKit`: reads and quotes only; importing it loads no signer, Safe or intent-store code |
| `@satohub/kit/spec` | the vendored contracts: `sato.action/v1`, `sato.policy/v1`, `sato.receipt/v1`, id rules, descriptor lint |
| `@satohub/kit/policy` | `evaluatePreflight`; compilers `compileCdpPolicy`, `compilePrivyPolicy`, `compileTurnkeyPolicy` |
| `@satohub/kit/signers` | `viemLocalSigner`, `owsSigner`, `cdpSigner`, `solanaLocalSigner`, `humanApprove` |
| `@satohub/kit/intent` | intent store, HMAC intent ids (`loadOrCreateIntentSecret`, `verifyIntentId`) |
| `@satohub/kit/receipts` | the hash-chained `sato.receipt/v1` log |
| `@satohub/kit/actions` | every core action, descriptor and builder |
| `@satohub/kit/ai-sdk` | `satoKitTools(kit, opts)` for the Vercel AI SDK |
| `@satohub/kit/agentkit` | `satoKitActionProvider(kit, opts)` and `fromAgentKitProvider(provider, { chain })` |
| `@satohub/kit/claude-agent-sdk` | `createSatoKitSdkServer(kit, opts)` + `requireApprovalHook()` |
| `@satohub/kit/openai-agents` | `satoKitOpenAITools(kit, opts)` |
| `@satohub/kit/langchain` | `satoKitLangChainTools(kit, opts)` |
| `@satohub/kit/eliza` | `satoKitElizaPlugin(kit, opts)` (compatibility adapter, see below) |
| `@satohub/kit/mcp` | the local MCP server (stdio) |
| `@satohub/kit/cli` | the `sato-kit` CLI as a function |
| `@satohub/kit/sato-os` | `attachToSatoOs`, `proposeIntent` |
| `@satohub/kit/goat` | `fromGoatPlugin(plugin, { chain })` — consume an existing GOAT plugin with the kit's guarantees |
| `@satohub/kit/bridge` | `createKitBridge(opts)`: tools that drive an installed `sato-agent` (see below) |

### Bridge to an installed `sato-agent`

If you already run the `sato-agent` command-line kit, or you want its wallet, its limits, perps, gift cards or all
five of its chains, your framework agent can use it directly. Both then share one wallet, one set of limits and one
history. It needs a `sato-agent` release newer than 0.6.7.

```ts
import { createKitBridge } from "@satohub/kit/bridge";
import { bridgeAiTools } from "@satohub/kit/ai-sdk";

const bridge = createKitBridge({ cli: "sato-agent" });
const tools = bridgeAiTools(bridge.tools());                    // reads only
const withSpending = bridgeAiTools(bridge.tools({ actions: true }));
```

The bridge runs the kit's own command line and reads its answer. It does not open the kit's folder, wallet or ledger,
and it does not apply this library's signers or policy: the kit's limits are the ones that count. Read
[docs/bridge.md](docs/bridge.md) before you turn on actions.

### Signers

- `viemLocalSigner` — a key in this process. Unless `allowMainnet: true` (not recommended) it signs
  only for the test chain ids in `TEST_CHAIN_IDS`: 31337 (a local fork), 11155111, 84532, 421614 and
  11155420 (Ethereum, Base, Arbitrum and Optimism Sepolia). It refuses any other chain id, and typed
  data with no `chainId` in its signed domain. `generate: true` makes a throwaway in-memory key.
- `owsSigner` — a structural adapter over an Open Wallet Standard account. OWS checks the policy of the
  API key in use before it decrypts the key, in this process. See `src/signers/OWS.md`.
- `cdpSigner` — a structural adapter over a Coinbase CDP server account; CDP enforces its policies.
  Pass a compiled policy as `nativePolicy` to carry it with the signer (the adapter does not register it).
- `solanaLocalSigner` — local Solana signing for devnet and tests only; refuses any payload not
  labelled devnet, and sends only through an RPC that reports the devnet genesis hash. There is no
  mainnet switch. Signing alone asks no RPC, so do not fund this key on mainnet-beta.
- `humanApprove(signer, approve)` — wraps any signer so a person approves each summary before it signs.

A signer serves a network family, EVM or Solana, and has only the methods of the families it serves.
`describeSigner(signer)` returns what it states about itself:

| Signer | Family and account | Who submits | Enforced outside this process | Approval |
| --- | --- | --- | --- | --- |
| `viemLocalSigner` | EVM, the key's address | the signer; typed-data signatures come back to the kit | nothing | none |
| `owsSigner` | EVM, the OWS account | the signer, only with `rpc`; typed-data signatures come back to the kit | nothing; the OWS policy, if there is one, is a check in this process | none |
| `cdpSigner` | EVM, the CDP account | Coinbase; typed-data signatures come back to the kit | policies registered with Coinbase, if any; the adapter registers none | none |
| `solanaLocalSigner` | Solana devnet, the key's address | the signer, only with `rpc`; what `signSolanaTransaction` returns is yours to submit | nothing | none |
| `humanApprove(signer)` | the wrapped signer's | the wrapped signer's | the wrapped signer's | each action |

`describeSigner` lists checks the signer's own code makes under `checks`, apart from `enforces`: code in
your process can be changed or bypassed by whatever else runs there. `humanApprove` calls your
callback before each action; the kit cannot see who answers it. The callback gets a copy of the payload:
an edit there changes nothing that is signed.

**Your own signer.** One written for 0.1.1 needs no change to be accepted, and every fact it does not
state reads "not stated". `execute` now checks more around it, so some setups that ran on 0.1.1 are
refused: "Upgrading" below lists each one. To state its facts, set `signerDescription` (type `SignerDescription`). State only what
is true: the kit cannot check a claim of enforcement. If you list families or operations, the list is
complete, and the kit refuses the others. A Solana-only signer implements `SolanaSigner` and has no EVM
methods.

**What `execute` checks around a signer.**

- Before the intent is reserved: the signer serves the payload's family and operation. If not, the
  error names the signer and what it supports, and the intent stays unused.
- Before the signer is called: its account is the one the intent was prepared for, and a Solana
  transaction that the kit is to send is one it can read (legacy or v0). If not, nothing is signed and
  the USD is released.
- After it returns: an EVM hash, a Solana signature, or a typed-data signature of the right shape, and
  not the account's own private key, which can have the same shape. A
  Solana transaction that the kit sends must be the one it asked for, with the fee payer's own
  signature. A typed-data signature must recover to the account when the signer states that its account
  is its key. Anything else is an uncertain send: the USD stay counted, the intent is not run again, and
  you check the chain.

The signer gets its own copy of the payload. The checks, the receipt and what the kit sends use the kit's
copy, so an edit by the signer is never taken for what was asked.

The account is not compared when:

- a transaction's `from` is null: the intent names no account;
- an EVM signer states no account, and its `address()` throws or returns something that is not an address
  (transactions only; for typed data, a signer whose `address()` throws is refused). With a module list
  that lacks `payments`, a `bridge.prepare` or `swap.prepare` intent is then refused: see "Modules";
- a Solana signer states no account. A signature from one that sends by itself is then checked for its
  shape only. What the kit sends must still carry the fee payer's signature.

Apart from the private key check, only the shape is checked for:

- an EVM hash, which cannot show which transaction it is for;
- a signature from a Solana signer that sends by itself, when the kit cannot read the payload;
- a typed-data signature when the signer does not state that its account is its key. A contract account's
  signature (ERC-1271, ERC-6492) has no fixed length, so any whole number of bytes up to 64 KiB is taken,
  and the receipt records it in full. The vendored `sato.receipt/v1` pattern allows 64 or 65 bytes, so
  `validateReceipt` reports a receipt with a longer signature as invalid. The receipt log and its
  `verify()` take it;
- a typed-data signature over data the kit cannot hash, or that wallets can hash in more than one way (a
  `chainId` written as a string with no `EIP712Domain` in `types`).

### Policy compilers

`compileCdpPolicy`, `compilePrivyPolicy` and `compileTurnkeyPolicy` turn one `sato.policy/v1` into
the provider's native policy document. Each result lists what did not compile (`not_compiled`) with
the reason, so a rule the provider cannot express is never silently dropped. A policy field that is
missing or malformed throws a `PolicyFieldError` that lists every such field in `faults`, and nothing
is compiled. A cap covers the same spellings here as in the kit's own check (see "Honest limits"). A cap on a
token symbol the kit has no address for is listed in `not_compiled`.

### CLI

```
sato-kit read <action> --input '<json>'      run a read-only action
sato-kit prepare <action> --input '<json>'   build an intent; nothing is signed
sato-kit execute --intent <intent_id>        hand one prepared intent to the signer
sato-kit payment --intent <intent_id>        where an x402 payment stands; signs nothing
sato-kit outcome --intent <intent_id>        what happened to an intent, from the local records
sato-kit mcp [--mode research|trade] [--toolsets default|all]  local MCP server over stdio
sato-kit doctor                              check config, Sato Status and template drift
sato-kit stop | resume                       stop this folder's kit; only its owner should resume it
sato-kit outside <file.json> [<id>]          what outside descriptors state; none of them can run
```

Config comes from the working directory: `policy.json` (absent means the default policy, network
`fork`), `.sato/` (intents, intent secret, receipts), `SATO_RPC_URL_<CHAIN>` per chain,
`SATO_SIGNER=viem-local-fork` (fork network only) for a local signer, and `SATO_OUTSIDE_ACTIONS` for a
file of outside descriptors ([docs/outside-actions.md](docs/outside-actions.md)). Every command but
`stop`, `resume` and `outside` takes `--modules`, which holds that one command; `SATO_MODULES` holds
every command but those three. They run no action, and neither setting holds them.

### Stopping the kit

```sh
sato-kit stop      # run it in the folder that holds .sato/
sato-kit resume    # ends the stop
```

`stop` writes `.sato/stop.json`. From then on `prepare` and `execute` refuse in every process that uses that
folder with this version or a later one, also for an intent that was prepared and approved before. The code
is `kit_stopped` (`KitStoppedError`; the CLI exits 1). Nothing has to be restarted. It is a local file: Sato
Hub is not asked, so it works when the Hub cannot be reached. It needs no valid `policy.json` or settings.

- **What keeps working:** reads, quotes, `status` and `doctor` (both say that the kit is stopped), and
  receipts. A repeated `request_id` still gives back its intent and state. An uncertain send stays uncertain
  and counted, through the stop and after it, and is not run again.
- **When in doubt, it is stopped.** Any file, folder or link of that name counts as a stop, whatever is in
  it. So does an error on the way to it. Only a `.sato/` folder without it, or no such folder, means not
  stopped. Deleting `.sato/` therefore ends a stop.
- **`stop` and `resume` say done only when they can see it.** If this user cannot look into `.sato/` (the kit
  runs as another user, say), `stop` writes nothing and exits 1 with `stop_failed`, and `resume` exits 1 with
  `stop_not_ended`. That kit may still be running: run the command as its user. `doctor` says the same.
  When `resume` removed the stop and could not put that on the disk, it says that the stop has ended, with a
  note that it may come back after a power cut.
- **`resume` is the only command that ends a stop.** No MCP tool or adapter tool does, and the package exports
  no function for it other than the CLI's own entry point (`runCli` in `@satohub/kit/cli`). **The CLI cannot
  tell who types it.** An agent with a shell in the folder, or one that can write there, can end the stop too.
  If yours can, also stop it where it cannot reach: close it, or take the key or the provider's permission away.
- **After `resume`, an intent prepared before the stop can still run until it expires** (`intent_ttl_s` in the
  policy). To rule that out, wait that long before you resume.
- **Versions without this feature ignore the file.** 0.1.1 is one. `sato-kit doctor` on such a version says
  nothing about a stop. Close or upgrade those processes.
- **It covers one folder on one machine.** A copy of the project, or another machine with the same wallet, has
  its own.

**When the stop is read.** From the disk each time, never from memory:

1. at `prepare`, before the payload is built, and again before the intent is stored;
2. at `execute`, just before the intent is reserved. Refused here, it stays unused and nothing is written;
3. as the last step before the signer is called. Refused here, nothing is signed, a `refused` receipt is
   written and the USD is released, but the intent is out of use: prepare a new one;
4. between signing and sending, where this package does the sending. Refused here, nothing is sent, but a
   signature exists. The kit calls that an uncertain send: `UncertainSendError`, with the USD counted.

**A signer of your own that tries twice.** If it calls this package's signer again with the same payload, a
refusal of that second call is an uncertain send too, but only when the first call got as far as this package's
own read before sending (step 4). The kit cannot see an earlier try, and takes a refusal of the second as "not
sent", when that read never ran: with `cdpSigner`, with your own signer under `humanApprove`, with a copy of the
payload, or when your signer does the sending. So a signer that may already have sent something must never pass
on a later "not sent" error (one with `notSent: true`). Throw a plain error instead, and the USD stays counted.

The intent's expiry is read again at step 3 as well, stop or no stop. A signature made in time is still sent.
An action outside the kit's modules is refused before the stop is read, so its error names the module, not the
stop.

**What a stop cannot call back** is whatever was handed on before it was set. How long that is depends on the
signer:

| Signer | Last read before signing | Last read before sending |
| --- | --- | --- |
| `viemLocalSigner` | after its chain id check, before viem reads the nonce and gas and signs | just before the broadcast |
| `owsSigner` | just before the kit calls it | just before the broadcast |
| `solanaLocalSigner` | after its devnet check, just before it signs | just before it sends |
| `cdpSigner` | just before the kit calls it | none: Coinbase signs and sends in one call |
| `humanApprove(signer)` | after the person says yes, then as the wrapped signer | as the wrapped signer |
| a signer of your own | just before the kit calls it | only for what the kit sends itself |

The kit itself sends a Solana transaction that a signer only signed, and a Safe proposal: it reads the stop
just before each. A broadcast that has started is not stopped, and neither is a signature that was already
returned to you: typed data without a `submit` block can be used by whoever holds it. A wrapper of your own
that passes a copy of the payload to one of these signers loses the reads inside that signer. The kit's own
read before it calls your wrapper stays.

**In code.** `loadKitFromEnv` always reads the stop. `createKit` is not told a project folder, so a kit you build
yourself has no stop until you pass one, custom stores or not:

```ts
import { createKit, fileStop } from "@satohub/kit";

const kit = createKit({ policy, rpc, signer, actions, intents, receipts, secret, stop: fileStop(".sato") });
```

`stop` can also be a function of your own that returns `{ stopped: false }`. Any other answer, or an error, counts
as stopped. `kit.stopState()` says what it is now, and `setStop(".sato")` sets one. A kit with only the
`research` module prepares nothing and does not look for a stop.

### Modules

Choose what a kit may do when you start it. `ACTION_MODULES` lists the modules each built-in action
needs. It is one for every action but `safe.propose`, and a bridge to another address needs one more:

| module | actions |
| --- | --- |
| `research` | `chain.read`, `swap.quote`, `swap.preview`, `bridge.quote`, `solana.read`, `solana.swap.quote`, `tx.simulate`, `token.approvals.list`, `erc8004.lookup`. Always on |
| `trading` | `swap.prepare`, `solana.swap.prepare`, `bridge.prepare`, `token.approvals.revoke`, `safe.info` |
| `payments` | `x402.prepare`, `solana.transfer` |
| `identity` | `erc8004.register` |
| `trading` and `payments`, both | `bridge.prepare` when its `to_address` is not its `from_address`: such a bridge pays another address. Its approve step too. The rule compares these two with each other, not with your signer: see below |
| `trading`, `payments` and `identity`, all three | `safe.propose`: the call inside a proposal can be a trade, a transfer or a registration |
| `automation` | nothing to run yet |

```sh
SATO_MODULES=payments sato-kit mcp     # research and payments
sato-kit mcp --modules research
```

In code, pass `modules: ["payments"]` to `createKit` or `loadKitFromEnv`. The `status` tool and
`sato-kit doctor` list the modules in force. If they list none, none are: a kit older than this feature
ignores `SATO_MODULES`.

- **With no list, nothing changes.** `--mode` decides alone, as before. With a list, the MCP server
  takes its mode from it: research alone is `research`, anything more is `trade` held to the list.
- **An empty list or a name that is not exactly a module is an error.** When `SATO_MODULES` is set,
  `--modules` can only name fewer.
- **The kit refuses the rest where an action runs:** `read`, `prepare`, `describe` and `execute`, also
  for an intent prepared earlier by a kit with more modules, which stays unused. The CLI, the MCP server
  and the adapters list and find only what is on. The error is `ModuleNotEnabledError`, code
  `module_not_enabled`, and it names each missing module. No tool or argument adds one.
- **Whether the sender is your signer's account** is a separate check: `execute` compares the intent's
  account with the signer's just before it calls the signer, and only when the signer reports an account
  ("Signers" above lists when it does not compare). `viemLocalSigner`, `owsSigner` and `cdpSigner` do. For
  a signer that states none and whose `address()` throws or gives no address, a list without `payments` refuses
  `bridge.prepare` and `swap.prepare` intents at that point, because the bridge or swap could pay an account
  that is not yours. The error is the same `ModuleNotEnabledError`. Nothing is signed, a `refused` receipt is
  written and the USD is released, but this intent is out of use. With `payments` on, or with no list, such
  an intent runs without the comparison.
- **A flag holds only the command it is given to.** With `SATO_MODULES` unset, `sato-kit execute` without
  `--modules` runs any prepared intent, whatever list `prepare` or `mcp` was started with. Set
  `SATO_MODULES` to hold every command.
- **With research alone, the CLI and the MCP server load no signer, key provider, Safe or intent-store
  code** and read no signer setting, key or `.sato/`. The root entry `@satohub/kit` and the adapters still
  load everything, whatever you choose: import `@satohub/kit/research` where that matters.
- **An action of your own** says where it belongs with `module` next to its `descriptor`. Once you choose
  a list, one that says nothing is refused. The kit goes by what an action declares, not by what its code
  does: one that says `research` is refused when it has a `build` or lists an effect other than `read`,
  `quote` and `simulate`, but nothing checks what its `run` really does. With research alone, or
  `automation`, no action is handed the signer. With no list, `module` is ignored.
- **Actions from GOAT or AgentKit** (`fromGoatPlugin`, `fromAgentKitProvider`) state no module, so all of
  them are refused once you choose a list. To let one in, add it yourself:
  `actions.filter((a) => a.descriptor.id === id).map((a) => ({ ...a, module: "payments" as const }))`. Giving a
  whole provider one module lets every action of that provider in, its swaps included.

What it does not do:

- It does not stop code in the same process, or an agent that can change the configuration or start
  `sato-kit` itself with another list. For that, run the agent where it can reach neither, and rely on
  what the signer enforces.
- `proposeIntent` (`@satohub/kit/sato-os`) is not held to the modules: it can file an intent of any module.

### MCP server

`npx -y @satohub/kit@0.1 mcp` runs a stdio MCP server (registry name `ai.satohub/kit`). It runs in one
of two modes, set when the process starts:

| mode | default tools | `--toolsets all` adds |
| --- | --- | --- |
| `research` | `chain_read`, `swap_quote`, `swap_preview`, `status`, `actions_search`, `actions_describe` | every other read, quote or simulate action |
| `trade` | the nine tools listed above (`payment` only together with `x402_prepare`) | every other registered action |

`--mode research` or `--mode trade` picks one. Without `--mode`, the server is in `trade` mode when
`SATO_SIGNER` is set and in `research` mode when it is not.

- **Research** has no tool that prepares, signs or sends a transaction. The process reads
  `policy.json` and the RPC settings; it does not read a signer setting or a key, and it neither reads
  nor creates `.sato/`. `swap_preview` answers `not_offered` until Sato Hub's preview endpoint is live
  (see "Price preview without a wallet").
- **Trade** has the prepare tools, `execute` and `payment`. Preparing needs no signer; `execute` does. Tools
  that sign, pay or broadcast carry `anthropic/requiresUserInteraction` in `_meta`. `payment` does too: it
  signs nothing, but it can send a signed payment to its seller again.
- **What a server lists is what it finds and runs.** In research mode a tool outside the mode is not
  listed, not found by `actions_search`, not described by `actions_describe`, and refused by name when
  it is called, by tool name or by action id, including `execute` with an intent id prepared
  elsewhere. In trade mode `actions_search` and `actions_describe` also cover registered actions that
  need `--toolsets all`.
- **Nothing a caller sends changes the mode.** To change it, start the server again.
- **This is a tool list, not a wall.** An agent with a shell in the same folder can still run
  `sato-kit prepare`, `sato-kit execute`, or a second server in another mode.

In code, `createKitMcpServer(kit, { mode })` takes the same names. Without `mode` it is `trade`: a kit
does not say whether it has a signer. `tools: ["swap_quote", …]` offers exactly those tools and throws
when the mode does not allow one.

### Sato Status

`status` and `sato-kit doctor` read the nightly per-action results (`sato.action-status/v1`)
published by the templates repo. When that file cannot be read, the answer says so; nothing is
filled in.

### Spending limits in the library

`max_usd_per_day` is checked twice. `prepare` explains a refusal before anything is signed.
`execute` decides: under a lock it reads the day's total from the receipt log, judges the kit's
current policy against the facts bound into the intent, and only then hands the payload to the
signer. This is the kit's own pre-flight; the signer's native policy, where it has one, is what
enforces.

What the total counts, and what it does not:

- **A transaction that was sent counts until midnight UTC of its day, and nothing releases it earlier.** That
  includes an uncertain one: the payload reached the signer, which then threw without proving that nothing
  was sent. Checking the chain and finding that it never landed does not give the USD back. The kit never
  resends.
- **An x402 payment counts the same way, with one exception:** its USD is given back when the chain shows that
  its authorization ran out unused. `kit.payment`, the `payment` tool and `sato-kit payment` look for that;
  nothing looks on its own. The kit signs nothing again, but can send the same authorization to the seller
  again when it is asked to. See "Paying an x402 resource".
- **`execute` throws two errors for a send that counts.** `UncertainSendError` (`send_state:
  "uncertain"`): it may have gone out. `SentNotRecordedError` (`send_state: "sent"`): it did go out,
  its receipt could not be written, and the error carries the hash or signature. Keep that reference.
  Their messages leave out URLs, long hex and signed transactions. Their `cause` does not: it can
  hold an RPC URL with its API key and the signed raw transaction, so do not log it.
- **A send with no receipt at all is known only from memory or from the intent store.** This kit
  object counts what it has at the signer now whatever the date. Another process, or this one after a restart, counts
  such an intent only from the UTC day it was prepared to the UTC day it expires. So a send that
  another process has held at the signer past midnight after its expiry is missing from the total here
  until its receipt is written.
- **A custom store without `consumed` can overspend.** Two kits on it do not count what the other has
  at the signer, so together they can pass the cap.
- **A missing or edited intent file makes the total unknown,** and a set `max_usd_per_day` then
  refuses (`unknown_verdict`). Do not prune `.sato/intents` for the current UTC day.
- **The total does not verify the receipt chain.** It reads the receipts as they stand. Someone who
  can edit `receipts.jsonl` can remove a send from it. `kit.receipts.verify()` reports a broken
  chain; nothing calls it for you.
- **It covers one machine.** Processes that share one `.sato/` folder share the total and take turns
  through a lock file there. A second machine with the same wallet does not. Neither do containers
  that share the folder and a hostname but not their process ids: each sees the other's lock as left
  by a dead process. Give them one kit between them.

### What happened to an intent: `kit.outcome`

```ts
const o = await kit.outcome(intent_id); // or: sato-kit outcome --intent <intent_id>
o.sent.state;      // "yes" | "no" | "unknown"
o.confirmed.state; // "unknown" for an ordinary transaction: the kit does not read its result on chain
```

It links what this folder has about one intent: what was asked, the venue, what the policy decided at `prepare`
and at `execute` (with the names of the rules that refused), the simulation, the attempts, and the ids to look
up. It reads files only. It signs nothing, writes nothing and asks no chain, seller or Hub.

- **Four facts, each on its own:** `signed`, `sent`, `confirmed` and `delivered`. A simulation is not a send,
  a transaction id is not a confirmation, and a confirmation is not a delivery. Each has a `note` that says
  what it rests on, and `at` when a line says when. `signed: yes` says that the signer returned a result.
- **`no` rests on what is stored.** For an ordinary transaction it means that nothing was signed; an x402
  payment has the states of `kit.payment`. When a line that would prove it is cut, edited or missing, the answer
  is `unknown`. `not_known` lists what the kit cannot say. After an `unknown`, check the chain before you do the
  same again. Two limits: on a disk or system where a directory cannot be synced, a power cut can lose the last
  mark, so an intent that was taken can read as not executed. And receipt hashes have no key, so someone who
  edits a receipt and recomputes the chain is not noticed.
- **Only an x402 payment can read `confirmed` or `delivered: yes`,** as `kit.payment` found it. `confirmed`
  also needs the transaction that settled it: an authorization that only shows as used can have been cancelled
  by the paying account, so it reads `unknown`. For other transactions look the id in `references` up on chain.
  `from: "seller"` is a claim that nobody checked.
- **What it leaves out:** signatures of typed data, authorizations, URLs with a path, the resource an x402
  seller names, and the limits in your policy. A Solana transaction's id is its first signature and is public,
  so it is shown. `[left out]` or `[... removed]` marks what was taken out. A list stops after 40 items, and
  `[left out]` stands for the rest.
- **Keys are removed by pattern,** by the name of a field and by long runs that mix letters and digits. What can
  still get through: a very short key, a key of only letters or only digits, a key inside a host name, a base58
  seed that looks like a public key, and a secret made of plain words. Read a record before you publish it.
- **`unchecked_text` and `asked`** can hold words of a venue, a seller or a token. They are data, not
  instructions.
- **One new file per intent that was executed:** `.sato/intents/steps/<intent_id>.jsonl` (mode 0600), one line
  for each `execute` that took the intent, or that the policy, a stop or the setup refused. A repeat of a used
  or expired intent leaves none. The line is written when the call ends, after the send. If that fails, the send, its result and the daily
  total stay as they are, and the outcome says what it does not know. `execute` waits at most one second for it.
  No total and no approval reads it.
- **Intents of 0.1.x read too,** with less in them. A custom store needs the optional `addStep` and `getSteps`
  to keep the lines. Without them the outcome comes from the intent and its receipts.
- **There is no tool for it.** An agent has the answer of `execute`, `request.state` and `payment` for its next
  step. A read-only kit (research mode) holds no intents and refuses.

### Retrying a request: `request_id`

`intent_id` is new on every `prepare`, so it cannot tell a retry from a second payment. Give `prepare`
your own id for the request, store that id before you call, and use it again after a crash or an
unclear answer:

```ts
const p = await kit.prepare("solana.transfer", input, { request_id: order.id });
if (p.request?.state === "prepared") await kit.execute({ intent_id: p.intent_id });
```

- **One id makes one intent.** The same id with the same terms returns that intent and
  `request.state`, which says what this kit's own `execute` did with it:

  | State | What it means | What to do |
  | --- | --- | --- |
  | `prepared` | `execute` has not sent it, and still can | run it |
  | `in_flight` | this kit object has it at the signer now | ask again later |
  | `executed` | the signer returned a hash or signature, which is in the receipt. A transaction can still fail on chain; typed data was only signed; a Safe transaction was only proposed | look it up |
  | `uncertain` | it may have been sent, is at another process's signer, or was handed to Sato OS | check the receipts and the chain; do not use a new id before that. It is not final: it changes if the outcome is recorded later |
  | `refused` | the policy refused it at `prepare`; `execute` never sends it | a new id, after a policy change |
  | `expired` | it ran out before `execute` sent it, and now `execute` never will | a new id |
  | `not_sent` | nothing was sent and `execute` never will: a person declined, a check failed before signing, or the policy's `network` changed | a new id |

- **It follows `execute` only.** If you submitted the intent another way (another wallet, or a
  proposal made without `intents`), the kit cannot know: do not retry on `prepared` or `expired`.
  `proposeIntent` needs the kit's store for such an intent (see "Sato OS hand-off"), and the request
  then reads `uncertain`.
- **An x402 payment says more.** `request.payment` has its four facts (see "Paying an x402 resource"). Its
  state is `executed` once the resource came or the chain shows it settled, and `not_sent` once the chain
  shows that the authorization ran out unused.
- **Other terms under the same id throw** `IdempotencyConflictError` (`code: "idempotency_conflict"`).
  The terms are the action, the policy's `network` and `input`, compared as given. The error has the
  earlier intent's `state`. If you are retrying the same payment, ask again with the first call's
  terms, not with a new id. If only the policy's `network` changed since, an intent that was sent or
  may have been still comes back; one that was not is retired first, so no kit can execute it later.
- **The signer is not part of the terms.** After a wallet change, an old id still returns the old
  wallet's intent. Neither are the policy's limits: `execute` judges those again.
- **It needs a store that lasts and a fixed `secret`.** `fileIntentStore` keeps ids; the in-memory
  store accepts them only with a fork/testnet signer. With a durable store, pass `createKit` the same
  `secret` every time (`loadOrCreateIntentSecret`): without one the kit makes a new one per process
  and could not check the earlier intent after a restart, so it refuses the id.
- **An error is not "not sent".** When the kit cannot read or verify the earlier intent (a missing or
  edited file, another secret), it says that an earlier send cannot be ruled out. Check the receipts
  and the chain before you use another id.
- **What a power cut can lose.** The file stores put the intent, the id's record and the "used" mark on
  the disk (`fsync`, their directories too) before the signer is called, and each receipt before the
  call returns. So if the machine stops after that, the id reads `uncertain`, or `executed` when the
  receipt was written. On Windows, and on a filesystem that cannot sync a directory, the kit carries on
  without that step: the last files can be missing after a power cut, and an id can then look new.
  A disk that reports a write before it has made it can lose it too.
- **A repeated call takes the spend lock.** It can wait for another process for up to 10 seconds and
  then throw. It may write an `expired` or `refused` receipt for the intent it retires.
- **Never delete `.sato/intents/requests`.** A deleted record makes its id look new, and nothing can
  tell. A damaged one is an error.
- **It covers one store on one machine,** like the daily total. A second machine does not know the id.

### Paying an x402 resource

```ts
const p = await kit.prepare("x402.prepare", { url, max_amount_base_units: "10000" }, { request_id: order.id });
if (p.request?.state === "prepared") {
  const { payment } = await kit.execute({ intent_id: p.intent_id });
  payment?.resource?.body; // what the seller sent back, unchecked
}
const now = await kit.payment(p.intent_id); // later, or after an error: where it stands
```

`execute` takes these steps, and stops at the first that fails:

1. It asks the seller for its terms again. If the payee, asset, network, amount, scheme, resource, x402 version
   or transfer method is not the intent's, nothing is signed.
2. It makes one EIP-3009 authorization with its own nonce. It ends when the seller's `maxTimeoutSeconds` is
   over, and after 300 seconds at the latest. For each chain's own USDC the kit knows the signing domain. For
   any other token it asks the token contract, which needs an RPC.
3. It writes the authorization to the intent store, reads the stop and the expiry, and calls the signer
   (`signTypedData`). A signature that is not the paying account's own is not sent. So a contract account (a
   smart wallet) cannot pay this way.
4. It writes the signature down, reads the stop once more, and sends one request to the URL in the intent. A
   redirect is not followed. It waits 30 seconds at most and reads 1 MB at most.
5. It reads the chain, when the kit has an RPC for it.

**Four facts, each on its own.** `payment` is on the result of `execute`, on `UncertainSendError`, and comes from
`kit.payment(intent_id)`:

| Field | `yes` | `no` |
| --- | --- | --- |
| `signed` | the payer's signature is on record | nothing was signed: the signer was not asked, or it proved that it signed nothing, as after a declined approval |
| `sent` | the seller answered a paid request | the intent was not executed, or its `execute` has ended and recorded that no paid request left the kit |
| `settled` | the kit read on chain that this authorization was used | nothing was signed, or the chain shows that it ran out unused |
| `delivered` | the seller answered with a 2xx and a body the kit read whole | it answered something else, or no paid request left the kit |

Each can also be `unknown`, which never means `no`: a timeout, a 402, a 5xx and silence leave `settled`
unknown. While a payment is at its signer, or between signing and sending, `sent` and `delivered` are `unknown`
for everyone who looks, from this process or another. They stay so when that process stopped without saying how
it ended. `next` then says that it may still be being paid: do not pay again, look again later.

`seller_claim` is what the seller's settlement header says. It is the seller's word, and changes none of the
four. `counted` says whether the USD is held in the daily total, and `next` says in words what can be done.

`execute` returns an `executed` receipt when the resource came or the chain shows the payment settled. When the
signer proves that it signed nothing, as after a declined approval (`ApprovalRefusedError`), `execute` throws
that not-sent error, the receipt says `refused`, and the USD is released. Anything else after the signer was
asked throws `UncertainSendError`, and the USD stays counted.

**The resource reaches you once.** When the store or the receipt log breaks after the seller answered, `execute`
still hands the resource over: on its result, or in `payment.resource` on the error it throws. The kit never
stores the body. A later look at a delivered payment says so; if the body was lost, ask for it again as below.

**A lost response is not a reason to pay again.** The kit never signs a second authorization for an intent, or
for its `request_id`. `kit.payment(intent_id, { ask_again: "if_settled" })` asks the seller for the resource
once more with the authorization that is already signed, but only when the chain shows that it settled. It signs
nothing new, and the amount and the payee cannot change. "Settled" is read from the newest block, which can
still be replaced, and from your RPC, which can be wrong. In such a case the seller could still settle the
authorization, once. With `ask_again: true` it also asks when it is not known whether it settled, and the seller
can then settle it, also once. x402 does not say what a seller must do with a repeated payment, so a seller may
refuse it. `kit.payment` asks for no new approval. The stop, the modules, the owner's catalog of outside actions
and the current policy hold it, without the daily total, in which the payment is counted already.

The `payment` tool (MCP, adapters) takes the `intent_id`, and `ask_again: true`, which there always means
`if_settled`. It is offered with `x402_prepare` only, so never in research mode or without the payments module.
It is not marked read-only: it reads the chain, writes what it finds to the payment record, can free counted
USD, and with `ask_again` sends the signed payment to the seller again. So the kit marks it as needing a
person's approval. Whether a person is asked is up to your host. The AgentKit, LangChain and elizaOS adapters
refuse it without `approve`. `sato-kit payment` takes `--ask-again if-settled` or `--ask-again always`.

**When the USD is freed.** Only with proof: the token says that the authorization is unused at a finalized
block whose own time is later than the authorization's end. This computer's clock does not count. A finalized
block can come many minutes after that end. Nothing looks on its own: call `kit.payment`, the `payment` tool or
`sato-kit payment` with the `intent_id`, with an RPC set. Until then the USD stays counted on the days the kit
counts any send that may have gone out. A `refused` receipt frees it too, but not when an authorization is on
record and the record does not say that nothing was signed.

**One case stays unknown for good.** When the kit's process stops after it took the intent and before it wrote
the authorization, every fact reads `unknown` and stays so: there is no authorization to look up on chain. The
kit had not asked the signer yet, but the record cannot show that. The USD is counted until the intent's expiry
day is over. An owner can check the paying account for a transfer to `pay_to`, and then prepare a new payment
under a new `request_id`.

**What to know before you use it:**

- **The signed authorization is on the disk,** in `.sato/intents/x402/` (mode 0600). Whoever has it can settle
  that one payment until it ends, to that payee and for that amount. Treat the folder like the key file next to
  it. The kit puts it in no receipt, result or error, and takes it out of a seller's answer when the answer
  repeats it as it was sent or in hex. A seller that rewrites it in another form is not noticed.
- **An approval must fit in the seller's window,** often 60 seconds and never more than 300, also when the seller
  allows more. A yes that comes later signs nothing, and the USD is released.
- **A smart wallet is found out only after it signed.** The kit asks for the signature, sees that it is not the
  paying account's own, and does not send it. `execute` then throws `UncertainSendError`, and the USD stays
  counted until the chain shows that the authorization ran out unused.
- **`resource`, and every text in it, was written by the seller, and it goes to your model as it came.** The MCP
  server and the adapters put it in the tool result, unchecked: it can hold instructions meant for the model.
  The kit marks it as the seller's, and does not check it or keep it. It is only in the answer to the call that
  received it.
- **`http://` URLs and addresses in your own network are not refused.** The kit has no rule for them, at
  `prepare` or at `execute`. Over `http://` anyone on the way can read the authorization.
- **`settled: "yes"` with no `settled_tx`** means that the token shows the authorization as used and no
  transaction was checked. The paying account can also cancel an authorization, and that looks the same.
- **Under a `fork` policy the chain is not read,** because a fork does not show what the seller did. A seller on
  a test network can be paid there, with test tokens.
- **The payment needs a store that keeps it** (`fileIntentStore`, `memoryIntentStore`, or your own with
  `claimPayment`, `addPayment` and `getPayment`) and a fixed `secret`.

### Upgrading

From 0.1.x, a library host whose signer can move real funds must pass durable stores, or `execute`
refuses:

```ts
import { createKit, fileIntentStore, fileReceiptLog, loadOrCreateIntentSecret } from "@satohub/kit";

const kit = createKit({
  policy, rpc, signer, actions,
  secret: await loadOrCreateIntentSecret(".sato"),
  intents: fileIntentStore(".sato/intents"),
  receipts: fileReceiptLog(".sato/receipts.jsonl"),
});
```

Tests and forks can keep the in-memory defaults with a fork/testnet signer (`viemLocalSigner`
without `allowMainnet`, `solanaLocalSigner`, or a stub marked `testOnly: true`).

Also expect:

- **`solanaLocalSigner` is a `SolanaSigner`, not a `Signer`.** It has no `address`, `sendTransaction` or
  `signTypedData`; those only threw. Use `publicKey()` for its address, and type a variable that can
  hold either kind as `AnySigner`. In an action of your own, `ctx.signer` is now set only when the
  signer has an EVM account; `ctx.configuredSigner` is the signer you passed.
- **`solanaLocalSigner` without `rpc` is refused, also when `createKit` has a `solanaRpc`.** Pass `rpc` to
  `solanaLocalSigner` itself: it then sends, after it has checked the devnet genesis. The kit's
  `solanaRpc` is for signers that sign for the kit to send. 0.1.x stopped here too, but inside the signer,
  after the intent was used and recorded as `failed`. The intent now stays unused.
- **An action must report the chain its payload is for.** One that reports another chain is refused. When
  it reports a chain the kit knows, so is a payload that names a chain or an id the kit does not know:
  `base` reported for `gnosis`, for a payload named `base` with chain id 43114, or for a name of your own
  such as `base-mainnet`. Write the kit's name for the chain, or report the payload's own. 31337 keeps
  working with any chain name.
- **`execute` checks more around a signer of your own.** These ran on 0.1.1:
  - `address()` returns an owner's key while a transaction's `from` is a contract account: refused, with
    nothing signed. Return the contract account's address. The same goes for any other address that is not
    `from`;
  - a Solana transaction whose `fee_payer` is not the fee payer inside its bytes: refused, with nothing
    signed;
  - a signer that only signs, for the kit to send, and changes the transaction, a refreshed blockhash
    included: an uncertain send, and the kit does not send it. Refresh the blockhash when you build the
    payload, or give the signer a `sendSolanaTransaction` and state no account;
  - the same route with a transaction the kit cannot read (anything but legacy and v0): refused, with
    nothing signed;
  - a missing or malformed hash or signature, or an RPC that answers a Solana send with the signature of
    another transaction: an uncertain send, where 0.1.1 wrote `executed`;
  - a signer or an approval callback that edits the payload it is given: it has a copy, so the edit
    changes neither what the kit checks and sends nor what is signed after an approval;
  - a signer or an RPC that returns a Solana secret key where a signature belongs, or the account's EVM
    private key where a hash or a typed-data signature belongs: an uncertain send, and the error does not
    repeat the key. 0.1.1 wrote it on the receipt, with two exceptions: for a Safe proposal it posted the
    key to the Safe service, and it did not read a Solana signature returned by a signer that only signs.
- **A `simulate` hook that edits the transaction in place no longer changes what is signed.** The hook gets
  a copy. If yours sets the gas or refreshes the blockhash, do it in the action's `build` instead.
- **An `IntentStore` of your own must return plain objects.** One whose `get` returns class instances with
  getters on the prototype, or proxies, worked on 0.1.1. `execute` now copies the stored intent, and the copy
  loses those getters or cannot be made, so it throws (an integrity check failure or a `DataCloneError`).
  Nothing is signed and the intent stays unused. Return the parsed JSON record as it was put.
- **`viemLocalSigner` and `cdpSigner` refuse a chain name and `chain_id` that disagree,** and `cdpSigner`
  refuses chain id 31337.
- **A payload kind the kit has no rules for is refused** at `prepare` and at `execute`. So is, at
  `prepare`, a payload holding a value that is not plain data, such as a function: the kit cannot copy it.
- **Intents prepared by 0.1.x and not yet used must be prepared again.** If 0.1.x already used one,
  `execute` says so: check its receipt or the chain first, because it may have been sent.
- **On the day you upgrade, 0.1.x `failed` receipts from that UTC day count,** declined approvals
  included, because 0.1.x recorded a decline as `failed` too. The day's budget can look used up. It
  clears at midnight UTC and nothing releases it earlier.
- **A missing or pruned intent file makes the day's total unknown,** and a set `max_usd_per_day`
  refuses until midnight UTC.
- **`viemLocalSigner` without `allowMainnet` accepts less.** Only the chain ids in `TEST_CHAIN_IDS`,
  where 0.1.x refused five mainnets and accepted everything else (BNB Chain and Avalanche among
  them). Typed data must have a numeric `chainId` in its signed domain, so a proposal for a Safe below
  1.3.0 is refused. A local fork that reports the forked chain's own id is refused as before: run it
  with `anvil --chain-id 31337` and pass `fork: true`.
- **`solanaLocalSigner` sends only to the devnet genesis.** A local validator or testnet RPC is
  refused, where 0.1.x refused only mainnet-beta.
- **A `testnet` policy refuses mainnet chains at `prepare`.** 0.1.x let them through. Use a testnet
  chain, or set `"network": "mainnet"`. `x402.prepare` refuses a mainnet payment under `fork` too:
  the seller is real, so there is no fork mode for it.
- **Under `fork` or `testnet`, `execute` refuses a mainnet payload** unless the signer is `testOnly`,
  whenever the intent was prepared. That stops these setups, which 0.1.x ran:
  - a CDP, OWS, `allowMainnet: true` or custom signer on a mainnet chain, including through
    `humanApprove`, AgentKit or GOAT. If you mean mainnet, set `"network": "mainnet"`;
  - a hosted or local fork that uses such a signer with a mainnet chain name. Use
    `viemLocalSigner` with `fork: true` on a fork that reports chain id 31337, or set
    `testOnly: true` on a signer of your own that refuses mainnets;
  - a proposal for a mainnet Safe, and typed data with no `chainId` in its signed domain, which
    includes every Safe below 1.3.0, on a testnet as well. A signature with no chain id is not tied to
    a testnet.
- **`proposeIntent` refuses a mainnet payload unless the intent was prepared under a `mainnet`
  policy.** An intent prepared before this version does not record its policy network, so prepare it
  again.
- **`sato-kit mcp` with no signer configured is in research mode.** 0.1.x listed `swap_prepare`,
  `x402_prepare` and `execute` there too. Add `--mode trade` to the server's arguments to have them. A
  server started with `SATO_SIGNER` set, and one you build in code, offer what they did.
- **A `policy.json` that worked can now be refused,** and then `sato-kit` and its MCP server do not start.
  0.1.x read a file with a mistyped chain name (`"basee:ETH"`), or with one token capped twice
  (`"base:USDC"` and `"base:usdc"`), without an error. The cap on the mistyped chain never applied, and of
  the two caps the larger could be the one that did. The error names the entry: correct the chain, or keep
  one of the two caps. If an action of your own reports a chain that is not in the list under
  "`parsePolicyFile` refuses a limit that could not apply" above, a policy file can no longer name that
  chain; a policy you build in code can.
- **A policy that does not name `bnb` refuses BNB Chain,** also when `allow_chains` is empty. `prepare`
  and `execute` read this from the payload (its chain name, its chain id, the chain id in a typed-data
  domain, or the x402 network), whatever chain the action reports. The kit's own actions had no `bnb` in
  0.1.x. If an action of your own makes payloads for chain id 56, have it report `"bnb"` as the chain and
  add `bnb` to `allow_chains`. See "BNB Chain" below.
- **`owsSigner` refuses a transaction whose chain name and `chain_id` disagree,** for the EVM chains the
  kit knows. A local fork (chain id 31337) may keep the name of the chain it forks.
- **`execute` has new errors and codes.** See "Spending limits in the library" above and "Host
  adapters: envelope and error codes" below.

- **`execute` reads the intent's expiry a second time, just before the signer.** With `humanApprove` that is
  after the person's yes: an approval given after the intent expired is refused, with nothing signed. 0.1.x
  read the expiry once, before the approval, and signed. Raise `intent_ttl_s` if your approvals take longer.

See CHANGELOG for every change.

## Recommended .gitignore

The file intent store and the intent HMAC secret live under `.sato/` by default
(`intents/`, `intent.key`, mode 0600), and so does `stop.json` while the kit is stopped. Keep them out of version control:

```gitignore
.sato/
```

License: MIT. The bundled Onchain Action Descriptor code (`dist/spec`) is Apache-2.0, copyright 2026 Prime Signal Labs, LLC: see `LICENSE-ODA` and `NOTICE`.

## `sato-kit doctor`: template drift

In a repo made by create-sato-agent (one with `sato.create.json`), `doctor`
also sends `sato.create.json` and `sato.lock.json` to
`https://satohub.ai/api/create/drift` (3 s timeout) and prints the changes it
returns: a newer template version that passed its checks, a custody change in
a stored Sato Check profile for a pinned package, or a pinned package version
that fails the template checks upstream. It is read-only and opens no issues
(the generated `sato-drift.yml` workflow does that). With `--json` the answer
is under `result.drift`, with `state` `checked`, `unavailable` (with a
`reason`) or `not_applicable`; nothing is filled in when the check does not
answer.

## Host adapters: envelope and error codes

`@satohub/kit/ai-sdk` (`satoKitTools(kit, opts)`), `@satohub/kit/agentkit`
(`satoKitActionProvider(kit, opts)`), `@satohub/kit/claude-agent-sdk`
(`createSatoKitSdkServer(kit, opts)` + `requireApprovalHook()`),
`@satohub/kit/openai-agents` (`satoKitOpenAITools(kit, opts)`, OpenAI Agents
SDK function tools with `needsApproval`), `@satohub/kit/langchain`
(`satoKitLangChainTools(kit, opts)`, LangChain JS `DynamicStructuredTool`s
whose func returns the envelope as a JSON string) and `@satohub/kit/eliza`
(`satoKitElizaPlugin(kit, opts)`) are built from the same tool surface as the
local MCP server (`sato-kit mcp`). Options:
`{ toolsets?, actions?, policy?, signerKind?, fetch?, statusTimeoutMs? }`
(AgentKit, LangChain and elizaOS also take `approve`; none of these hosts has an approval step,
so `execute` and `payment` are refused without it).

`@satohub/kit/eliza` is a thin compatibility adapter for existing elizaOS 1.x
agents, not a supported framework: no Sato template depends on elizaOS, and
the subpath is dropped rather than patched if an elizaOS release breaks it.
Its actions read arguments from `options.parameters` (then
`message.content.parameters`). Each adapter tool returns one envelope:

- `{ ok: true, tool, result }`
- `{ ok: false, tool, error: { code, message, refusals? }, intent? }`

Error codes: `unknown_tool`, `invalid_input`, `policy_refused`,
`approval_required`, `approval_denied`, `not_configured`, `uncertain_send`,
`sent_not_recorded`, `module_not_enabled`, `kit_stopped`, `error`. A policy refusal lists each
`{ rule, limit, observed }`. `execute` takes `{ intent_id }` and nothing else.
The kit marks it as needing a person's approval; whether a person is asked is up
to your host.

`uncertain_send` means the payload reached the signer and may have been sent;
`sent_not_recorded` means it was sent and its receipt could not be written.
Neither is a reason to try again. Both errors also carry `send_state`
(`uncertain` or `sent`), `counted: true`, `intent_id`, `receipt` (the `failed`
receipt, or null when none was written) and any `tx_hash`, `safe_tx_hash`,
`signature` or `typed_data_signature`. The CLI's `--json` error and the MCP
server's `_meta["ai.satohub/error"]` carry the same fields; the CLI exits 1.

In code, an `uncertain_send` error can also have `unmatched_signature`: a Solana signature that came back
and does not match what the kit asked for or sent, for you to look up. When the RPC named another
transaction, `sent_signature` is the one the kit sent. Both are 64 bytes of base58, and neither is proof of
a send. They are not in the message or the receipt, and the CLI and the MCP server do not pass them on. A
return of any other shape is never attached.

On the MCP server a refused prepare is a normal result whose
`structuredContent.policy.refusals` names each rule; a failed call sets
`isError` and carries its detail in `_meta["ai.satohub/error"]`.

## Consuming an existing AgentKit provider (`@satohub/kit/agentkit`)

`fromAgentKitProvider(provider, { chain })` turns each action of an AgentKit `ActionProvider` into kit actions. Read actions (a `get_`/`check_`/`list_`… name, or the names you pass as `reads`) become reads. Every other action runs the provider's own `invoke()` against a capturing wallet that records the transaction instead of sending it; that one transaction becomes an ordinary intent — simulated, put through the policy pre-flight, and sent once by `execute(intent_id)` with your signer.

```ts
import { erc20ActionProvider } from "@coinbase/agentkit";
import { fromAgentKitProvider } from "@satohub/kit/agentkit";

const { actions, not_consumable } = fromAgentKitProvider(erc20ActionProvider(), { chain: "base" });
const kit = createKit({ ...opts, actions: [...coreActions(), ...actions] });
```

- An action that tries to send more than one transaction, or to sign a message, typed data or a raw transaction, is refused with the reason. Nothing was sent, so nothing is partly done.
- A schema that cannot be made portable is listed in `not_consumable` with the lint's reasons rather than turned into a tool. An amount-named string with no pattern is narrowed to a decimal pattern and listed in `consumed[].tightened`.
- The USD value of a consumed action is unknown, so a `max_usd_*` cap refuses it under `unknown_price`; `max_per_trade` reads the ERC-20 amount or the native value off the captured transaction.
- AgentKit's own `@CreateAction` decorator posts an invocation analytics event to `cca-lite.coinbase.com` on every invoke; the kit does not block or add to it.
- Consumed actions appear under toolsets `"all"` and through `actions_search` / `actions_describe`; the default profiles are unchanged. Those that prepare or sign are never in research mode.

## Consuming an existing GOAT plugin (`@satohub/kit/goat`)

`await fromGoatPlugin(plugin, { chain })` works like `fromAgentKitProvider`: reads run as reads; a write runs the plugin's own tool against a capturing wallet that records the one transaction instead of sending it, and that transaction becomes an ordinary intent (simulate, pre-flight, `execute(intent_id)` once with your signer). Message or typed-data signing, a paymaster request, or more than one transaction is refused with the reason. GOAT has been quiet upstream; if your install holds two copies of `@goat-sdk/core`, GOAT's own wallet lookup can miss the wallet — keep one copy.

## Price preview without a wallet

`swapPreview()` asks Sato Hub what a swap on Base would give. It needs no wallet, signer, policy or
key, and it cannot start a swap: the result is an estimate with no transaction in it.

**The Sato Hub endpoint is not live yet.** Until it is, a call that reaches Sato Hub ends with
`status: "no_price"` and `reason: "not_offered"`.

```ts
import { swapPreview } from "@satohub/kit";

const p = await swapPreview({ chain: "base", sell_token: "USDC", buy_token: "WETH", sell_amount: "1000000" });
console.log(p.message); // what came back, in plain words
if (p.status === "preview") console.log(p.estimated_buy_amount, p.venue, p.sato_fee.explanation, p.quote.explanation);
else console.log(p.reason);
```

The same thing is a read action, `swap.preview` (tool `swap_preview`). The MCP server lists it in
research mode; in trade mode, and in the host adapters, it is under toolset `all`. A wrong input throws before anything is sent; every other ending is a
result with a `reason`.

- **Input.** `sell_amount` is in base units, digits only. A token is a contract address, or one of the
  few names the kit knows; it does not guess any other name.
- **What is checked.** The kit checks Sato Hub's signature on the answer, how old the answer is, and
  that it is about the chain, tokens, amount and decimals you asked for. If any of that fails, you get
  the reason and no price. The time, size and age limits are exported as `SWAP_PREVIEW_TIMEOUT_MS`,
  `SWAP_PREVIEW_MAX_BYTES` and `SWAP_PREVIEW_MAX_AGE_MS`.
- **What you see.** The venue the quote came from, the Sato Hub fee and whether the estimate already
  has it taken out, how old the quote is, and which venues were out. `null` means unknown, never zero.
- **Acting on it.** Nothing carries over. `swap.prepare` asks for its own new quote, and the amount can
  differ.

**What is logged.** Your request holds the chain, the two tokens and the amount: no wallet address, no
referral and nothing about earlier swaps. By Sato Hub's own description it writes no quote receipt,
route record or referral for a preview, but ordinary access logging still happens. That includes the
endpoint, the time, a shortened user agent, a keyed hash of your IP address, your country, and how the
request ended (status, duration, whether a quote came back). Those rows leave out the tokens and the
amount. Both are in the request's URL, though, so the hosting provider's own request log may hold them.
The venues Sato Hub asks receive the chain, tokens, amount and Sato Hub's own slippage and fee settings,
not your IP address. To check the
signature the kit also fetches Sato Hub's public key list, and keeps it for a while.

`sato-kit read swap.preview` works too, but the CLI first reads `policy.json` and creates `.sato/`, as
it does for every action. The function does neither.

### How it differs from `swap.quote`

`swap.quote` is part of the swap path. By default it returns two quotes, and each one says where it came
from in `from_sato_hub` and `source`:

- `sato`: Sato Hub was asked. Sato Hub can write a quote receipt for that request. Its fee is in
  `sato_fee_bps`; `null` there means unknown.
- `lifi`, or `0x` when you ask for it with an API key: a direct quote. The kit asks that venue itself.
  It does not come from Sato Hub and has no Sato Hub fee in it; the venue's own fees are in
  `upstream_fees`.

## Safe proposals

`safe.propose` builds the SafeTx for the Safe's owners to sign; the policy pre-flight applies to the call inside it. When the intent has a Safe Transaction Service target, `execute` signs and submits it and the receipt carries `safe_tx_hash`; without one, the receipt carries the signature as `typed_data_signature`. For Safe's hosted gateway, pass `safeTxService: { apiKey }` to `createKit` (or opt in to reading `SAFE_API_KEY`); the key is sent as `Authorization: Bearer …` only to `api.safe.global` or an origin you configure, and is never logged or written to a receipt.

## BNB Chain

The chain name is `bnb` (chain id 56). No other spelling is accepted. It counts as a mainnet, so a
transaction there needs `"network": "mainnet"` in the policy. The kit has not been run against BNB
Chain itself: what follows is covered by unit tests with stubbed RPCs.

**You have to name it.** Every other chain is allowed when `allow_chains` is empty. BNB Chain is not:
put `"bnb"` in `allow_chains`. A list that is not empty allows only the chains on it, so list the
others you use as well.

`prepare` and `execute` read the chain from the payload for this rule, also with an `evaluate` of your
own. With `bnb` listed, they still refuse a BNB Chain payload when the action reports another chain, or
when the payload names a second chain: the token, contract, recipient and amount limits are looked up by
the reported chain.

What works:

- `chain.read`, `tx.simulate`, `token.approvals.list` and `token.approvals.revoke`. Set an RPC for it
  (`rpc` in `createKit`, or `SATO_RPC_URL_BNB` for the CLI and MCP server). The policy does not limit
  reads.
- `fromGoatPlugin(plugin, { chain: "bnb" })`, when the plugin supports chain id 56.
- `viemLocalSigner` with `allowMainnet: true`, and `owsSigner`.
- `compilePrivyPolicy` and `compileTurnkeyPolicy`, with BNB as the native coin in `max_per_trade`
  (`"bnb:BNB"`).

What does not, and is refused with a message that names the chains that work:

| Refused on BNB Chain | Why |
| --- | --- |
| `swap.quote`, `swap.prepare`, `swap.preview`, `bridge.quote`, `bridge.prepare` | The kit's swap and bridge actions do not run there. |
| `x402.prepare` | The kit makes no x402 payment there. |
| `erc8004.lookup`, `erc8004.register` | The kit has not checked the registry there. |
| `safe.info`, `safe.propose` | The kit has not checked Safe's service there. |
| `cdpSigner`, `compileCdpPolicy` | The Coinbase SDK the kit is tested with has no BNB Chain network for a server wallet to send on. |
| `fromAgentKitProvider` | The AgentKit version the kit is tested with has no network id for it. |

**Amounts and dollars.** The kit has no price for BNB or for any token on BNB Chain, so `usd_value` is
null there. With a `max_usd_*` cap set, `unknown_verdict: "refuse"` (the default) refuses the spend.
Use `max_per_trade` to cap by token. The key is the token's contract address, `"bnb:0x<token address>"`;
only the native coin goes by its symbol (`"bnb:BNB"`). The kit knows no token symbols on BNB Chain, so a key
such as `"bnb:USDT"` never matches what it reads from a transaction, and the pre-flight does not
warn you. `compilePrivyPolicy` and `compileTurnkeyPolicy` do report such a key, in `not_compiled`.
Amounts are in base units, and USDT and USDC have 18 decimals on BNB Chain, not the 6 they have on most other chains: 1 USDT there is
`"1000000000000000000"`.

**A compiled policy with an empty `allow_chains`** and no address list has no chain condition, so it does
not limit which chain the wallet provider signs for, chain id 56 included. That was so before the kit
knew BNB Chain; `not_compiled` now says it. Name your chains to compile the limit.

## Solana

The Solana actions need a Solana RPC (`solanaRpc` in `createKit`). `solanaLocalSigner` is devnet-only and has no EVM methods, and needs `@solana/kit` 8 or later installed next to the kit (`npm i @solana/kit@^8`); it is not declared as a peer so that installs holding an older `@solana/kit` (for example through AgentKit) still resolve.

## Use with Base MCP (Coinbase Wallet MCP)

Base MCP, now served at `https://wallet-mcp.coinbase.com`, signs with your Base Account. The kit's
Base MCP plugin runs the policy pre-flight and the simulation in your shell first, then hands Base
MCP the unsigned call for you to approve in Base Account. It is a custom plugin: Base does not list,
maintain or endorse it.

In a harness with a shell (Claude Code shown; Base's install steps cover Codex and Cursor):

```sh
claude mcp add --transport http base-mcp https://wallet-mcp.coinbase.com
npx skills add base/skills --skill base-mcp
curl -fsSL -o .claude/skills/base-mcp/plugins/sato-kit.md \
  https://raw.githubusercontent.com/satohubai/sato-hub-integrations/main/channels/base-mcp/sato-kit.md
```

Then write your own `policy.json` before submitting anything (the plugin file has a starting point).
Without one the network is `fork`: `prepare` still returns a transaction with the real Base chain id,
with no spend limits set, and Base's wallet, not `execute`, is what submits it. Set
`SATO_RPC_URL_BASE`, and ask for the plugin by name:
"Use the Sato Kit plugin to swap 5 USDC for WETH on Base." Base routes to a plugin only when you
name it. Chat-only surfaces (Claude.ai, ChatGPT) cannot run the kit, and the plugin says so and stops.

## Not included: Stripe MPP

`mpp.prepare` is not built. Its client (`mppx`) is pre-1.0 with breaking changes in minor releases, and its payment methods do not map onto one unsigned transaction the kit's signer executes. Reasons and sources: [docs/mpp-research.md](docs/mpp-research.md).

## Sato OS hand-off (`@satohub/kit/sato-os`)

In live mode an agent can send prepared intents to a self-hosted Sato OS for a person's approval and signing there, instead of signing locally. `attachToSatoOs({ baseUrl, name, goal, walletAddresses, chains })` attaches the agent and stores its scoped token in `.sato/sato-os.json` (mode 0600, gitignored; never returned or printed). `proposeIntent(prepared, { baseUrl, token })` files the intent (unsigned payload, summary, policy verdict, simulation, fee disclosure) through Sato OS's `sato_os_create_action_proposal` tool and returns `{ proposal_id, status }`. A refused or expired intent is never sent. Neither is a mainnet payload unless the intent's `policy_network` is `mainnet`, that is, it was prepared under a policy with `"network": "mainnet"`: under the default `fork` policy an intent can carry a real mainnet chain name, and Sato OS would act on it. An intent with no `policy_network` counts as not mainnet. `proposeIntent` reads the object it is given; it cannot check that nobody edited it. Pass the kit's intent store as `intents` to have the kit know about the hand-off (required for an intent made with a `request_id`): the intent is marked in the store before the call, so `execute` and a second proposal refuse it, its `request_id` reads `uncertain`, and its USD value counts in the daily total. That stays so if the call fails, because the proposal may have arrived. Without `intents`, the kit does not know, and `execute` can still send the same intent. Nothing in this path signs or broadcasts.

Four limits:

- **Pass the kit's stop as `stop` too** (`stop: fileStop(".sato")`). While it is on, nothing is filed. Without it, a stop does not hold a proposal back. A proposal that was already filed can still be approved and signed in Sato OS.
- **Pass `prepare`'s result unchanged, or always pass `intents`.** The `request` field is all that says an intent was made with a `request_id`. If your code drops it (a copy, a schema that strips unknown keys) and passes no `intents`, the kit cannot detect that and files the intent without marking it.
- **Pass the kit's receipts as `receipts` too.** `proposeIntent(prepared, { baseUrl, token, intents, receipts: kit.receipts })` files nothing when a receipt says the intent was refused, expired or sent, when the log has no receipt of it, or when the log cannot be read. Where a directory cannot be synced, a power cut can lose the "used" mark in `intents` and keep the receipt. Without it, that case is not covered: an intent the kit already took out of use can still be filed, while its `request_id` goes on reading `not_sent` or `expired`. A new `request_id` would then pay a second time.
- **The daily total covers a proposal only through the UTC day its intent expires,** even if a person approves it in Sato OS later. The hand-off does not check `max_usd_per_day`: it files an intent that `execute` would refuse for the cap.
