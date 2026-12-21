# Changelog — @satohub/kit

## Unreleased

- **An uncertain send stays counted (stricter).** When `execute` has handed the payload to the
  signer and the signer throws, the send may already have been broadcast. Until now its receipt was
  `failed` and its USD left the daily total, so the same budget could be spent twice. Now:
  - a `failed` receipt counts toward `max_usd_per_day`, like `executed`. This includes `failed`
    receipts already in a log from 0.1.x, for the day they were written;
  - `execute` throws `UncertainSendError` (`send_state: "uncertain"`, `counted: true`, the `failed`
    receipt, and the signer's error as `cause`). Its message starts with the signer's own message.
    The kit never resends;
  - a failure that provably sent nothing is recorded `refused` and does not count: a check that
    fails before the signer is called (a typed-data signer address mismatch), or a signer error that
    is a `SignerNotSentError`. `humanApprove`'s `ApprovalRefusedError` is now one, because a person
    declined before the inner signer was called. Signer authors may throw `SignerNotSentError` only
    when nothing was signed or sent;
  - new exports: `UncertainSendError`, `SignerNotSentError`, `isProvenNotSent`.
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
  intent". Nothing is sent. Their receipts still count toward the day's total.
- **The USD sidecar is checked.** The total uses an intent's stored `usd_value` only when the stored
  record still matches its receipt's hash-chained `params_digest`, and only a finite value ≥ 0. An
  edited or missing record makes the total unknown, which a set daily cap refuses
  (`unknown_verdict`), never a lower total.
- **Locks.** `fileIntentStore` holds `<dir>/.spend.lock` while reserving; `fileReceiptLog` holds
  `<path>.lock` while appending, so processes on one machine sharing `.sato/` take turns and keep
  one unbroken receipt chain. A lock whose holder process has exited is removed automatically; a
  live holder is waited for up to 10 s, then refused with the lock's path. Neither lock spans
  machines: two machines with the same wallet each keep their own total.
- **Additive types.** `Signer.testOnly?`; `IntentStore.consumed?`, `withLock?`, `durable?`;
  `ReceiptLog.durable?`. A custom store should implement `withLock` and `consumed` to be safe
  across processes (without them the kit serialises and counts in-flight sends in its own process
  only), and set `durable: false` if it does not survive a restart. Absent `durable` is treated as
  durable.
- The day is still the current UTC day; a rolling 24 hours is a separate, later change.

- **ODA licence.** The Onchain Action Descriptor spec is now licensed under Apache-2.0 (copyright
  2026 Prime Signal LLC). `src/spec` carries the re-vendored README (§10 Licence), `LICENSE` and
  `NOTICE`; the package ships `LICENSE-ODA` and a `NOTICE` saying `dist/spec` is Apache-2.0 while the
  rest of the kit stays MIT. No code changed.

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
