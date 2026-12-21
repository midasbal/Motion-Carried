# AGENTS.md

Motion Carried: treasury operations for Stellar teams. Several people approve a payout from their own devices, each sees what they sign, and the books are checked against the chain. It handles classic multisig accounts and OpenZeppelin smart accounts on Stellar. Testnet is the only network anything is signed or sent on; mainnet is read only.

## Packages

- `packages/core`: signing library (digests, decode, linter, proposals, revalidation, create and govern planners, classic check and fixes, books, authority map and signer-loss drill). Browser safe.
- `packages/cli`: the `carried` program, built on core. `packages/pool`: the signature pool (HTTP, SQLite or Postgres), holds no key. `packages/indexer`: chain reader behind the books. `packages/web`: Vite and React app.
- `contracts/`: `batch` (shipped, its wasm is pinned in `contracts/artifacts`), `digest-check` (second, independent digest implementation), `fee-token` and `decimals-token` (test only, never deployed by product code).
- `scripts/live`: the live testnet claims, each a script that ends in PASS, FAIL, OBSERVED or SKIP with its evidence. Ids are `<set>.<NN>`, the set being the name `npm run demo -- --list` prints. A claim's number never changes: new claims are appended, setup steps take a number too, and in `transfers` a claim that cannot run because a setup step broke is recorded as SKIP in its place, so the ids after it hold. In the other sets a broken setup step ends the script, so only what ran before it exists. `cli.14` was split: `cli.14` is the `--yes` refusal on a warning and `cli.15` is the independent digest check that disagrees with the program. Read the real ids from a table, not from a range: a number inside a range can be a setup step.

## Commands

```
npm ci --ignore-scripts                  # install, no scripts, no global installs
npm test                                 # offline unit tests, a few seconds
npm run lint                             # Biome
npm run story                            # one treasury from creation to audit pack, about 5 minutes, one faucet request, Node only
npm run demo                             # every claim, more than an hour (not timed as one run since the newest sets); at least two faucet requests
npm run demo -- --help                   # the options and the exit status (0 ok, 1 failed, 2 usage or old Node, 3 network unreachable, 4 shared contracts missing)
npm run carried -- verify <proposal-id>  # recompute a proposal from its own contents
npm run carried -- authority <treasury>   # who can do what; carried drill <treasury> --lose KEY for the loss of a key (read only)
npm run carried -- health <treasury>     # rent of every contract entry it depends on (balance entries of the tokens it names, --token, --pool-tokens), prices first; extend and restore follow
npm run carried -- books <address> --timeout 300   # a long classic read: it stops and says where when the time is up
npm run build:web                        # typecheck and build the web app
npm run contracts:test                   # Rust unit tests
npm run live:<set>                       # one set of claims, for example live:govern
```

## Prerequisites

Node 22.13 or newer up to 24 (the demo refuses an older Node in one sentence) and npm 10.9 or newer (Node 24 comes with npm 11). Rust with `wasm32v1-none` and the Stellar CLI only for the contracts and the independent digest check; the digest check is built once, announced before it starts, and `--no-digest-build` skips it. Without Rust the independent digest check says so and its claim is SKIP, never a pass. `artifacts.03` (byte for byte rebuild) is SKIP unless rustc and stellar are the versions recorded in `contracts/artifacts/motion_carried_batch.toolchain.json`; there is no `rust-toolchain.toml` because it would make a judge's cargo download a toolchain unasked. Claims that need util-linux `script`, a POSIX shell with `sed` or `unshare` are SKIP when those are missing. Needs Friendbot, Soroban RPC and Horizon reachable (checked first, exit status 3).

## Hard rules

- Sign and submit on testnet only. Mainnet is read only: `carried check`, `books`, `health` and `verify` read it, nothing writes; `extend` and `restore` are testnet only. A pool holds no key. Its proposals are readable by anyone who knows the treasury's address unless a signer turned private reads on for that treasury; then a read token is needed, and every read path in `packages/pool/src/routes` asks `readAccess(...).may(treasury)` (`auth.ts`) and answers with what it would give for an address it knows nothing about when the answer is no. A new read route must do the same, and the test in `private-reads.test.ts` that compares a private treasury with an unknown one byte for byte must list it. A read token is a bearer secret: the CLI keeps it only in `read-tokens.json` of the state directory (`stateDirectory` in `packages/cli/src/files.ts`, mode 600), prints it once when it is issued, and every pool read goes through `ctx.client`, which sends the tokens held for the pool; no command builds a `PoolClient` another way. The one line about private reads on an empty or missing answer lives in `packages/cli/src/private-hint.ts` and is printed only for a read by proposal id, `carried slots` and `carried watch`. A change of who may read a treasury is written by the store, in the transaction of the change, as an `access.changed` event (`accessEvent` in `packages/pool/src/events.ts`); a new such change must do the same and must never put a token value in an event. Every accepted registration of a book is answered the same, without a status (`kept` in `packages/pool/src/routes/books.ts`): new or kept, private or public; the status is read from the books route.
- Never print, log, store in the repo or send to a pool a secret key. Live scripts make throwaway Friendbot keys at run time; no seed literal is in the repository.
- A claim step runs once. Only a check that reads and never sends is marked retryable.
- Governance changes need the typed change id; `--yes` is refused for them and for any warning or critical finding. `--expect ID` is the unattended form, and `treasury create` and `govern` refuse it past a critical finding.
- A command that works without a network is named in `packages/cli/src/offline.ts`; every other command is refused under `--offline` by the dispatcher, so a new command needs no check of its own. One predicate of hidden characters lives in `packages/core/src/text.ts` (`firstControl`); the display filter and the input checks both use it.
- Lockout arithmetic (who can sign, the weights, the thresholds) lives in `packages/core/src/classic/authority.ts` and nowhere else: create, govern and the decode import it. The reserve arithmetic of a classic account lives in `packages/core/src/classic/spendable.ts`, and a base reserve is always passed in or read with `readBaseReserve`, never written as 0.5 XLM in code. The people behind signer slots are counted by `accounts/one-person.ts`.
- The authority map and the signer-loss drill live in `packages/core/src/authority/` and read nothing from a network: they take the accounts and rules the CLI has read. Who can sign, the weights and the thresholds still come from `classic/authority.ts`, the one-person check from `accounts/one-person.ts`, whether a rule can authorize anything from `ruleUnusable`, and the recovery draft from the govern planners (`planClassicGovern`, `planSmartGovernance`); the map holds no copy of any of them. A policy it cannot read makes a rule unknown: never counted, never guessed. A new rule shape or policy kind is handled there before the CLI prints it. The plain text is `authority/render.ts` (every signer is `key N` with one legend, and the whole text passes through `plain`); `packages/cli/src/commands/authority.ts` reads the chain (`readAuthority`, the one place both commands read) and `drill.ts` turns the draft into the `carried govern` lines (`recoveryCommands`) from the draft's plain data, never from a second plan. Both commands are absent from `offline.ts` on purpose, so the dispatcher refuses `--offline`.
- No mocks in product code. Every stand-in, test double and adversary simulation is listed in the README under Mocks: a software authenticator for passkeys, a local key where a wallet would sign, `mock_all_auths` in most Rust contract tests, fixed and recorded chain answers and small fake service objects in unit tests, fake webhook transports, PGlite, and the lying pool and the corrupted digest checker in the live checks.
- A classic proposal holds the treasury's own operations only: `parseClassicProposal` refuses any other source, an oversized fee, a long life and a V0 envelope, and every path reads a proposal through it. Confirmation codes for plans that have no proposal yet (`treasury create classic`, `govern classic`, smart create) are hashes of the whole plan from `packages/core/src/plan-token.ts`; never derive a code from an address.
- The decode's warning codes include `payout-under-unlimited-rule`, `single-approval`, `threshold-not-raised`, `spending-limit-raised`, `rule-end-cleared` and `duplicate-payee`; governance calls decode their arguments by name from the policy's signature, never by position shared between functions. Token amounts on every screen use decimals read from the chain (`readTokenUnits`).
- The pool's schema is versioned in `packages/pool/src/schema.ts`: add a numbered, forward only step, never edit an old one. Pool test helpers live in `packages/pool/src/test-support/`.

## Where each promise is proved

- Create a safe treasury, books registered at a verified creation: `govern.03`, `govern.04`. Govern signers, threshold, limit, expiry: the claims `govern.06` to `govern.17` (`govern.10` and `govern.12` are setup steps).
- Refusals: Default-rule bypass `safe.10`, over-limit payout `proposals.13`, a single signature `transfers.04` and `transfers.16`.
- Payout from propose to execute in separate processes, full decode, independent digest check: `cli.05`, `cli.06`; the independent digest check that disagrees with the program stops a signature: `cli.15`.
- A pool that serves a changed amount, recipient or digest is refused: `pool.11`, `pool.12`, `pool.13`.
- Books proof, dust bucket, audit pack, one-stroop edit refused: `books.05`, `books.07`, `books.10`, `books.11`.
- Rent: health, extend and the typed plan code on a fresh treasury `health.03` to `health.05`, a classic account has no rent `health.07`, restore of an archived entry `health.08` (SKIP when nothing is archived), mainnet read only `health.10`.
- Classic 2 of 3 pays with two signatures through a fee-bump: `transfers.17`; modest inner fee, executor pays the bump: `proposals-classic.09`.
- check fixes on a classic account: `checkfix.06`, `checkfix.07`. Real mainnet, read only: `mainnet.01`, `mainnet.02`.
- Authority map, drills and the recovery carried out through govern: `authority.04` to `authority.09` (`authority.01` to `authority.03` are setup steps). `authority.10` is retired and never reused (it read an account that is not ours). The smart treasury's map in the story: the last claim of `story`, appended after the classic lane so no earlier id moved.
- The story run (`npm run demo -- --only story`, set `story`) walks one treasury through create (`story.02`), refusals (`story.04` to `story.06`), payout and verify (`story.07`, `story.08`), pool tampering (`story.09` to `story.11`), books and audit pack (`story.13` to `story.16`) and a classic 2 of 3 alongside (`story.17`, `story.19`, `story.20`); the other promises above keep the ids of their own sets.
