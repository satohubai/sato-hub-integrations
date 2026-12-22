# AgentKit LangChain Example - Chatbot with the Sato Kit

This example is a terminal chatbot with AgentKit's wallet actions plus the
[Sato Kit](https://github.com/satohubai/sato-hub-integrations/tree/main/packages/kit) tools. The Sato
Kit tools move funds in two steps: `prepare` builds the unsigned transaction, checks it against
`policy.json` (network, chain and token allowlists, spend caps, slippage limit, intent expiry) and
simulates it; `execute` takes only the returned `intent_id`, and the person at the terminal approves
each one. AgentKit's own `native_transfer` does not go through these steps (see "What it does NOT do").

The kit's policy check is a pre-flight: it explains refusals before the wallet is asked. The
wallet provider (here CDP) holds the key and applies its own policies.

## Ask the chatbot

- "What is my ETH balance on Base Sepolia?" (`chain_read`)
- "Quote a swap of 10 USDC for WETH on Base." (`swap_quote`)
- "Prepare that swap." (`swap_prepare`: refused by the pre-flight with `chain_allowlist`, because
  `policy.json` allows `base-sepolia` only, and with `max_usd_per_trade`, because 10 USDC is over its
  $5 limit. Each refusal names its rule, limit and observed value.)
- "Look up ERC-8004 agent 1." (`erc8004_lookup`)

## What it does NOT do

- It does not check or ask about AgentKit's own `native_transfer`. That tool sends ETH straight from
  the wallet on the network in `NETWORK_ID` (`base-sepolia` when unset), with no Sato policy check and no
  prompt at the terminal, and it does not count toward the daily USD cap. If `NETWORK_ID` is a
  mainnet, it sends real funds. To leave it out, remove `walletActionProvider()` from `sato.ts`.
- The Sato Kit tools do not sign without a person: `execute` and the signer both ask at the terminal,
  and only an explicit `y` approves. There is no autonomous mode.
- The Sato Kit tools do not prepare or send mainnet transactions as shipped: `policy.json` allows
  `base-sepolia` only, so a Base swap is refused with `chain_allowlist`. That list is what refuses it.
  On the pinned `@satohub/kit` 0.1.1 the policy's `network` does not: if you add `base` to
  `allow_chains` or remove the list, a policy whose `network` is `testnet`, `fork` or left out still
  approves a Base swap within the other limits, and a `y` at the terminal sends it when `NETWORK_ID`
  is Base mainnet. Kit versions after 0.1.1 refuse it with `network_mainnet_not_enabled` unless
  `network` is `mainnet`. Reads and quotes can still ask about mainnet chains.
- It does not treat the pre-flight as enforcement. What enforces is the wallet provider and its
  policies.
- It does not estimate an unknown USD value: with `unknown_verdict: "refuse"` such a trade is refused.

## Prerequisites

Node.js 22 or higher (the Sato Kit is an ES module). API keys as in the other chatbot examples:

- [CDP API Key](https://portal.cdp.coinbase.com/access/api)
- [OpenAI API Key](https://platform.openai.com/docs/quickstart#create-and-export-an-api-key)
- [Generate Wallet Secret](https://portal.cdp.coinbase.com/products/wallet-api)

Rename `.env-local` to `.env` and set `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`, `CDP_WALLET_SECRET`,
`OPENAI_API_KEY`. `SATO_RPC_URL_BASE_SEPOLIA` is the RPC the kit simulates against (defaults to
`RPC_URL`).

`SATO_RPC_URL_BASE` must be set to see the `chain_allowlist` refusal for a Base swap; without it the
kit stops earlier, at the allowance read, and prepares nothing.

Set one more variable, `SATO_INTENT_SECRET`: 64 hex characters, which `openssl rand -hex 32` makes.
The Sato Kit uses it to bind each `intent_id` to its exact transaction. Keep the same value between
runs, and keep it out of version control with the other keys. If it changes, intents prepared before
the change are refused. Prepare again only those that were not sent; the receipts say which were.

The kit keeps its intents and receipts in `.sato/` in the folder you start the chatbot from. The
daily USD cap in `policy.json` is counted from those files, so do not delete them during the day,
and add `.sato/` to `.gitignore`.

## Running the example

From the root directory:

```bash
pnpm install
pnpm build
```

Then from `typescript/examples/langchain-sato-kit-chatbot`:

```bash
pnpm start
```
