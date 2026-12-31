# Changelog — create-sato-agent

## 0.1.2

- `--sato-agent-mcp` adds a `sato-agent` entry to `.mcp.json`, creating it if needed: Sato Agent's local MCP server,
  read-only (`sato-agent@0.8.0 mcp --read-only`). Off by default; it creates no wallet.
- A flag that takes no value is refused when it is given one (`=false`, or a `false` or `true` right after it), so
  `--i-accept-mainnet-risk=false` no longer accepts the risk and `--no-git=false` no longer turns git off.
  After `--i-accept-mainnet-risk`, a `no`, `n`, `off` or `0` is refused too, and the message says how to decline.
- README and `--help` say how this differs from `sato-agent`: this starts a new app, `sato-agent` adds to an agent you already have.
- The published 0.1.1 README named itself 0.1.0. Tests now hold the README, `--version`, `--help` and this changelog to `package.json`.

## 0.1.1

Release date: 2026-10-09.

- `--chain solana` is accepted and sent to `POST /api/create`; a Solana goal gets the `solana-guarded-swapper` template
  (simulates every transaction, stops at an unsigned one, `npm run preflight` reads Sato Hub's build receipts from Solana).
- `--offline` copies templates pinned at the commit that adds `solana-guarded-swapper` (nightly green).

## 0.1.0 — first release

Release date: 2026-09-29.

- `npm create sato-agent` / `npx create-sato-agent`: sends a plain-words goal to
  `POST https://satohub.ai/api/create` to choose a template from `satohubai/sato-agent-templates`,
  writes it into a new directory, runs `npm ci` and makes a first git commit.
- Flags: `--framework`, `--chain`, `--network` (default `fork`; `--yes` never enables mainnet),
  `--template`, `--dir`, `--yes`, `--no-install`, `--no-git`, `--offline`.
- `--offline` copies the template at the pinned commit (`TEMPLATES_SHA`) without a server plan or
  signed manifest.
