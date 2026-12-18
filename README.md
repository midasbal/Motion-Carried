# Motion Carried

Treasury operations for Stellar teams: several people approve a payout from their own devices, each sees exactly what they are signing, and the books are checked against the chain.

This project is under active development. Full documentation will follow.

## Development

Requirements: Node 22.12 or newer (`.nvmrc` pins 22). Rust (with `rustfmt` and the `wasm32v1-none` target) and the Stellar CLI are needed only for the contracts.

```
npm ci --ignore-scripts
npm test               # offline unit tests, a few seconds
npm run lint           # Biome
npm run contracts:test # batch contract unit tests
npm run fmt:contracts  # Rust format check
```

Checks against the live Stellar testnet are separate scripts that fund throwaway keys through Friendbot and print a PASS line with a transaction hash for each claim:

```
npm run live:transfers # 2-of-3 payments: Ed25519 signers, delegated G signers, classic multisig
npm run live:mixed     # one rule with both Ed25519 and delegated signers
npm run live:safe      # safe treasury template: no Default rule, bypass attempts refused, headroom and recipient checks
npm run live:batch     # batch payout contract measured through a real smart account
npm run live:wallet    # a wallet-signed nested entry plus an Ed25519 approval
npm run live:proposals # one proposal model: chunked payout, removed and re-added signers, spending limit rechecked
npm run live:proposals-classic # the same model on a classic multisig account
npm run live:pool      # the signature pool: separate signer processes talking only through its HTTP API
```

The signature pool stores and relays proposals and approvals, public data only: it holds no key and never signs or pays. Clients re-verify everything it returns, so a pool that lies is refused and the worst it can do is delay. Start one locally with no configuration (testnet, data in `.motion-carried/pool.sqlite`, needs Node 22.13 or newer for the built-in SQLite):

```
npm run pool           # http://127.0.0.1:8787, check /v1/health
```

Set `DATABASE_URL` to use Postgres instead (hosted), `POOL_DB` for another SQLite file, `PORT` or `POOL_PORT`, and `POOL_TRUST_PROXY=1` behind a proxy. A proposal with all its approvals can be exported to one file and imported into any other pool.

The web app (Vite and React) is in `packages/web`:

```
npm run dev:web        # local dev server on http://localhost:5173
npm run build:web      # typecheck and production build into packages/web/dist
```

It deploys to Vercel from the repository root using `vercel.json`. Two developer pages under `/lab` verify passkey and wallet signing in real browsers; build with `VITE_LAB=off` to leave them out. `npm run live:browser` runs the passkey page in headless Chromium with a virtual authenticator (set `CHROME_PATH`).

Layout: `packages/core` (signing library), `packages/cli`, `packages/pool`, `packages/indexer`, `packages/web`, `contracts/batch`, `scripts/live`.

## Mocks

The product code contains none. Unit tests use data recorded from real testnet transactions, with stated exceptions: the passkey tests sign with a software authenticator (a real P-256 key made in memory, standing in for a browser), the browser check script drives Chromium's virtual authenticator (a software key store, because a headless machine has no platform authenticator), and the contract tests run in the Soroban test environment with authorization mocked (`mock_all_auths`). The pool tests read the chain through a small set of fixed readings (the same interface the real chain reader implements, so the tests run offline); the live pool script runs the real pool against the real chain. The Postgres adapter is exercised by the same storage tests only when `POOL_TEST_DATABASE_URL` points at a throwaway database; the SQLite adapter always is. Everything that needs the network is a live script, not a test.
