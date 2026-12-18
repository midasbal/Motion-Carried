# Motion Carried

Treasury operations for Stellar teams: several people approve a payout from their own devices, each sees exactly what they are signing, and the books are checked against the chain.

This project is under active development. Full documentation will follow.

## Verify it yourself

From a fresh clone, with Node 22.13 or newer and no global installs:

```
npm ci --ignore-scripts
npm run build
npm run demo
```

`npm run demo` runs every live check in this repository against the Stellar test network and prints one table: each claim is a plain sentence, PASS or FAIL, and the evidence it saw (transaction links, ledger, proposal id). The exit status is 0 only if every claim passed. It makes one faucet request for a root account and creates every other account from that, so it needs no keys and no setup; the root key lives in memory for the run and is never written or printed. It takes about 18 minutes, most of it waiting for ledgers. `npm run demo -- --list` names the sets, `--only a,b` runs some, `--from NAME` runs one and everything after it. Each set is also a script of its own (`npm run live:pool`, `npm run live:cli`, and the others below) that prints the same table for its own claims.

To check a proposal yourself, without trusting the pool or this interface, use the command line:

```
npm run carried -- verify <proposal-id>            # fetched from the hosted test pool
npm run carried -- verify proposal.json            # a file made by `export`; no pool needed
npm run digest:build                               # optional, needs Rust: builds the second implementation
```

`verify` recomputes every payload, digest and transaction hash from the proposal's own contents, prints the full decode and the values to compare in a wallet, and, when the second implementation is built, asks it for the same digests (see below for what that does and does not prove). A smart payout's transfer decode is read by this program only; the chain's own simulation is the other check on it.

## Command line

`carried` is the command for everything a signer or an operator does with a pool. Run it with `npm run carried -- <command>` from the repository, or `npx carried <command>` after `npm install --ignore-scripts`; `carried help` lists the commands and `carried help <command>` explains one.

```
carried verify | inspect     check a proposal, from a pool or a file
carried propose smart|classic   draft a payout, show it, post it
carried approve | sign       approve with a key; or sign a file offline and post the signatures later
carried execute | export | import | cancel | withdraw | revoke
carried watch                follow a treasury's Atom feed
carried webhook add | list | remove
carried key new | import | list | show | remove
```

Keys. A secret key is never taken from an argument (an option named like a secret, or an argument shaped like one, is refused) and never from an environment variable. A key lives in a keystore, one file per key in `~/.config/motion-carried/keys` (or `--keys-dir`, or `CARRIED_KEYS_DIR`), sealed with a passphrase using scrypt and AES-256-GCM, mode 600 in a directory of mode 700 that only you own; a file with looser permissions, a link, a weakened cost setting or any change is refused. You use a key with `--key NAME`, which asks for the passphrase without echo. For automation on the test network only, `--key-stdin` reads a throwaway key from the first line of standard input and `--passphrase-stdin` the passphrase from the next; nothing is saved. The signing guard in the core library refuses any signature on the public network whatever way the key arrived.

Confirmation. Every command that signs prints the decode of what it will sign and asks. A routine action asks `y/N`; `--yes` answers it for automation. Anything that changes who controls the treasury or moves it more than a payout (a rule, signer or policy change, an upgrade, a power operation, any critical warning) and every `execute` and `revoke` needs the proposal's short id typed in; `--yes` is refused for them. The one unattended form is `--expect ID`, which must equal the short id the program recomputed itself from what it was shown, so a script pins exactly the proposal it was written for. With no terminal and neither flag, nothing is signed.

Offline signing. `carried export ID --out file.json` writes the proposal and its approvals; on a machine with no network, `carried sign file.json --key NAME --out me.sig.json` verifies it, decodes it and writes the signatures; `carried approve ID --signature-file me.sig.json` posts them from anywhere, after checking them against the proposal again.

The second implementation. `contracts/digest-check` is a small Rust program built on the official XDR types. For every smart proposal it rebuilds the authorization digest from the account, the context rule ids and the signature payload, and the signature payload from the authorization entry and the network; for a classic proposal it rebuilds the transaction hash. It shares no code with the TypeScript, and a test compares the two on every recorded proposal and on several hundred generated cases. It does not make `verify` independent of the proposal itself (both read the same fields), it does not read the transfer's meaning, and the account contract's own digest is a separate check made by simulation. Without a Rust toolchain `verify` says the check is unavailable and carries on.

## Development

Requirements: Node 22.13 or newer (`.nvmrc` pins 22) and npm 10.9 (`engines.npm`; there is no `packageManager` field on purpose, because Railway's builder would then install Corepack in front of every install). Rust (with `rustfmt` and the `wasm32v1-none` target) and the Stellar CLI are needed only for the contracts.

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
npm run live:cli       # the command line against a local pool: keystore, payouts, offline signing, webhooks, feed
```

The signature pool stores and relays proposals and approvals: it holds no key and never signs or pays. The only secrets it keeps are the webhook addresses and signing secrets of the notifications below, which can post into a team's channel and nothing more. Clients re-verify everything a pool returns that can be recomputed (the proposal id, every digest and payload, every signature, the creator's proof), so a pool cannot make a signer approve something other than what they are shown. A pool can still withhold or delay proposals, show a proposal made by someone who is not a signer (the creator proof is checked against the chain by the pool, not by the client), and call a chunk executed; `PoolClient` checks the chain by default and refuses that last one (pass `chain: false` to skip the check in an offline tool, or a `chain` option to name other endpoints). The pool itself records an execution only after reading the transaction from the chain, and a proposal's state is always decided from the chain, never from the pool's word.

An approval that was shared is a bearer authorization until its expiry: anyone holding it can use it. Withdrawing or cancelling in the pool removes it from the pool, it does not unsign. Both are asked for with a signature over a fixed message: a G key's signature, or a passkey assertion for a passkey signer. Classic proposals expire after 72 hours by default and can be revoked by consuming their sequence number; smart proposals last until their ledger expiry.

Start a pool locally with no configuration (testnet, data in `.motion-carried/pool.sqlite`, needs Node 22.13 or newer for the built-in SQLite):

```
npm run pool           # http://127.0.0.1:8787, check /v1/health
```

Variables: `DATABASE_URL` (Postgres, for hosting), `POOL_DB_CONNECTIONS` (size of the Postgres connection pool, default 5), `POOL_DB` (another SQLite file), `PORT` or `POOL_PORT`, `POOL_HOST`, `POOL_NETWORK`, `POOL_ALLOWED_ORIGINS` (comma separated list of web origins that may write from a browser; the default is the hosted web app and the local dev servers), `POOL_TRUSTED_HOPS` (the number of reverse proxies in front of the pool, so `X-Forwarded-For` is read from the right end; unset when the pool is reached directly, so it is ignored), `POOL_CLIENT_IP_HEADER` (a header that names the client, for example `x-real-ip` behind a proxy that sets it; takes precedence over the hop count) and `POOL_DEBUG_HEADERS=1` (makes `/v1/health` echo the forwarding headers it received, for checking a proxy setup; leave it off otherwise). Reads are open to any origin because they hold public data that clients verify themselves; writes need a signature, and a browser from another origin is not answered on the preflight. Proposals that ended without any approval are deleted after 30 days; executed proposals and any proposal that ever received an approval are kept. A proposal with all its approvals can be exported to one file and imported into any other pool.

Notifications: the pool keeps one event log per treasury (proposal created, approval added with "n of m", ready, chunk executed, executed, authorization used on chain, stopped, expired, invalidated with a reason code, cancelled), written in the same transaction that stores each change, so the sweep and reads that notice a change produce events too. Events carry short ids, counts, the ledger and time and a transaction hash, never a payee, amount or label. `GET /v1/treasuries/{address}/feed.atom` serves them as an Atom feed. A current signer (G key or passkey, proving it over a message that names the treasury, the URL's digest and the time) can register up to five webhooks per treasury at `POST /v1/treasuries/{address}/webhooks` with `{url, format: "discord" | "slack" | "json", events?, includeLabels?, at, proof}` and remove one with a signed `DELETE` that names the hook's id (the id, not the URL, so a signer who never saw the URL can remove it). The list route shows an id, host and a short digest, format, status and the last delivery result, never the URL. A `json` webhook is signed: the secret comes back once at registration and each delivery carries `x-mc-event-id`, `x-mc-timestamp` and `x-mc-signature` (`v1=` plus the hex HMAC-SHA256 of `<timestamp>.<body>`). Deliveries are at least once, retried with growing waits, and a hook that fails eight times in a row is disabled until a signer registers it again. The pool only calls out to https hosts on port 443 that resolve to public addresses, checks that again on every delivery, follows no redirects and reads at most 1 KB of an answer. Messages link to a transaction on the public explorer when they have one, and to a proposal page only when `POOL_LINK_TEMPLATE` (with `{id}` and `{treasury}`) says where such pages are; it is empty because the web app has no proposal page yet. `POOL_PUBLIC_URL` gives the feed its own link. `POOL_ALLOW_LOOPBACK_WEBHOOKS=1` lets a webhook point at a receiver on the same machine for live checks and is refused by a hosted pool.

To host it on Railway, create a service from this repository with the Railway Postgres plugin and set: the build command to `npx tsc -b packages/pool`, the start command to `npm run pool:start`, the health check path to `/v1/health`, and the variables `NPM_CONFIG_IGNORE_SCRIPTS=true`, `RAILPACK_NODE_VERSION=22`, `RAILPACK_NODE_NPM_INSTALL=npm ci --ignore-scripts` (so the install is exactly the lockfile), `DATABASE_URL` (the Postgres service's private URL, by reference) and `POOL_CLIENT_IP_HEADER=x-real-ip`. Railway's edge replaces any `X-Forwarded-For` a client sends with `client, edge` (the edge address changes per request) and overwrites `X-Real-IP` with the real client address, so the pool counts clients by `x-real-ip` and leaves `POOL_TRUSTED_HOPS` unset; a hop count is the option for a host whose proxy chain has a fixed length. To check a setup on another host, set `POOL_DEBUG_HEADERS=1` once, read `client` and `forwarded` from `/v1/health` and remove it again. Railway sets `PORT`, and the pool then listens on all interfaces. The pool needs only the private database URL, so the database's public access can stay off.

The web app (Vite and React) is in `packages/web`:

```
npm run dev:web        # local dev server on http://localhost:5173
npm run build:web      # typecheck and production build into packages/web/dist
```

It deploys to Vercel from the repository root using `vercel.json`. Two developer pages under `/lab` verify passkey and wallet signing in real browsers; build with `VITE_LAB=off` to leave them out. `npm run live:browser` runs the passkey page in headless Chromium with a virtual authenticator (set `CHROME_PATH`).

Layout: `packages/core` (signing library), `packages/cli`, `packages/pool`, `packages/indexer`, `packages/web`, `contracts/batch`, `scripts/live`.

## Mocks

The product code contains none. Unit tests use data recorded from real testnet transactions, with stated exceptions: the passkey tests sign with a software authenticator (a real P-256 key made in memory, standing in for a browser), the browser check script drives Chromium's virtual authenticator (a software key store, because a headless machine has no platform authenticator), and the contract tests run in the Soroban test environment with authorization mocked (`mock_all_auths`). The pool tests read the chain through a small set of fixed readings (the same interface the real chain reader implements, so the tests run offline); the live pool script runs the real pool against the real chain, and also receives the signed webhook deliveries of a real smart payout and a real classic payout on a local receiver. The Postgres adapter is exercised by the same storage tests only when `POOL_TEST_DATABASE_URL` points at a throwaway database (the test drops and recreates its table, so never point it at a database a pool uses); the SQLite adapter always is. The command line tests drive the real program with a scripted terminal and standard input (there is no pseudo-terminal in the unit tests; the hidden prompt was checked by hand on one), and one test replaces `fetch` with a function that fails, to show that the offline commands never reach for the network; the live `sign` step goes further and runs inside an empty network namespace. The batch contract's compiled file is kept in `contracts/artifacts` so a clone without a Rust toolchain can run the batch checks; `npm run contracts:build` rebuilds it. Everything that needs the network is a live script, not a test.
