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
npm run live:hardening # observations the safety checks rest on (unused entries, sequence bump, token approve)
npm run live:classic-delegate # a classic multisig account as one delegated signer of a smart treasury
npm run live:pool      # the signature pool: separate signer processes talking only through its HTTP API
```

The signature pool stores and relays proposals and approvals: it holds no key and never signs or pays. The only secrets it keeps are the webhook addresses and signing secrets of the notifications below, which can post into a team's channel and nothing more. Clients re-verify everything a pool returns that can be recomputed (the proposal id, every digest and payload, every signature, the creator's proof), so a pool cannot make a signer approve something other than what they are shown. A pool can still withhold or delay proposals, show a proposal made by someone who is not a signer (the creator proof is checked against the chain by the pool, not by the client), and call a chunk executed; `PoolClient` checks the chain by default and refuses that last one (pass `chain: false` to skip the check in an offline tool, or a `chain` option to name other endpoints). The pool itself records an execution only after reading the transaction from the chain, and a proposal's state is always decided from the chain, never from the pool's word.

An approval that was shared is a bearer authorization until its expiry: anyone holding it can use it. Withdrawing or cancelling in the pool removes it from the pool, it does not unsign. Both are asked for with a signature over a fixed message: a G key's signature, or a passkey assertion for a passkey signer. Classic proposals expire after 72 hours by default and can be revoked by consuming their sequence number; smart proposals last until their ledger expiry.

Start a pool locally with no configuration (testnet, data in `.motion-carried/pool.sqlite`, needs Node 22.13 or newer for the built-in SQLite):

```
npm run pool           # http://127.0.0.1:8787, check /v1/health
```

Variables: `DATABASE_URL` (Postgres, for hosting), `POOL_DB_CONNECTIONS` (size of the Postgres connection pool, default 5), `POOL_DB` (another SQLite file), `PORT` or `POOL_PORT`, `POOL_HOST`, `POOL_NETWORK`, `POOL_ALLOWED_ORIGINS` (comma separated list of web origins that may write from a browser; the default is the hosted web app and the local dev servers), `POOL_TRUSTED_HOPS` (the number of reverse proxies in front of the pool, so `X-Forwarded-For` is read from the right end; unset when the pool is reached directly, so it is ignored), `POOL_CLIENT_IP_HEADER` (a header that names the client, for example `x-real-ip` behind a proxy that sets it; takes precedence over the hop count) and `POOL_DEBUG_HEADERS=1` (makes `/v1/health` echo the forwarding headers it received, for checking a proxy setup; leave it off otherwise). Reads are open to any origin because they hold public data that clients verify themselves; writes need a signature, and a browser from another origin is not answered on the preflight. Proposals that ended without any approval are deleted after 30 days; executed proposals and any proposal that ever received an approval are kept. A proposal with all its approvals can be exported to one file and imported into any other pool.

Notifications: the pool keeps one event log per treasury (proposal created, approval added with "n of m", ready, chunk executed, executed, authorization used on chain, stopped, expired, invalidated with a reason code, cancelled), written in the same transaction that stores each change, so the sweep and reads that notice a change produce events too. Events carry short ids, counts, the ledger and time and a transaction hash, never a payee, amount or label. `GET /v1/treasuries/{address}/feed.atom` serves them as an Atom feed. A current signer (G key or passkey, proving it over a message that names the treasury, the URL's digest and the time) can register up to five webhooks per treasury at `POST /v1/treasuries/{address}/webhooks` with `{url, format: "discord" | "slack" | "json", events?, includeLabels?, at, proof}` and remove one with a signed `DELETE`. The list route shows an id, host and a short digest, format, status and the last delivery result, never the URL. A `json` webhook is signed: the secret comes back once at registration and each delivery carries `x-mc-event-id`, `x-mc-timestamp` and `x-mc-signature` (`v1=` plus the hex HMAC-SHA256 of `<timestamp>.<body>`). Deliveries are at least once, retried with growing waits, and a hook that fails eight times in a row is disabled until a signer registers it again. The pool only calls out to https hosts on port 443 that resolve to public addresses, checks that again on every delivery, follows no redirects and reads at most 1 KB of an answer. Messages link to a transaction on the public explorer when they have one, and to a proposal page only when `POOL_LINK_TEMPLATE` (with `{id}` and `{treasury}`) says where such pages are; it is empty because the web app has no proposal page yet. `POOL_PUBLIC_URL` gives the feed its own link. `POOL_ALLOW_LOOPBACK_WEBHOOKS=1` lets a webhook point at a receiver on the same machine for live checks and is refused by a hosted pool.

To host it on Railway, create a service from this repository with the Railway Postgres plugin and set: the build command to `npx tsc -b packages/pool`, the start command to `npm run pool:start`, the health check path to `/v1/health`, and the variables `NPM_CONFIG_IGNORE_SCRIPTS=true`, `RAILPACK_NODE_VERSION=22`, `RAILPACK_NODE_NPM_INSTALL=npm ci --ignore-scripts` (so the install is exactly the lockfile), `DATABASE_URL` (the Postgres service's private URL, by reference) and `POOL_CLIENT_IP_HEADER=x-real-ip`. Railway's edge replaces any `X-Forwarded-For` a client sends with `client, edge` (the edge address changes per request) and overwrites `X-Real-IP` with the real client address, so the pool counts clients by `x-real-ip` and leaves `POOL_TRUSTED_HOPS` unset; a hop count is the option for a host whose proxy chain has a fixed length. To check a setup on another host, set `POOL_DEBUG_HEADERS=1` once, read `client` and `forwarded` from `/v1/health` and remove it again. Railway sets `PORT`, and the pool then listens on all interfaces. The pool needs only the private database URL, so the database's public access can stay off.

The web app (Vite and React) is in `packages/web`:

```
npm run dev:web        # local dev server on http://localhost:5173
npm run build:web      # typecheck and production build into packages/web/dist
```

It deploys to Vercel from the repository root using `vercel.json`. Two developer pages under `/lab` verify passkey and wallet signing in real browsers; build with `VITE_LAB=off` to leave them out. `npm run live:browser` runs the passkey page in headless Chromium with a virtual authenticator (set `CHROME_PATH`).

Layout: `packages/core` (signing library), `packages/cli`, `packages/pool`, `packages/indexer`, `packages/web`, `contracts/batch`, `scripts/live`.

## Mocks

The product code contains none. Unit tests use data recorded from real testnet transactions, with stated exceptions: the passkey tests sign with a software authenticator (a real P-256 key made in memory, standing in for a browser), the browser check script drives Chromium's virtual authenticator (a software key store, because a headless machine has no platform authenticator), and the contract tests run in the Soroban test environment with authorization mocked (`mock_all_auths`). The pool tests read the chain through a small set of fixed readings (the same interface the real chain reader implements, so the tests run offline); the live pool script runs the real pool against the real chain, and also receives the signed webhook deliveries of a real smart payout and a real classic payout on a local receiver. The Postgres adapter is exercised by the same storage tests only when `POOL_TEST_DATABASE_URL` points at a throwaway database (the test drops and recreates its table, so never point it at a database a pool uses); the SQLite adapter always is. Everything that needs the network is a live script, not a test.
