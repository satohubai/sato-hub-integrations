# Changelog — @satohub/kit

## 0.2.0 (2026-12-26)

- **New: `@satohub/kit/bridge`, tools that drive an installed `sato-agent`.** A framework agent can use the
  command-line kit's wallet, limits and history. Read tools come by default; tools that spend have to be asked for.
  Each adapter has one function that takes them (`bridgeAiTools`, `createBridgeSdkServer`, `bridgeOpenAITools`,
  `bridgeLangChainTools`, `bridgeElizaPlugin`, `bridgeActionProvider`, `bridgeGoatPlugin`). The library's own actions
  are unchanged. It needs a `sato-agent` release newer than 0.6.7. See `docs/bridge.md`.
- **A `max_per_trade` cap now holds however the asset is spelled (fix).** The kit compared the text of the cap with
  the text the action reported. If the two spelled one asset differently, the cap was not read, so the caller's
  spelling could decide whether your cap applied. These trades went through before and are now refused when they are
  over your cap:
  - **An EVM chain's own coin.** With a cap on `base:ETH`, a swap or bridge that named ETH as `0xeeee…eeee` or as the
    zero address. The same for a cap written as one of those addresses, and for BNB.
  - **POL.** With a cap on `polygon:MATIC`, a trade reported as `POL` or as one of those two addresses, and the reverse. Polygon's contract for its own coin,
    `0x0000000000000000000000000000000000001010`, counts as POL too.
  - **SOL.** With a cap on `solana:SOL`, swaps of SOL. With a cap on the wrapped SOL mint, transfers of SOL.
  - **Tokens the kit has an address for.** With a cap on `base:USDC`, a trade that named USDC by its address, and the
    reverse. The README lists these tokens, under "Honest limits". A symbol that is not in that list still covers only an
    action that reports the same symbol, so write a token's address.
  - **A chain reported by an id.** With a cap on `base:ETH`, an action of your own that reported the chain as
    `eip155:8453` or `8453`, with a payload for Base. The kit took these for Base when it checked the payload, but not
    when it looked up the cap. The same for every chain the kit knows, Solana's network ids included.

  When several caps name one asset, the smallest applies, and a malformed one refuses the trade. ETH and WETH stay two
  assets. Unchanged: `allow_tokens` still wants the spelling the action reports, and an intent, a receipt and a
  summary show the token as they did.
- **Policies compiled for Privy, Turnkey and Coinbase follow the same rule (fix).** A cap on the coin written as an
  address now limits the native value. In Privy and Turnkey policies, a cap on a symbol the kit has an address for is
  now a deny rule on that token; before, it was listed in `not_compiled`. Compile and upload the policy again to get
  this. The Privy note that said its address check is case-sensitive is gone: for `ethereum_transaction.to`, Privy's
  documentation says a checksummed and a lowercase address are interchangeable. We did not test that against Privy.
- **Privy rule names fit Privy's limit of 50 characters (fix).** A cap on a token on `base-sepolia`, `arbitrum-sepolia`
  or `optimism-sepolia` got a longer name. Every cap rule now has the chain id in its name, as in
  `sato-cap-84532-036cbd53-eth_signTransaction`, and two tokens whose addresses start alike get different names.
- **A key written twice in `policy.json` is refused (fix).** `{"base:USDC": "5", "base:USDC": "500"}` was read as 500.
  `sato-kit` and its MCP server now stop with an error, wherever in the file the key is. The error names a key of up to
  24 plain characters. It does not repeat any other key, because that could be a URL with a secret in it.
- **An empty `allow_chains` leaves out BNB Chain however it is spelled (fix).** The kit's pre-flight check missed it
  when an action reported the chain as `bsc`, `56` or `eip155:56`. The kit itself already refused a payload for BNB
  Chain there; code that calls `evaluatePreflight` on its own now gets the refusal too.
- **`swap.prepare` and `bridge.prepare` refuse another chain's coin (fix).** They took `ETH` on Polygon, and `POL` or
  `MATIC` elsewhere, as the chain's own coin, so a cap could not tell what was sold. They now refuse these before they
  ask a venue. Name the coin by the chain's own symbol, or by the zero address or `0xeeee…eeee`.
- **A policy file that parsed before can now be refused (fix).** `parsePolicyFile` let through limits that could
  never apply, so you could believe in a cap you did not have. It now refuses them and names the field and the
  entry. `sato-kit` and its MCP server read `policy.json` with it, so they stop with that error until you correct
  the file. Refused now, and accepted before:
  - **A chain name this version does not know,** in `max_per_trade`, `allow_chains`, `allow_tokens`,
    `allow_contracts` or `allow_recipients`. `max_per_trade: {"basee:ETH": "5"}` parsed, and trades of ETH on Base
    had no such cap. In the four `allow_*` lists such an entry allowed nothing, which limits too much rather than
    too little, but the error now says why. The error lists the names that are known. `bsc` is not one: BNB Chain
    is `bnb`. If an action of your own reports a chain outside that list, a policy file can no longer name it; a
    policy you build in code can.
  - **Two `max_per_trade` keys that differ only in upper and lower case,** such as `base:USDC` and `base:usdc`. The
    kit compares tokens without case, so both name one token, and the larger cap could be the one that counted.
    This goes for Solana mints as well: two mints that differ only in case cannot both be capped in one file.
  - **A `max_per_trade` built in code that does not list every cap it holds:** a `Map`, a class, inherited, hidden
    or symbol keys. Those caps were left out without an error. A file on disk cannot hold any of these.

  Every other policy file gives the same policy as before.
- **One token capped twice in a policy built in code: the smallest cap counts (fix).** The kit's own check took the
  first spelling in sort order, whatever its amount. A malformed amount under any of the spellings refuses.
  `compilePrivyPolicy` and `compileTurnkeyPolicy` now make one deny rule for such a token, with the smallest cap.
  They made one for each spelling, which denied the same transfers.
- **Two more texts are cleaned (fix).** An intent that an earlier version made under a malformed policy `network` came
  back with that text when its `request_id` was used again; it now comes back without `policy_network`. And the error
  for an x402 payment that `execute` does not pay repeated the payload's network and scheme as they were; URLs and
  long hex values are now taken out.
- **A policy with a missing cap is refused, not read as "no cap" (fix).** This concerns only a policy object you
  build yourself: one read with `parsePolicyFile` has every field, and nothing here changes for it. When
  `max_usd_per_trade`, `max_usd_per_day` or `max_slippage_bps` was missing, `NaN`, `Infinity` or a text that is no
  number, the kit's own check compared the trade with it and always found it within the limit. Now a cap that is
  neither `null` (no cap) nor a number of 0 or more is refused under `unknown_verdict`, whatever the policy's
  `unknown_verdict` setting is, and the refusal names the field. The same goes for:
  - `allow_*` lists that are not arrays. An empty text was read as "any", and a `Set` in `allow_tokens` was skipped.
    So is an array that holds something beside its entries, has a gap, or has an entry that is not a text.
  - `max_per_trade`: something other than a plain object, a key that is not `<chain>:<token>` and so never matched
    a trade, or an amount that is not base units as a decimal text.
  - `max_per_trade` that holds caps it does not list: inherited from another object (`Object.create(defaults)`,
    `{ __proto__: defaults }`), held by a `Map` or a class, hidden (not enumerable) or under a symbol. Those caps
    were ignored. To build on defaults, copy them: `{ ...defaults, "base:USDC": "5" }`.
  - `intent_ttl_s` that is not a number: an intent prepared earlier never ran out. With it missing, `prepare` now
    throws the refusal, where it used to throw "Invalid time value".
  - **Now refused, and worked before:** a cap written as a text (`"50"`), an amount in `max_per_trade` in hex
    or with spaces, a list of a class of your own that extends `Array`, and a list or `max_per_trade` object made
    in another realm (`node:vm`, a browser frame).
  - **0.1.1 has this fault too.** There, give every field, or read the policy with `parsePolicyFile`.
- **The policy compilers stop at a field that is missing or malformed (fix).** This too concerns only a policy
  object you build yourself. `compileCdpPolicy`, `compilePrivyPolicy` and `compileTurnkeyPolicy` could turn such a
  field into a document that allows more than the policy says: `allow_contracts: ""` gave no address list, and a
  `Map` in `max_per_trade` gave no cap. Now they throw a `PolicyFieldError` before they compile anything. Its
  `faults` list every bad field, with what stands there and what is needed. All fields count, also those a provider
  cannot express, and every amount in `max_per_trade`. **Compile again** if you made a document from a policy you
  built yourself.
- **`status` no longer shows a missing cap as no cap (fix).** With a field that it shows missing or malformed, it
  now gives the same error instead of an answer. So it does with a malformed `max_per_trade`, which it does not show.
- **`x402_prepare` refuses by name a policy list that is not a list.** It used to throw a `TypeError`, or read an
  empty text as "any" until the kit's own check refused it. It now refuses before it asks the seller. The same
  rules for a list apply as in the kit's own check.
- **A malformed `network` in the policy is no longer repeated (fix).** Refusals, errors and prepared intents gave
  its text as it was, so a URL put there by mistake reached the model. They now say only that it is not one of
  `fork`, `testnet` and `mainnet`, and the intent has no `policy_network`. Mainnet was refused under such a policy
  before, and still is.
- **What a seller wrote is cleaned in the refusals of `x402_prepare` (fix).** When no offer fits, the refusals quote
  the seller's terms, and the model reads them. URLs and long hex values are now taken out, as in every other
  refusal.
- **An `evaluate` that returns a promise no longer ends the process (fix).** The kit refuses a promise, but left it
  unhandled: when it rejected later, Node ended the process and printed the raw error. The call still throws, and
  signs nothing. A promise in the `rule`, `limit`, `observed` or `message` of a refusal ended the process the same
  way, and no longer does. The refusal stands.
- **The texts of your `evaluate`'s refusals are cleaned (fix).** The adapters and the MCP server give refusals to
  the model as they are. URLs and long hex values are now taken out of `limit`, `observed` and `message`.
  `rule`, addresses and plain amounts stay as given. Fields other than these four are dropped.
- **What your own `simulate` or `simulateSolana` returns is cleaned (fix).** The refusal for a failed simulation, the
  prepared intent's `simulation` and the receipt all carried its error as it was. URLs and long hex values are now
  taken out of its texts once, when the kit receives it. The kit keeps `ok`, `method`, `block`, `gas_estimate`,
  `error` and `as_of`, and drops every other field. Only `ok: true` counts as a success. Intents and receipts
  stored by an earlier version stay as they are.
- **`viem` 2.40.0 is now the minimum (peer range).** It was `^2`. The kit takes your RPC address out of an error by
  the `url` that viem puts on its request errors, and viem added that in 2.40.0.
- **A policy check of your own that says no with an empty list is now a refusal (fix).** This concerns only a kit
  with its own `evaluate` (`createKit({ evaluate })`). When it returned `ok: false` with an empty `refusals`
  list, the kit read only the list and went on as if it had said yes. Now any answer without `ok: true` and with
  an empty list is refused at `prepare`, at `execute` and when a payment is asked for again, under the rule
  `unknown_verdict`. So is an entry in the list that is not an object with a `rule`. An answer whose `refusals`
  is not an array throws, and that call signs nothing. The kit's own check always gives its reasons, so nothing
  changes for it.
  - **One "no" is still allowed:** for x402 payments and typed data, `ok: false` with only `simulation_required`
    or `simulation_failed` in the list. The kit's own check answers this way for an x402 payment it has nothing
    else against, and the kit cannot tell the two apart. To refuse one, list a refusal under another rule.
  - **0.1.1 has this fault too.** There, `prepare` reads only the list, and `execute` does not call `evaluate` at
    all: it goes by the verdict stored at `prepare`. With 0.1.1, whenever you return `ok: false`, put a refusal in
    the list, under a rule other than the two simulation rules.
  - When your `evaluate` throws or gives no list while a payment is asked for again, the error now says that the
    resource was not asked for and where the payment stands. The first error is its `cause`.
- **Ask what happened to an intent (additive).** `kit.outcome(intent_id)` and `sato-kit outcome --intent <id>` link
  what is stored about it: what was asked, the venue, the policy's decision at `prepare` and at `execute` (rule
  names only), the simulation, the attempts and the ids to look up. `signed`, `sent`, `confirmed` and
  `delivered` are separate, each `yes`, `no` or `unknown`. It reads files only.
  - `execute` now leaves one line in `.sato/intents/steps/` with what nothing kept before: a refusal at
    `execute`, and when the payload went to the signer and came back. It is written after the send. If it cannot
    be written, the send, its result and the daily total do not change.
  - A cut, edited or missing line reads `unknown`. Receipts keep their format, and those of 0.1.x still read.
    What it cannot notice is in the README: a mark lost in a power cut on some disks, and a recomputed chain.
  - `confirmed` says `yes` only with the transaction that settled an x402 payment. `payment.settled` also says
    `yes` when the authorization only shows as used, which a cancellation can cause too.
  - An intent for a swap or a bridge through Sato Hub keeps the id of the Hub's own receipt, when it gave one
    (`params.hub_receipt_id`).
  - No new tool. A custom store can add `addStep` and `getSteps` to keep the lines.
- **`execute` pays an x402 intent (new; it moves money).** Before, it refused to. It pays the `exact` scheme with
  EIP-3009 `transferWithAuthorization` on the EVM chains `x402.prepare` knows, in x402 v1 and v2. Solana, Permit2
  and other schemes are still refused, with a message that names what works.
  - Just before signing it asks the seller for the terms again, and signs nothing if they changed. The
    authorization ends when the seller's `maxTimeoutSeconds` is over, and after 300 seconds at the latest.
  - One intent, or one `request_id`, gets one authorization, written to the intent store before the signer is
    asked. A lost answer, a crash, a second process or a repeated call never makes a second one.
  - The result has `payment`, with four separate facts: `signed`, `sent`, `settled` and `delivered`. Each is
    `yes`, `no` or `unknown`. The seller's settlement header is shown as `seller_claim`; only a chain read makes
    `settled` say `yes`.
  - When it is not known whether the payment went through, `execute` throws `UncertainSendError` (with `payment`)
    and the USD stays counted. It is freed only when the chain shows that the authorization is unused at a
    finalized block later than its end. An authorization on record keeps the USD counted also when the mark that
    the intent was used is lost, or a receipt says `refused` and the record does not say that nothing was signed.
    A payment record that cannot be read counts too, unless the intent can be read and is no x402 payment.
  - New: `kit.payment(intent_id, { ask_again })`, `sato-kit payment --intent <id> [--ask-again if-settled|always]`,
    and a tool, `payment`, with `intent_id` and `ask_again`, offered with `x402_prepare` only. They say where a
    payment stands and can ask the seller for the resource again with the same authorization. They sign nothing.
    The tool is not read-only: it writes what the chain shows to the payment record, can free counted USD, and
    with `ask_again` sends the signed payment again. The kit marks it as needing a person's approval, as it does
    `execute`; whether a person is asked is up to the host.
  - A resource that came is handed over also when the store or the receipt log breaks after it. The kit does not
    keep its body.
  - `prepare` takes a `request_id` for an x402 payment.
  - The signed authorization is kept in `.sato/intents/x402/` with mode 0600. Whoever has it can settle that one
    payment until it ends. A custom store needs the new optional `claimPayment`, `addPayment` and `getPayment`,
    plus `consumed`; without them `execute` refuses an x402 payment.
  - An agent that could prepare x402 payments with an earlier version can now also pay them. To keep it from
    that, leave `payments` out of `SATO_MODULES`. See "Paying an x402 resource" in the README.
- **Describe an action from an outside author (additive). It does not run.** `@satohub/kit/outside` has the
  `sato.outside-action/v1` descriptor, its validator, a catalog that lists and describes entries, and a check of
  a result you bring against a descriptor's fixtures. `sato-kit outside <file.json> [<id>]` shows what a file
  states. Give a kit the catalog (`createKit({ outside })`, or `SATO_OUTSIDE_ACTIONS` for the CLI and the MCP
  server) and it refuses each entry by name with `OutsideActionError` (code `outside_action_not_run`). A
  stored intent whose action id is listed is refused at `execute`, and its payment is not asked for again. No
  setting runs outside code. See `docs/outside-actions.md`.
- **Stop a project's kit with one command (additive).** `sato-kit stop` writes `.sato/stop.json`. Every process
  that uses that folder with this version then refuses to prepare and execute, also an intent prepared and
  approved before, with `KitStoppedError` (code `kit_stopped`). The kit reads the file again as the last step
  before it calls the signer, and before it sends what was signed. Reads, quotes, `status`, `doctor` and
  receipts keep working, and an uncertain send stays uncertain and counted. A stop file that is damaged or
  cannot be read counts as stopped. `sato-kit resume` ends it; no tool does, but the CLI cannot tell who types
  it. A user who cannot look into `.sato/` gets `stop_failed` or `stop_not_ended`, not a false "done". When
  `resume` removed the file and could not sync the folder, it says that the stop has ended and may come back
  after a power cut. What was already handed to a signer or sent cannot be called back. **0.1.1 ignores the file.** A kit
  built with `createKit` has a stop only if you pass one: `stop: fileStop(".sato")`. `proposeIntent` takes the
  same option. New exports: `fileStop`, `readStop`, `setStop`, `STOP_FILE`, `KitStoppedError`,
  `stopErrorDetails`. See "Stopping the kit" in the README.
- **An intent that expires before it reaches the signer is not signed (stricter).** `execute` read the expiry
  once, at the start. It now reads it again just before the signer, and with `humanApprove` after the person's
  yes. An approval given after the intent expired is refused, with nothing signed and the USD released; before,
  it was signed. Raise `intent_ttl_s` if your approvals take longer.
- **Load only the modules you choose (additive).** `research`, `trading`, `payments`, `identity` and
  `automation` (nothing to run yet). Set `SATO_MODULES`, pass `--modules` to a command, or give
  `createKit` / `loadKitFromEnv` a `modules` list. Research is always included. The kit refuses an action
  of any other module at `read`, `prepare`, `describe` and `execute`, also for an intent prepared earlier
  with more modules, with `ModuleNotEnabledError` (code `module_not_enabled`). `safe.propose` needs
  `trading`, `payments` and `identity` together, because the call inside a proposal can be any of them.
  `bridge.prepare` needs `trading`, and `payments` as well when its `to_address` is not its `from_address`,
  because that bridge pays another address. With no list nothing changes.
  - A list without `payments` also refuses a `bridge.prepare` or `swap.prepare` intent at `execute` when the
    signer states no account and its `address()` gives none: the kit cannot tell whose account it pays.
    Nothing is signed, a `refused` receipt is written and the USD is released. `viemLocalSigner`, `owsSigner`
    and `cdpSigner` state their account, so nothing changes for them.
  - `SATO_MODULES` is the setting that holds every command but `stop` and `resume`. `--modules` holds only
    the command it is given to and can only name fewer: with `SATO_MODULES` unset, `execute` without it runs
    any prepared intent.
  - An action of your own states its `module`; once a list is chosen, one that states none is refused, and
    that includes every action from `fromGoatPlugin` and `fromAgentKitProvider`.
  - This does not stop code in the same process, or an agent that can change the configuration or start the
    CLI itself, and `proposeIntent` is not held to the list. See "Modules" in the README.
- **The CLI and the MCP server load signer, Safe, intent and receipt code only when something can be
  prepared (additive).** With research alone they load none of it. `--mode research` with no list still
  loads the code of its Safe lookup, and no signer or intent code. The new entry point
  `@satohub/kit/research` gives the same to library users; the root entry still loads everything.
  `loadKitFromEnv({ mode: "research" })` now gives a kit whose `receipts.append` throws, where it kept
  receipts in memory before. Its `receipts.durable` is `false`, as before.
- **MCP clients no longer report a completed send as an error (fix, additive).** The output schema of
  `execute` required `tx_hash` to be a 32-byte hash. The receipt of a Solana transaction, a signed message or
  a Safe proposal has `tx_hash: null`. An MCP client that checks results against the schema, as the official
  SDK client does once it has listed the tools, threw "Structured content does not match the tool's output
  schema" although the transaction was sent. An agent that sees that error may prepare the payment again and
  pay twice. **0.1.1 has the same schema.** On 0.1.1, after such an error, read the receipt log or the chain
  before you retry. A send on a chain the kit has no name for, from an action of your own, had the same
  problem with `chain`. The schema now takes every receipt the kit writes and describes `signature`,
  `safe_tx_hash` and `typed_data_signature`; `chain` is on the receipt as before and named in the schema's
  description. Every result that matched before still matches.
- **`chain_read` answers `result: null` for a function that returns nothing (fix).** `result` was missing,
  and the output schema requires it, so the same clients threw.
- **Signers state what they are (additive).** `describeSigner(signer)` returns the network families a
  signer serves, its account and operations in each, who submits, what is enforced outside your process,
  what the signer's own code checks, and whether a person approves each action. The built-in signers
  state all of it: Coinbase enforces the policies registered with it, and nothing if there are none; the
  local keys and OWS enforce nothing outside your process. OWS does check the policy of the API key in
  use, and it does so in your process, so that is listed under `checks`. A signer of your own can state its
  facts in `signerDescription`. Without one they read "not stated", and the checks below still apply. New
  types: `SignerDescription`, `SolanaSigner`, `AnySigner`.
- **`solanaLocalSigner` has no EVM methods (changes a type).** `address`, `sendTransaction` and
  `signTypedData` only threw, and are gone. Its type is `SolanaSigner`; type a variable that can hold
  either kind as `AnySigner`. In an action, `ctx.signer` is set only when the signer has an EVM account,
  and `ctx.configuredSigner` is the signer you passed. `Signer` itself is unchanged for a signer you wrote.
- **`solanaLocalSigner` without `rpc` is refused before the intent is reserved,** also when `createKit` has
  a `solanaRpc`. 0.1.1 refused it inside the signer, after the intent was used. Pass `rpc` to
  `solanaLocalSigner`: it then sends, after it has checked the devnet genesis.
- **`execute` checks the signer against the payload (stricter).** Refused before the intent is reserved,
  so it stays unused: a signer that does not serve the payload's family or operation. The error names the
  signer and what it supports. Refused before the signer is called, with the USD released: a transaction
  whose `from` is not the signer's account, and a Solana transaction whose `fee_payer` is not the signer's
  stated account or not the fee payer inside its bytes, and a Solana transaction the kit is to send and
  cannot read (it reads legacy and v0). If your signer's `address()` gives an owner key while `from` is a
  contract account, return the contract account's address instead.
- **A signer, an approval callback and a hook get copies of the payload (stricter).** `execute` compares
  what came back with its own copy, so a signer that edits the payload in place (a refreshed blockhash, for
  example) can no longer have the edited one sent and recorded. An edit in the `humanApprove` callback
  changes nothing that is signed. `simulate` and `simulateSolana` get a copy of the payload, and `evaluate`
  gets a copy of the facts and the simulation. `prepare` copies the payload an action built, and refuses one
  holding a value that is not plain data, such as a function.
- **`execute` checks what the signer returned (stricter).** A missing or malformed hash or signature could
  be recorded as executed. It is now an uncertain send: the USD stay counted and nothing is sent again.
  The same goes for a Solana transaction signed for the kit to send that is not the one asked for (a
  refreshed blockhash included) or lacks the fee payer's signature, which the kit does not send; for an
  RPC that answers with another transaction's signature; and for a signature that does not match the
  account, when the signer states its account (Solana) or that its account is its key (typed data). A
  signer that does not state that its account is its key can return a typed-data signature of any whole
  number of bytes up to 64 KiB, as a contract account does (ERC-1271, ERC-6492); the receipt records it in
  full, as 0.1.1 did, and `validateReceipt` reports one that is not 64 or 65 bytes as invalid.
- **An uncertain send can name the signature that did not match (additive).** The error's
  `unmatched_signature` is a well-formed Solana signature that came back and does not match. When the RPC
  named another transaction, `sent_signature` is the one the kit sent. The message, the receipt, the CLI
  and the MCP server do not carry them. `UncertainSendError` declares both as optional.
- **A returned Solana secret key is never repeated (stricter).** A secret key in base58 has the shape of a
  signature: 64 bytes. When a signer or an RPC returns one, the send is uncertain, the error says it
  "returned a key pair, not a signature", and the value is on no error, receipt or log. 0.1.1 wrote it on
  the receipt as the signature in two cases: a signer that sends by itself (`sendSolanaTransaction`)
  returned it, or the RPC answered a send with it. From a signer that only signs, 0.1.1 did not read the
  `signature` it returned.
- **A returned EVM private key is refused (stricter).** A private key has the shape of a transaction hash:
  32 bytes. When 32 bytes come back as a hash or as a typed-data signature, `execute` works out the address
  they give as a private key. If that is the intent's account, the account the signer states or its
  `address()`, the send is uncertain, the error says the signer "returned its private key", and the value is
  on no error, receipt or log. For a Safe proposal, nothing is sent to the Safe service. 0.1.1 wrote it on
  the receipt as the hash or the signature, or, for a Safe proposal, posted it to that service. A real hash
  gives another address, so it is not refused. `execute` now also reads the signer's account when a transaction's
  `from` is null, and its `address()` when it states an account. It waits 3 seconds at most for these, and
  sends without an answer. Not covered: a key whose address is none of those accounts, such as the owner key
  of a contract account when the signer gives only the contract's address, or any key when `from` is null and
  the signer gives no account in time.
- **An error that quotes a Solana secret key no longer repeats it (error texts change).** When a signer or an
  RPC throws an error with a 64-byte secret key in base58 in its text, the message the kit gives reads
  "[key removed]" there. Letters written against the key go with it, such as those of an escape (`\n`, `%0A`)
  or a word. A Solana signature in the text stays, so a payment can still be looked up; in a text with more
  than about a hundred of them, the rest are removed unread. A 32-byte hex value, with or without `0x`, is
  taken out too. Not recognised: a Solana or EVM key written in base64 or as a list of numbers, or broken up
  by spaces or line breaks, and a 32-byte Solana seed in base58, which looks like an address. An error's
  `cause` is still the original.
- **The payload's chain must be the one the action reports (stricter).** `prepare` and `execute` refuse a
  payload for one chain reported as another, and a payload that names two chains, with the rule
  `chain_allowlist`. Before, facts saying `base` let a Polygon payload pass `allow_chains: ["base"]`. This
  was so for BNB Chain only; it now holds for every chain the kit knows, also with an `evaluate` of your
  own. A payload that names a chain or an id the kit does not know is refused too when the action reports
  one it knows (`base` reported for `gnosis`, or for a payload named `base` with id 43114). When the action
  reports a chain the kit does not know, the payload is not compared with it. 31337 keeps working with any
  chain name.
- **`viemLocalSigner` and `cdpSigner` refuse a chain name and chain id that disagree (stricter),** as
  `owsSigner` does. `cdpSigner` also refuses 31337: Coinbase would send on the live network of that name.
- **An unknown payload kind is refused (stricter),** at `prepare` and at `execute`. The kit has rules for
  `evm_tx`, `solana_tx`, `typed_data` and `x402_payment`. Another kind from an action of your own skipped
  the simulation and chain rules and went to the signer.

- **The MCP server has modes, and with no signer it offers research only (changes a default).**
  `sato-kit mcp` takes `--mode research` or `--mode trade`. Research offers reads, quotes, preview,
  search, describe and status; it has no tool that prepares, signs or sends a transaction, reads no
  signer setting or key, and neither reads nor creates `.sato/`. Trade offers what the server offered
  before. Without `--mode`, a server started with `SATO_SIGNER` set is in trade mode and offers exactly
  what it did; one started without it is now in research mode and no longer lists `swap_prepare`,
  `x402_prepare` or `execute`. Add `--mode trade` to its arguments to have them. In research mode a
  tool that is not offered is not found by `actions_search` or `actions_describe`, and calling it by
  tool name or action id is refused. `status` reports `mode: "research"` there.
  - In code: `createKitMcpServer(kit, { mode, tools })`, `runStdio({ mode, tools })`,
    `toolDefinitions({ actions, mode, tools })`, `loadKitFromEnv({ mode })`. Each defaults to trade
    except `runStdio`, which follows the rule above. An explicit `tools` list that names a tool the
    mode does not allow is an error. The host adapters and the other CLI commands are unchanged.

- **A failed read no longer repeats the RPC's address (error texts change).** viem's full message holds
  the RPC URL, with any API key in it, and the request body. The MCP server, the CLI and the host
  adapters now give viem's short message instead, plus the HTTP status the RPC answered with, and take
  out other URLs, long hex and signed data the way send errors already did. The kit's own errors keep
  the file path, transaction hash, `request_id` or x402 URL they name. The same goes for `tx.simulate`
  results, the text of consumed AgentKit and GOAT tools, and `solanaJsonRpc`'s errors. Match on
  `error.code`, not on the text. Not covered: `kit.read()` called in your own code still throws viem's
  error as it is, an error's `cause` is the original, and a provider that builds its own RPC client is
  not known to the kit. When a server repeats part of the address on its own, these are not taken out
  either: a path or query key under 16 characters, a user name or password under 8, a key in a
  subdomain without the rest of the host, and a user name or password of any length when the server
  answered with an HTTP error, because viem drops it from the address that error holds.

- **A testnet policy refuses mainnet chains at prepare (stricter).** `network_mainnet_not_enabled`
  never fired for swap, bridge, ERC-8004 registration, approval revokes, x402, AgentKit, GOAT and
  Safe intents, because the network it checked was copied from the policy. It is now the network of
  the chain in the request; a bridge counts both ends. If you prepare on a mainnet chain under
  `"network": "testnet"`, use a testnet chain or set `"network": "mainnet"` in your policy file. A
  `fork` policy still prepares EVM intents with mainnet chain names.
- **x402 has no fork mode (stricter).** `x402.prepare` uses the network of the requirement being paid,
  so a mainnet payment is refused under `fork` as well as `testnet`: the seller is real either way.
  Solana actions already worked like this and are unchanged.
- **Under a `fork` or `testnet` policy, `execute` refuses a mainnet payload (stricter).** The rule is
  `network_mainnet_not_enabled`, reported like any other refusal at execute; nothing is signed and the
  intent stays unused. The network is read from the payload, not from what prepare recorded, so an
  intent prepared before this change is covered. A chain name and a chain id must both name a test
  chain (`TEST_CHAIN_IDS`, 31337 included); missing, unknown or disagreeing values count as mainnet.
  Typed data must also have a test `chainId` in its signed domain, so a proposal for a Safe below
  1.3.0 is refused on a testnet too: a signature with no chain id is not tied to a testnet. The
  refusal is skipped for a signer with `testOnly: true`, which is the signer's own claim; the kit
  cannot check it. `SATO_SIGNER=viem-local-fork` works as before. "Upgrading" in the README lists the
  setups this stops.
- **Prepared intents record their policy network (additive).** `prepare` returns `policy_network`,
  covered by the intent id's HMAC; type `KitPreparedIntent`. Intents saved without it by an
  unreleased build still execute; 0.1.x intents must be prepared again.
- **`proposeIntent` refuses a mainnet payload unless `policy_network` is `mainnet` (stricter).** An
  intent prepared under the default `fork` policy could reach Sato OS with a real mainnet chain name.
  The error is `SatoOsError` with code `refused_intent`; no request is made.
- **An uncertain send stays counted (stricter).** When `execute` has handed the payload to the
  signer and the signer throws, the send may already have been broadcast. Until now its receipt was
  `failed` and its USD left the daily total, so the same budget could be spent twice. Now:
  - a `failed` receipt counts toward `max_usd_per_day`, like `executed`. This includes `failed`
    receipts already in a log from 0.1.x, for the day they were written;
  - it counts until midnight UTC of its day, and nothing releases it earlier;
  - `execute` throws `UncertainSendError` (`send_state: "uncertain"`, `counted: true`, `intent_id`,
    the `failed` receipt or null when it could not be written, and the signer's error as `cause`).
    Its message starts with the signer's own (viem's `shortMessage` where there is one), with URLs,
    long hex and signed transactions taken out. `cause` is untouched and may hold an RPC URL with its
    API key and the signed raw transaction. The kit never resends;
  - a failure that provably sent nothing is recorded `refused` and does not count: a check that
    fails before the signer is called (a typed-data signer address mismatch), or a
    `SignerNotSentError` thrown by the signer call itself. One thrown later, by the Safe Transaction
    Service POST or the RPC send that follows a signature, is not proof, and `solanaLocalSigner` no
    longer passes on such a claim from its RPC. `humanApprove`'s `ApprovalRefusedError` is now one,
    because a person declined before the inner signer was called. Every shipped signer throws it for a
    check of its own that fails before its signing call. An unreachable RPC is one only where the
    signer asks the RPC first: `viemLocalSigner` (`eth_chainId`) and `solanaLocalSigner`
    (`getGenesisHash`). `owsSigner` and `cdpSigner` ask nothing first, so there an unreachable RPC
    stays counted, as does any RPC failure after `viemLocalSigner`'s first check. Signer authors may
    throw it only when nothing was signed or sent. `cdpSigner`, and `owsSigner` for typed data, hand
    on the error of the account object the host gave them: if that account claims `notSent: true`,
    the kit takes it as proof and stops counting the send;
  - the message of any error thrown before or by the signer call, and of a simulation that throws, is
    redacted the same way. Only a proven non-send becomes a `SignerNotSentError` (the original is its
    `cause`), or is passed on unchanged when its message hides nothing. An uncertain send is always an
    `UncertainSendError`. The kit's own lock errors keep the lock file's path;
  - new exports: `UncertainSendError`, `SentNotRecordedError`, `sendErrorDetails`,
    `SignerNotSentError`, `isProvenNotSent`.
- **A sent payload whose receipt cannot be written says so.** `execute` throws
  `SentNotRecordedError` (`send_state: "sent"`, `counted: true`) with the hash or signature, instead
  of the receipt log's own error, which lost it. The send stays counted by that kit object for the
  day, and by others from the intent store.
- **A send never leaves its day's total.** Once an intent has an `executed` or `failed` receipt, or
  has been consumed, no later receipt (`expired`, `refused`) takes it out. The one exception is an
  intent with a `request_id` that the kit itself retired unsent (below). `execute` on such an
  intent answers "was already used; see its receipt" (it said "already executed", also for a declined
  or uncertain one) and writes no receipt, before it looks at the expiry; an intent that expired
  unused gets one `expired` receipt, not one per call. An intent this kit has at the signer counts
  whatever the date, also when it comes back while another execute is reading the total. If it comes
  back proven not sent just then, that other execute may still be refused; it can be run again.
- **New error codes.** The adapters' envelope, the CLI and the MCP server report `uncertain_send` and
  `sent_not_recorded` with `send_state`, `counted`, `intent_id`, `receipt` and any hash or signature.
  An adapter could call an uncertain send `invalid_input` because of a word in the signer's message.
- **`viemLocalSigner` without `allowMainnet` accepts less (stricter).** It signs only for the chain
  ids in the new `TEST_CHAIN_IDS` export (31337, 11155111, 84532, 421614, 11155420); it used to refuse
  five mainnets and accept every other id. It refuses typed data whose signed domain has no numeric
  `chainId` (a Safe below 1.3.0), because that signature is valid on every chain.
- **`solanaLocalSigner` sends only to the devnet genesis (stricter).** It used to refuse only the
  mainnet-beta genesis. New export: `SOLANA_DEVNET_GENESIS_HASH`.
- **Behaviour break: in-memory stores no longer spend with a real signer.** `execute` refuses when
  the receipt log or the intent store is in memory (the defaults, or `memoryReceiptLog()` /
  `memoryIntentStore()` passed in) and the signer can move real funds. The daily USD total is read
  from both, and from memory it reads zero after every restart. The error names the options to
  set: `receipts` (e.g. `fileReceiptLog(path)`) and `intents` (e.g. `fileIntentStore(dir)`). A
  fork/testnet signer (`testOnly: true`) may still use memory: `viemLocalSigner` without
  `allowMainnet`, `solanaLocalSigner`, and `humanApprove` around either. `read` and `prepare` are
  unchanged. The CLI and the MCP server already use file stores under `.sato/`. This needs a minor
  version; see "Upgrading" in the README.
- **The budget is reserved at execute (stricter).** It was checked only at `prepare`, so two intents
  prepared before either ran could both spend. Now `execute` takes the store's spend lock, reads
  the day's total, judges the kit's CURRENT policy against the facts bound at prepare, and consumes
  the intent, all in one step. A second 60 under a cap of 100 is refused at execute with
  `intent … was refused by the current policy at execute: …` and the refusals on the error; the
  intent is not consumed. The total now also counts an intent that was consumed but has no outcome
  receipt yet: it is at the signer, or its process stopped there.
- **A policy tightened after prepare applies (stricter).** The verdict stored at `prepare` is
  advisory: a refusal it recorded still stands, but an `ok` is judged again at execute, including
  `intent_ttl`. A long-lived kit object judges with the policy it was built with; the CLI and the
  MCP server rebuild the kit per call, so an edit to `policy.json` applies to the next execute.
- **Integrity gap closed (stricter).** The intent HMAC covers `params_digest`, and `params_digest`
  now covers everything `execute` relies on: params, payload, facts, simulation, TTL, summary,
  prepare's verdict and fee disclosure (`binding: 2`). Editing any unbound copy in an intent file
  (for example only `intent.policy.ok`) fails the integrity check. Expiry comes from the
  HMAC-bound `expires_at`; `expires_at_ms` is still written but no longer read. The store must
  return from `consume()` exactly the record that was checked, or nothing is sent. The
  `params_digest` of a new intent is therefore not the 0.1.x digest of `{ params, unsigned,
  usd_value }`.
- **Intents stored by 0.1.x are refused** at execute with "prepared by an older kit … prepare a new
  intent". Their receipts still count toward the day's total. If one was already used, the error says
  so, with its receipt's status and hash, and says to check that instead of preparing it again. An
  intent that fails its integrity check (a changed secret, an edited file) gets the same treatment.
- **The USD sidecar is checked.** The total uses an intent's stored `usd_value` only when the stored
  record still matches its receipt's hash-chained `params_digest`, and only a finite value ≥ 0. An
  edited or missing record makes the total unknown, which a set daily cap refuses
  (`unknown_verdict`), never a lower total.
- **Locks.** `fileIntentStore` holds `<dir>/.spend.lock` while reserving; `fileReceiptLog` holds
  `<path>.lock` while appending, so processes on one machine sharing `.sato/` take turns and keep
  one unbroken receipt chain. A lock whose holder process has exited is removed automatically; a
  live holder is waited for up to 10 s, then refused with the lock's path. Removing one takes a
  `<lock>.break` file; if a process dies in that moment the `.break` file stays, and `execute` is
  refused, naming both files, until a person removes them. Neither lock spans machines: two machines
  with the same wallet each keep their own total. Nor do they cover containers that share the
  directory and a hostname but not their process ids.
- **Additive types.** `Signer.testOnly?`; `IntentStore.consumed?`, `withLock?`, `durable?`;
  `ReceiptLog.durable?`. A custom store that several processes share needs `withLock`, so that only
  one of them reserves at a time, and `consumed`, so that each counts what another has at the signer.
  Without them each kit object serialises only its own executes and counts only its own in-flight
  sends, so two kit objects on one store, even in one process, can together pass the cap. Set
  `durable: false` if the store does not survive a restart; absent is treated as durable.
- The day is still the current UTC day; a rolling 24 hours is a separate, later change.
- **A durable request id (additive).** `kit.prepare(id, input, { request_id })` makes one intent per
  `request_id`, ever. A caller that leaves it out sees no change.
  - The store keeps `request_id`, the `intent_id` it made and a digest of the terms asked for (the
    action, the policy's `network` and `input`), written at `prepare`, so before anything can be
    signed. The id, that network and the digest are also bound into the intent's
    HMAC.
  - The same id with the same terms returns that intent and `request.state`: `prepared`, `refused`,
    `expired`, `in_flight`, `uncertain`, `executed` or `not_sent`, with its receipt. Nothing is built
    or signed. This holds after a restart and for two calls at the same moment. The states say what
    this kit's own `execute` did. If the intent went out another way (another wallet, or a proposal
    made without `intents`), do not retry on `prepared` or `expired`.
  - A repeated call takes the spend lock. Before it answers `expired`, it takes the intent out of use
    and writes the `expired` receipt, so no `execute` sends it later, whatever the clock says. If that
    is not possible the answer is `uncertain`. The retired intent does not count in the daily total.
  - The same id with other terms throws `IdempotencyConflictError` (`code: "idempotency_conflict"`,
    `request_id`, `intent_id`, and the earlier intent's `state`). So does one whose policy `network`
    changed since, for example from `fork` to `mainnet`, unless the intent was sent or may have been:
    that one still comes back. One that was not sent is retired first, with a `refused` receipt.
    Terms are compared as given: a default written out is a different request. Only object key order
    and the letter case of a 0x address are ignored.
  - A record that cannot be read, is damaged or does not match its intent is an error, never "no
    earlier request". So is an intent that is missing, edited or made with another secret. These errors
    say that an earlier send cannot be ruled out, and do not suggest a new `request_id`. `execute` checks it too, and refuses an intent its request record does not name.
  - `memoryIntentStore` forgets ids when the process ends, so `prepare` refuses a `request_id` with it
    unless the signer is `testOnly`, and then `request.durable` is false. A custom store needs the new
    optional `getRequest` and `claimRequest`, plus `consumed`; without them a `request_id` is refused.
    With a durable store, `createKit` must be given a `secret`, or a `request_id` is refused.
  - `fileIntentStore` keeps the records in `<dir>/requests/`. It uses hard links to write them, so a
    filesystem without those refuses a `request_id`.
  - `proposeIntent` refuses an intent whose `request.state` is not `prepared` (`refused_intent`), and
    one with a `request_id` when the new option `intents` (the kit's intent store) is not given. With
    `intents`, any intent is marked as used in the store before the call: `execute` and a second
    proposal refuse it, its `request_id` reads `uncertain` and its USD value counts in the daily total
    through the UTC day the intent expires, also when the call fails. The hand-off does not check
    `max_usd_per_day`. With the new option `receipts` (`kit.receipts`), it also refuses an intent whose
    receipt says `refused`, `expired`, `executed` or `failed`, one that has no receipt there, and any
    intent when the log cannot be read. That covers a "used" mark lost in a power cut only when the
    receipt that ended the intent was kept. It does not when that receipt was lost too, when the use
    left none (an earlier proposal writes no receipt), or without `receipts`.
  - For an intent with a `request_id`, a `refused` receipt stops `execute` for good, as an `expired` one
    does, also when the intent's "used" mark was lost in a power cut. An intent its request record does
    not name says that an earlier send cannot be ruled out, also after it expired; it no longer suggests
    a new `request_id` there.
  - Library only for now: the CLI, the MCP server and the host adapters do not take a `request_id`.
  - New exports: `IdempotencyConflictError` and the types `PrepareOptions`, `PreparedRequest`,
    `RequestState`, `RequestStatus`, `RequestRecord`.
- **File stores write through to the disk.** `fileIntentStore`, `fileReceiptLog` and
  `loadOrCreateIntentSecret` now `fsync` what they write, and the directory after a create, rename or
  link, so an intent is marked used on the disk before its payload reaches the signer. If a
  sync before the signer call fails, nothing is sent. The sync of the outcome receipt comes after that
  call: if it fails, the payload may have gone out, and `execute` throws `SentNotRecordedError` or
  `UncertainSendError`. Where a directory cannot be synced (Windows, some
  filesystems) the kit carries on without it, and a power cut can lose the last files. `prepare` and
  `execute` take a few milliseconds longer.
- **A damaged intent file is named.** One that is empty, cut short or not a JSON object gives "the
  intent record <path> is damaged" instead of a JSON parser's message; `{}` fails the integrity check.

- **ODA licence.** The Onchain Action Descriptor spec is now licensed under Apache-2.0 (copyright
  2026 Prime Signal LLC). `src/spec` carries the re-vendored README (§10 Licence), `LICENSE` and
  `NOTICE`; the package ships `LICENSE-ODA` and a `NOTICE` saying `dist/spec` is Apache-2.0 while the
  rest of the kit stays MIT. No code changed.
- **Price preview without a wallet.** `swapPreview()` and the read action `swap.preview` (tool
  `swap_preview`; toolset `all`, or the MCP server's research mode) ask Sato Hub what a swap on Base would give. No wallet, signer, policy
  or key is needed, and the result holds no transaction. The kit checks Sato Hub's signature and that
  the answer matches the request before it shows a price. The Sato Hub endpoint is not live yet; until
  it is, the reason is `not_offered`. Sato Hub writes no quote receipt or referral for a preview, but
  its ordinary access logging still applies (README, "What is logged").
- **`swap.quote` names its sources.** Each quote now has `from_sato_hub` and `source`. A LI.FI or 0x
  quote is asked for directly by the kit: it does not come from Sato Hub and has no Sato Hub fee in it.
  Quotes, amounts and requests are unchanged. The server instructions now say that venue `direct` asks
  LI.FI (EVM swap tools) or Jupiter (Solana swap tools); they used to say "other venues".

- **BNB Chain, where the kit supports it (additive).** `bnb` (chain id 56) is a chain name in the
  action contract, re-vendored from the Sato Hub app (private), and in the kit. No other spelling is
  accepted. Not run against BNB Chain itself: unit tests only.
  - Works: `chain.read`, `tx.simulate`, `token.approvals.list`, `token.approvals.revoke`, GOAT plugins
    that support chain id 56, `viemLocalSigner` with `allowMainnet`, `owsSigner`, and the Privy and
    Turnkey policy compilers.
  - Refused, with a message that names the chains that work: swaps, the swap preview, bridges, x402
    payments, ERC-8004 lookup and registration, Safe, `cdpSigner`, `compileCdpPolicy` and
    `fromAgentKitProvider`.
  - It is a mainnet: `fork` and `testnet` policies refuse it at execute, `testnet` at prepare too, and
    `MAINNET_CHAIN_IDS` includes 56.
  - The native coin is BNB (`"bnb:BNB"` in `max_per_trade`). BNB and the tokens there have no price in
    the kit, so `usd_value` is null and the rule for unknown prices applies.
- **BNB Chain must be named in `allow_chains`.** An empty list still means every other chain, and does
  not include `bnb`, so no existing policy starts to allow it. `evaluatePreflight` and the policy
  compilers follow the same rule. A compiled document with no chain and no address condition still has
  no chain condition, as before; `not_compiled` now says that this covers chain id 56 too.
  - `prepare` and `execute` read this from the payload: its chain name, its chain id, the chain id in a
    typed-data domain, or the x402 network. The chain an action reports, and an `evaluate` of your own,
    do not change it.
  - With `bnb` listed, a BNB Chain payload is still refused when the action reports another chain or the
    payload names a second one, because the other limits are looked up by the reported chain.
- **`owsSigner` refuses a chain name and `chain_id` that disagree (stricter),** for the EVM chains the
  kit knows, before it signs. It signed for the `chain_id`. A local fork (31337) may keep the name of the
  chain it forks.
- **Amounts need known decimals (stricter).** Converting base units to a dollar figure refuses a token
  whose decimals are missing or not a whole number. USDT and USDC have 18 decimals on BNB Chain, and
  no dollar rule in the kit is chosen by symbol.
- **Native amounts in a signer's errors use the chain's own coin.** `viemLocalSigner` and `owsSigner`
  called it ETH on every chain. It is now POL on Polygon and BNB on BNB Chain.
- **Clearer chain refusals (error texts change).** An action asked for a chain it does not run on says
  which chain that is. `cdpSigner` and `x402.prepare` list the chains that work, and the contract's
  descriptor check names an unknown chain.

## 0.1.1 — policy.json accepts the Sato Scan `scan` block

Release date: set on the day it is published to npm.

- **`sato.policy/v1` `scan` block (additive).** `@satohub/kit/spec` re-vendors `policy.ts` from the
  app: `parsePolicyFile` accepts an optional `scan` object (`lookalike`, `token`, `payto_changed`,
  `treasury_recipients`, `hosted_check`), fills omitted fields from `SCAN_POLICY_DEFAULTS` and
  refuses unknown keys or values by name. A policy without `scan` parses exactly as before. The
  block is not part of `policyDigest`.
- **Why a release.** 0.1.0 refuses any unknown property in `policy.json`, so a template can only
  declare `scan` once it vendors this version. The checks themselves run in `satohub-core`
  (`scanRecipient`, 0.2.2); the kit records the settings. `payto_changed` is recorded, not enforced
  (README).

## 0.1.0 — first release

Release date: set on the day it is published to npm.

First public version. Everything below is new.

- **Contract.** prepare -> execute: an action returns an unsigned intent with a policy pre-flight
  result, a simulation and a fee disclosure; `execute({ intent_id })` hands exactly that intent to
  a signer and appends a hash-chained `sato.receipt/v1` line. Contracts `sato.action/v1`,
  `sato.policy/v1`, `sato.receipt/v1` vendored under `@satohub/kit/spec`.
- **Actions.** `chain.read`, `swap.quote`, `swap.prepare`, `x402.prepare`, `erc8004.lookup`,
  `erc8004.register`, `tx.simulate`, `token.approvals.list`, `token.approvals.revoke`,
  `bridge.quote`, `bridge.prepare`, `safe.info`, `safe.propose`, `solana.read`,
  `solana.transfer`, `solana.swap.quote`, `solana.swap.prepare`. Full table in the README.
- **Policy.** `evaluatePreflight` (names each refused rule with limit and observed value);
  compilers to CDP, Privy and Turnkey native policies, each listing what did not compile.
  Network defaults to `fork`; mainnet needs a `policy.json` that says so.
- **Signers.** `viemLocalSigner` (refuses mainnet unless opted in), `owsSigner`, `cdpSigner`,
  `solanaLocalSigner` (devnet only), `humanApprove`.
- **Doors.** `sato-kit` CLI (`read`, `prepare`, `execute`, `mcp`, `doctor`); local stdio MCP server
  (`ai.satohub/kit`, default profile of eight tools, `--toolsets all` for the rest); adapters for
  the AI SDK, AgentKit (both directions, incl. `fromAgentKitProvider`), Claude Agent SDK, OpenAI
  Agents, LangChain and elizaOS; GOAT plugin consumption (`@satohub/kit/goat`); Sato OS hand-off
  (`attachToSatoOs`, `proposeIntent`).
- **Receipts.** `safe_tx_hash` for submitted Safe proposals, `typed_data_signature` when a Safe
  proposal is signed but not submitted, `signature` for Solana transactions.
- **Safe gateway.** Optional API key for Safe's hosted gateway, sent only to its own origin or one
  you configure; never logged.
- **Known limits.** The pre-flight explains; the signer enforces. `execute` does not send x402
  payments. AgentKit's own analytics call still happens for consumed AgentKit actions.
  `solanaLocalSigner` needs `@solana/kit` 8+ installed separately. Stripe MPP is not included
  (see docs/mpp-research.md).
