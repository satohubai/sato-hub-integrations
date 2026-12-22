# Vendored: ODA contracts (`sato.action/v1` and friends)

Source: Sato Hub app (private), path `lib/oda/*`, branch `claude/oda-typed-data-signature`,
commit `60282a319c10585373098294231aa820a84274f7` (Phase 2 wave 3: optional receipt field
`typed_data_signature`, `TYPED_DATA_SIGNATURE_RE`).
Previously `claude/oda-typed-data-solana` at `1a356bbe52383464c7687e8aabce7d4c547a8d52` (wave 2: `typed_data`
and `solana_tx` payload kinds, `safe_tx_hash` / `signature`, `validateUnsignedPayload`), and before that
`claude/m0-contracts` at `94d7c8f195fa028fbea42159d00d84f8743ae78a`.

Copied verbatim with ONE mechanical transform: relative import specifiers gained a
`.js` suffix (`"./canonical"` -> `"./canonical.js"`), which Node ESM / `moduleResolution: NodeNext`
requires. No other byte changed. Do not edit here: change the source, then re-vendor.
A provenance note names the source only as "Sato Hub app (private)": no GitHub path, no personal
name or email (`scripts/provenance.test.mjs` enforces this).

## Re-vendor note: `policy.ts` (2026-09-28)

`policy.ts` was re-copied from the app's `lib/oda/policy.ts` after it gained the optional `scan` block
(`sato.policy/v1` additive: `SCAN_POLICY_DEFAULTS`, `SCAN_POLICY_KEYS`, `scan?: ScanPolicy` on `SatoPolicy`,
`"scan"` in the closed `POLICY_KEYS`, validated by `parsePolicyFile`). The file has no relative imports, so it is
byte-identical to the source. `scan` is not part of `policyDigest`. Other files in this directory are unchanged.
The kit rebuilds and templates that vendor `@satohub/kit` need a new build to carry it.

## Re-vendor note: `policy.ts` (2026-09-28, second copy)

`policy.ts` was re-copied again after the app's `lib/oda/policy.ts` changed two doc comments only: `payto_changed` now reads
"recorded in the file; enforced only by hosts that implement it" (the kit and the offline guard in `satohub-core` do not
enforce it today), and `hosted_check` no longer says "reserved". No code, type or validation changed. The change to
`lib/oda/policy.ts` since the last vendored release is the `scan` block plus these comments, and both are needed. Still
byte-identical to the source (checked with `cmp`); the file has no relative imports.

## Re-vendor note: licence (2026-10-01)

The spec was licensed under Apache-2.0 (owner decision; copyright 2026 Prime Signal LLC). Source:
Sato Hub app (private), branch `claude/oda-apache-2.0`, commit `b7624861d0028d7c0fa93034ea186d93cec3f474`. `README.md` was re-copied
(it gained §10 Licence) and `LICENSE` + `NOTICE` were added; all three are byte-identical to the source.
No `.ts` file changed. The package root ships `LICENSE-ODA` (the same text) and a `NOTICE`, because
`dist/spec` is Apache-2.0 code inside an MIT package.

## Re-vendor note: BNB Chain (2026-12-22)

Every file was compared with Sato Hub app (private), `lib/oda/*`, branch `kit/release-1-w11`, commit
`ee62bb6676c6cd26f2b74a48d9ab0874ab996a6c`. Four differed and were re-copied:

- `types.ts`: `bnb` (BNB Chain, chain id 56) joins `ODA_CHAINS`, and the doc comment says what a name in that list does
  and does not mean. `bsc` and `bnb-chain` are not ODA names.
- `validate.ts`: a descriptor that lists an unknown chain is refused with that chain's name and the names this version
  knows. Which descriptors pass is the same, apart from `bnb`.
- `NOTICE` and `README.md` §10: the copyright holder reads "Prime Signal Labs, LLC". The package's own `NOTICE` and
  README were changed to match.

`policy.ts` and the other files are identical, so nothing here changes what a policy allows. The two `.ts` files differ
from the source only by the `.js` import suffix; `NOTICE` and `README.md` are byte-identical (checked with `cmp`).
`renderMarkdown.tsx`, a component of the app's own pages, is not vendored.

## Re-vendor note: `policy.ts` (2026-12-22, chain names)

`policy.ts` was re-copied from Sato Hub app (private), `lib/oda/policy.ts`, branch `kit/policy-chain-names`, commit
`0c7976b40f2d3fb84ceb12696d949ae41adb126f`. `parsePolicyFile` now refuses limits that could not apply: a chain name
that is not in `ODA_CHAINS` (in `max_per_trade`, `allow_chains`, `allow_tokens`, `allow_contracts` and
`allow_recipients`), two `max_per_trade` keys that differ only in case, and a `max_per_trade` that holds caps it does
not list. Its errors no longer repeat a long or unusual property name or key. Every other policy parses to the same
result as before. The file now imports `ODA_CHAINS` from `./types`, so it differs from the source by the `.js` suffix
of that one import; it is identical to the transformed source (checked with `cmp`).

`index.ts` differs from the app at that commit and was not re-copied. The app's `outcome.ts` and `outcomemap.ts` are
not in this library yet.
