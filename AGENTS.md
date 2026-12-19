# AGENTS.md

Motion Carried: treasury operations for Stellar teams. Several people approve a payout from their own devices, each sees what they sign, and the books are checked against the chain. It handles classic multisig accounts and OpenZeppelin smart accounts on Stellar. Testnet is the only network anything is signed or sent on; mainnet is read only.

## Packages

- `packages/core`: signing library (digests, decode, linter, proposals, revalidation, create and govern planners, classic X-ray and fixes, books). Browser safe.
- `packages/cli`: the `carried` program, built on core. `packages/pool`: the signature pool (HTTP, SQLite or Postgres), holds no key. `packages/indexer`: chain reader behind the books. `packages/web`: Vite and React app.
- `contracts/`: `batch` (shipped, its wasm is pinned in `contracts/artifacts`), `digest-check` (second, independent digest implementation), `fee-token` and `decimals-token` (test only, never deployed by product code).
- `scripts/live`: the live testnet claims, each a script that ends in PASS, FAIL, OBSERVED or SKIP with its evidence. Ids are `<set>.<NN>`, the set being the name `npm run demo -- --list` prints. A claim's number never changes: new claims are appended, a left-out claim keeps its number.

## Commands

```
npm ci --ignore-scripts                  # install, no scripts, no global installs
npm test                                 # offline unit tests, a few seconds
npm run lint                             # Biome
npm run demo -- --only story             # one treasury from creation to audit pack, about 3 minutes, one faucet request, Node only
npm run demo                             # every claim, about an hour
npm run carried -- verify <proposal-id>  # recompute a proposal from its own contents
npm run carried -- health <treasury>     # rent of every contract entry it depends on, prices first; extend and restore follow
npm run build:web                        # typecheck and build the web app
npm run contracts:test                   # Rust unit tests
npm run live:<set>                       # one set of claims, for example live:govern
```

## Prerequisites

Node 22.13 to 24 and npm 10.9. Rust with `wasm32v1-none` and the Stellar CLI only for the contracts; without Rust the independent digest check says so and its claim is SKIP, never a pass. Needs Friendbot, Soroban RPC and Horizon reachable.

## Hard rules

- Sign and submit on testnet only. Mainnet is read only: `carried xray`, `books`, `health` and `verify` read it, nothing writes; `extend` and `restore` are testnet only.
- Never print, log, store in the repo or send to a pool a secret key. Live scripts make throwaway Friendbot keys at run time; no seed literal is in the repository.
- A claim step runs once. Only a check that reads and never sends is marked retryable.
- Governance changes need the typed change id; `--yes` is refused for them and for any critical finding.
- No mocks in product code. Stand-ins, each stated in the README under Mocks: a software authenticator for passkeys (a real P-256 key, no browser), a local key where a wallet would sign, `mock_all_auths` in most Rust contract tests, recorded Horizon and RPC answers in the books tests, PGlite for Postgres in unit tests.

## Where each promise is proved

- Create a safe treasury, books registered at a verified creation: `govern.03`, `govern.04`. Govern signers, threshold, limit, expiry: `govern.06` to `govern.17`.
- Refusals: Default-rule bypass `safe.10`, over-limit payout `proposals.13`, a single signature `transfers.04` and `transfers.16`.
- Payout from propose to execute in separate processes, full decode, independent digest check: `cli.05`, `cli.06`.
- A pool that serves a changed amount, recipient or digest is refused: `pool.11`, `pool.12`, `pool.13`.
- Books proof, dust bucket, audit pack, one-stroop edit refused: `books.05`, `books.07`, `books.10`, `books.11`.
- Rent: health, extend and the typed plan code on a fresh treasury `health.03` to `health.05`, a classic account has no rent `health.07`, restore of an archived entry `health.08` (SKIP when nothing is archived), mainnet read only `health.10`.
- Classic 2 of 3 pays with two signatures through a fee-bump: `transfers.17`; modest inner fee, executor pays the bump: `proposals-classic.09`.
- X-ray fixes on a classic account: `xrayfix.06`, `xrayfix.07`. Real mainnet, read only: `mainnet.01`, `mainnet.02`.
- The story run (`npm run demo -- --only story`, set `story`) walks one treasury through create (`story.02`), refusals (`story.04` to `story.06`), payout and verify (`story.07`, `story.08`), pool tampering (`story.09` to `story.11`), books and audit pack (`story.13` to `story.16`) and a classic 2 of 3 alongside (`story.17`, `story.19`, `story.20`); the other promises above keep the ids of their own sets.
