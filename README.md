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

`npm run demo` runs every live check in this repository against the Stellar test network and prints one table: each claim is a plain sentence, PASS or FAIL, and the evidence it saw (transaction links, ledger, proposal id). The exit status is 0 only if every claim passed. It makes one faucet request for a root account and creates every other account from that, so it needs no keys and no setup; the root key lives in memory for the run and is never written or printed. It takes about 25 minutes, most of it waiting for ledgers. `npm run demo -- --list` names the sets, `--only a,b` runs some, `--from NAME` runs one and everything after it. Each set is also a script of its own (`npm run live:pool`, `npm run live:cli`, and the others below) that prints the same table for its own claims.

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
carried verify | inspect     check a proposal, from a pool or a file (verify --xdr prints the raw transaction or authorization entry)
carried xray ADDRESS         who controls an account and what is risky about it (read only, testnet or mainnet)
carried treasury add | list  remember a treasury on this machine, X-ray first
carried treasury register    ask the pool to keep a treasury's books (smart treasuries: as soon as they exist)
carried books ADDRESS        the statement: every movement, a proof against the chain, dust, approvers, proposals
carried books export         the statement as CSV (stable columns, formula-safe cells)
carried audit pack | verify  one file for an auditor, and a check of it against the chain that says what no longer holds
carried payee add | list | remove   names for payees, kept only on this machine
carried preflight smart|classic   check a payee list against the chain, line by line, creating nothing
carried propose smart|classic   draft a payout from a payee list, show it, post it
carried rerun ID             draft a new payout from an earlier proposal's payees
carried adopt XDR            take an unsigned classic transaction made elsewhere into a proposal
carried approve | sign       approve with a key; or sign a file offline; or take in wallet-signed transactions (--signed-xdr)
carried slots                sequence slots of a classic treasury's open proposals
carried execute | export | import | cancel | withdraw | revoke
carried watch                follow a treasury's Atom feed
carried webhook add | list | remove
carried key new | import | list | show | remove
```

Every command that talks to a pool prints which one (`Pool: URL (network)`) before it does anything else. The hosted testnet pool is the default on testnet; `--pool URL` or `CARRIED_POOL` names another, and mainnet has no default.

### Payout lists

A payout is a list of payees, read strictly. Give it as a CSV file (`--payees-file payees.csv`), on the command line (`--payee ADDRESS:AMOUNT`, repeated, or one quoted `"address,amount,asset,memo"` per option), or both. The file has one payment per line:

```
address,amount,asset,memo
GDJWZJ2QL7CVOY3ENLFMFE7M5VMEIM7ESDIQAOJD5F7WEGK7M2ASTCPO,150.5,,invoice 2041
GB3BDPP5HOK5U7DGVKBPKKDZ6EWUIUEKFIZAE2ZMCCBJVG6TCBINIZFA,2000,USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN,id:77
```

- `address`: a `G` account, an `M` muxed account (classic or smart), or a `C` contract (smart only). A `C` or `W` address is refused for a classic treasury.
- `amount`: a plain positive decimal with at most seven places, such as `12`, `12.5` or `0.0000001`. Exponents, signs, thousands separators and anything past the seventh place are refused; an amount is never rounded.
- `asset` (optional, default `XLM`): `XLM`, `CODE:ISSUER`, or for a smart treasury a token contract address. `--asset` or `--token` sets the default for lines that name none. A smart payout moves one token (the rule that approves it names the token and its limit); a list of several assets is refused with the way out. A classic payout may mix assets.
- `memo` (optional, classic only): text up to 28 bytes, `id:NUMBER` or `hash:64HEX`. A transaction has one memo, so lines with different memos go in different transactions of the same proposal (each at most 100 operations). A smart payout takes no memo: pay an `M` address instead.
- A first line naming the columns (`address,amount,...` in any order) is optional. Blank lines and lines starting with `#` are skipped; a byte order mark is ignored; values may be quoted with `"` (doubled `""` inside).
- Every problem is reported at once, each with its line number (`Line 7: ...`), before the chain is asked anything. A repeated payment (same address, asset and memo) is flagged as a duplicate, not removed.

`carried preflight` and `carried propose` then ask the chain, in batched reads, whether each line would go through, and say so in plain words: the destination exists (or the line creates it, with `--create-accounts`, for an XLM line of at least 1 XLM on a classic treasury), has a trustline that the issuer has authorized and that has room, asks for a memo (SEP-29), is the asset's issuer, or is a contract that exists; whether the treasury holds enough after its reserve, selling offers and fees (classic) or within its spending limit (smart); whether each payee is new, and whether a new payee's address starts and ends like one already paid (look-alike). A failing line blocks creation until fixed or removed. The answer is advisory until the transaction runs, so it is checked again before execution. Payee names, if you keep any (`carried payee add`), stay on your machine (`~/.config/motion-carried/payees`, or `--payees-dir`); the pool is only ever told addresses. A payee counts as known when an executed proposal of the treasury in the pool paid it, when the treasury's own payment history on the chain shows it (classic), or when it is in that file; `carried execute` adds the addresses it has paid to the file, and checks the whole payout against the chain once more before it sends anything (`--skip-preflight` overrides, for a finding you have checked is wrong).

Keys. A secret key is never taken from an argument (an option named like a secret, or an argument shaped like one, is refused) and never from an environment variable. A key lives in a keystore, one file per key in `~/.config/motion-carried/keys` (or `--keys-dir`, or `CARRIED_KEYS_DIR`), sealed with a passphrase using scrypt and AES-256-GCM, mode 600 in a directory of mode 700 that only you own; a file with looser permissions, a link, a weakened cost setting or any change is refused. You use a key with `--key NAME`, which asks for the passphrase without echo. For automation on the test network only, `--key-stdin` reads a throwaway key from the first line of standard input and `--passphrase-stdin` the passphrase from the next; nothing is saved. The signing guard in the core library refuses any signature on the public network whatever way the key arrived.

Confirmation. Every command that signs prints the decode of what it will sign and asks. A routine action asks `y/N`; `--yes` answers it for automation. Anything that changes who controls the treasury or moves it more than a payout (a rule, signer or policy change, an upgrade, a power operation, any critical warning) and every `execute` and `revoke` needs the proposal's short id typed in; `--yes` is refused for them. The one unattended form is `--expect ID`, which must equal the short id the program recomputed itself from what it was shown, so a script pins exactly the proposal it was written for. With no terminal and neither flag, nothing is signed.

Offline signing. `carried export ID --out file.json` writes the proposal and its approvals; on a machine with no network, `carried sign file.json --key NAME --out me.sig.json` verifies it, decodes it and writes the signatures; `carried approve ID --signature-file me.sig.json` posts them from anywhere, after checking them against the proposal again.

The second implementation. `contracts/digest-check` is a small Rust program built on the official XDR types. For every smart proposal it rebuilds the authorization digest from the account, the context rule ids and the signature payload, and the signature payload from the authorization entry and the network; for a classic proposal it rebuilds the transaction hash. It shares no code with the TypeScript, and a test compares the two on every recorded proposal and on several hundred generated cases. It does not make `verify` independent of the proposal itself (both read the same fields), it does not read the transfer's meaning, and the account contract's own digest is a separate check made by simulation. Without a Rust toolchain `verify` says the check is unavailable and carries on.

### Books

`carried books ADDRESS` prints a treasury's statement: every movement of every asset, a running balance, and one proof per asset. The proof is arithmetic against the chain: the opening balance plus every movement must equal the balance the chain reports, at the same ledger. When it holds, it says so; when it does not, it says by how much and which ledgers are missing; it never fills a gap. The proof is recomputed on your computer from the movements and a balance you read yourself: the pool only supplies the movements it stored (`--direct` skips it, and mainnet always does).

- A smart treasury is read from contract events (every movement of a Stellar Asset Contract names the treasury; a token that is not one is only believed for its own contract). A classic account is read from Horizon's effects and its fee charges, from its creation: payments, path payments, offers it made that others filled, claimable balances, liquidity pool deposits and withdrawals, account merges, clawbacks, sponsored operations and fee bumps it paid. On the pool both are cross-checked: a smart treasury's balances and events against a second RPC (`POOL_RPC_URL_2`, by default a different operator's testnet RPC; both run the same software, so this is separate operation, not separate code), a classic account's effects against the contract events of the same transactions.
- Opening. A treasury registered when it was created opens at zero. One registered later cannot be proved from before it was registered: give a stated checkpoint (`--opening-file checkpoint.json`, a ledger and balances in base units, `{"ledger": 6320065, "balances": {"native": "250000000"}}`), and the statement proves what happened after it and says nothing before it is proved. `carried books checkpoint TREASURY --out checkpoint.json` reads every balance at one ledger and writes that file for you (add `--token CONTRACT` for tokens the treasury has not moved yet). A smart statement lists XLM, every token that moved and every token a checkpoint names.
- Dust. Small incoming transfers (at most 0.001 of the asset) are shown in their own bucket with their senders, flagged on their lines, and always counted in every sum. An address that only ever sent dust is treated as a poisoning suspect: paying it is a critical finding in `preflight` and `propose`, and a dust sender that starts and ends like an address you have paid is named in the statement's notes.
- Approvers. For every payment out the statement shows who approved it, read from the transaction itself: for a classic account the signatures matched against the signers and weights the account had at that moment (a four byte hint that fits two signers is resolved by checking the signature, and the note says so); for a smart account the signer map in its authorization entry, including passkeys, delegated accounts and the keys that signed a delegate's own entry. Each line is linked to its proposal by transaction hash, with the proposal number and id. A payment with no proposal is marked "made outside Motion Carried" (this is only said when the pool was asked).
- `carried books export ADDRESS --out books.csv` writes one row per movement under fixed columns: `date_utc, ledger, transaction, asset, kind, received, sent, balance_after, counterparty, muxed_id, dust, proposal_number, proposal_id, approvers, note`. Any text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading apostrophe, so a spreadsheet shows it as text.
- `carried audit pack ADDRESS --out audit.json` writes one file: the statement and its proof, the proposals behind the payments in the same signed format as `export` (each re-verifies alone), who approved each payment, and a list of what no pack can establish. A digest shows later edits; it is not a signature. `carried audit verify audit.json` trusts none of it: it checks the digest, redoes the arithmetic, verifies each proposal and approval, reads the movements again, recovers the approvers again and checks that the balance now is the pack's closing balance plus what moved since. Each check is `holds`, `failed` or `cannot-check` with the reason, and the exit status is 0 only when nothing failed.
- Registration. `carried treasury register ADDRESS [--from-ledger N --at-creation]` asks the pool to keep a treasury's books. It is open to anyone (the pool only reads public data), limited by a ceiling on how many treasuries a pool keeps (`POOL_MAX_TREASURIES`, default 500), a per address limit, and a check that the address is a real account or a smart account whose code the product knows. The earliest start the pool is ever given stands, so a late registration cannot hide history. `setupSafeTreasury` takes an `onDeployed` hook (`registerOnCreation(client)`) that registers a new treasury from the ledger before it existed.

What the books do not prove. A smart treasury's history comes from the RPC, which keeps about seven days: a treasury is fully covered only if the pool started reading within that window and never stopped for longer, and a start older than the window is recorded as a gap with the exact ledgers. The RPC cannot read old state, so a balance proof is made at the latest ledger the RPC reports at the moment of the request, with the movements summed to that same ledger. A classic account's full history comes from Horizon, which does not expose ledger metadata, so classic books are built from effects and fees and checked against the account's balances. Not covered: liquidity pool share balances by events (they are read from Horizon's effects for classic accounts only), the amount an issuer has in circulation (an issuing account holds none, and says so), and a token contract that announces false events or reports false balances (only a Stellar Asset Contract is identified by its own contract). Approvers are who signed, not who the person is.

Mainnet is read only and needs no pool: a classic account is read from Horizon in full, a smart account needs `--rpc URL` and the same window limits apply.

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
npm run live:payouts   # payout lists and preflight on both treasury kinds, a token that takes a fee, wallet-signed transactions, adoption, slots, X-ray
npm run live:books     # books: statements proved against the chain, approvers, proposal links, dust, CSV and audit packs on both treasury kinds
npm run live:artifacts # the shipped batch contract equals the registry's pinned hash, on chain and from a fresh build
```

The signature pool stores and relays proposals and approvals: it holds no key and never signs or pays. The only secrets it keeps are the webhook addresses and signing secrets of the notifications below, which can post into a team's channel and nothing more. Clients re-verify everything a pool returns that can be recomputed (the proposal id, every digest and payload, every signature, the creator's proof), so a pool cannot make a signer approve something other than what they are shown. A pool can still withhold or delay proposals, show a proposal made by someone who is not a signer (the creator proof is checked against the chain by the pool, not by the client), and call a chunk executed; `PoolClient` checks the chain by default and refuses that last one (pass `chain: false` to skip the check in an offline tool, or a `chain` option to name other endpoints). The pool itself records an execution only after reading the transaction from the chain, and a proposal's state is always decided from the chain, never from the pool's word.

An approval that was shared is a bearer authorization until its expiry: anyone holding it can use it. Withdrawing or cancelling in the pool removes it from the pool, it does not unsign. Both are asked for with a signature over a fixed message: a G key's signature, or a passkey assertion for a passkey signer. Classic proposals expire after 72 hours by default and can be revoked by consuming their sequence number; smart proposals last until their ledger expiry.

Start a pool locally with no configuration (testnet, data in `.motion-carried/pool.sqlite`, needs Node 22.13 or newer for the built-in SQLite):

```
npm run pool           # http://127.0.0.1:8787, check /v1/health
```

Variables: `DATABASE_URL` (Postgres, for hosting), `POOL_DB_CONNECTIONS` (size of the Postgres connection pool, default 5), `POOL_DB` (another SQLite file), `PORT` or `POOL_PORT`, `POOL_HOST`, `POOL_NETWORK`, `POOL_ALLOWED_ORIGINS` (comma separated list of web origins that may write from a browser; the default is the hosted web app and the local dev servers), `POOL_TRUSTED_HOPS` (the number of reverse proxies in front of the pool, so `X-Forwarded-For` is read from the right end; unset when the pool is reached directly, so it is ignored), `POOL_CLIENT_IP_HEADER` (a header that names the client, for example `x-real-ip` behind a proxy that sets it; takes precedence over the hop count) `POOL_RPC_URL` and `POOL_HORIZON_URL` (where the books read from), `POOL_RPC_URL_2` (a second RPC to compare with), `POOL_MAX_TREASURIES` (how many treasuries the pool keeps books for, default 500) and `POOL_DEBUG_HEADERS=1` (makes `/v1/health` echo the forwarding headers it received, for checking a proxy setup; leave it off otherwise). Reads are open to any origin because they hold public data that clients verify themselves; writes need a signature, and a browser from another origin is not answered on the preflight. Proposals that ended without any approval are deleted after 30 days; executed proposals and any proposal that ever received an approval are kept. A proposal with all its approvals can be exported to one file and imported into any other pool.

Notifications: the pool keeps one event log per treasury (proposal created, approval added with "n of m", ready, chunk executed, executed, authorization used on chain, stopped, expired, invalidated with a reason code, cancelled), written in the same transaction that stores each change, so the sweep and reads that notice a change produce events too. Events carry short ids, counts, the ledger and time and a transaction hash, never a payee, amount or label. `GET /v1/treasuries/{address}/feed.atom` serves them as an Atom feed. A current signer (G key or passkey, proving it over a message that names the treasury, the URL's digest and the time) can register up to five webhooks per treasury at `POST /v1/treasuries/{address}/webhooks` with `{url, format: "discord" | "slack" | "json", events?, includeLabels?, at, proof}` and remove one with a signed `DELETE` that names the hook's id (the id, not the URL, so a signer who never saw the URL can remove it). The list route shows an id, host and a short digest, format, status and the last delivery result, never the URL. A `json` webhook is signed: the secret comes back once at registration and each delivery carries `x-mc-event-id`, `x-mc-timestamp` and `x-mc-signature` (`v1=` plus the hex HMAC-SHA256 of `<timestamp>.<body>`). Deliveries are at least once, retried with growing waits, and a hook that fails eight times in a row is disabled until a signer registers it again. The pool only calls out to https hosts on port 443 that resolve to public addresses, checks that again on every delivery, follows no redirects and reads at most 1 KB of an answer. Messages link to a transaction on the public explorer when they have one, and to a proposal page only when `POOL_LINK_TEMPLATE` (with `{id}` and `{treasury}`) says where such pages are; it is empty because the web app has no proposal page yet. `POOL_PUBLIC_URL` gives the feed its own link. `POOL_ALLOW_LOOPBACK_WEBHOOKS=1` lets a webhook point at a receiver on the same machine for live checks and is refused by a hosted pool.

To host it on Railway, create a service from this repository with the Railway Postgres plugin and set: the build command to `npx tsc -b packages/pool`, the start command to `npm run pool:start`, the health check path to `/v1/health`, and the variables `NPM_CONFIG_IGNORE_SCRIPTS=true`, `RAILPACK_NODE_VERSION=22`, `RAILPACK_NODE_NPM_INSTALL=npm ci --ignore-scripts` (so the install is exactly the lockfile), `DATABASE_URL` (the Postgres service's private URL, by reference) and `POOL_CLIENT_IP_HEADER=x-real-ip`. Railway's edge replaces any `X-Forwarded-For` a client sends with `client, edge` (the edge address changes per request) and overwrites `X-Real-IP` with the real client address, so the pool counts clients by `x-real-ip` and leaves `POOL_TRUSTED_HOPS` unset; a hop count is the option for a host whose proxy chain has a fixed length. To check a setup on another host, set `POOL_DEBUG_HEADERS=1` once, read `client` and `forwarded` from `/v1/health` and remove it again. Railway sets `PORT`, and the pool then listens on all interfaces. The pool needs only the private database URL, so the database's public access can stay off.

The web app (Vite and React) is in `packages/web`:

```
npm run dev:web        # local dev server on http://localhost:5173
npm run build:web      # typecheck and production build into packages/web/dist
```

It deploys to Vercel from the repository root using `vercel.json`. Two developer pages under `/lab` verify passkey and wallet signing in real browsers; build with `VITE_LAB=off` to leave them out. `npm run live:browser` runs the passkey page in headless Chromium with a virtual authenticator (set `CHROME_PATH`).

Layout: `packages/core` (signing library), `packages/cli`, `packages/pool`, `packages/indexer`, `packages/web`, `contracts/batch`, `contracts/fee-token` (test only), `scripts/live`.

## Mocks

The product code contains none. Unit tests use data recorded from real testnet transactions, with stated exceptions: the passkey tests sign with a software authenticator (a real P-256 key made in memory, standing in for a browser), the browser check script drives Chromium's virtual authenticator (a software key store, because a headless machine has no platform authenticator), and the contract tests run in the Soroban test environment with authorization mocked (`mock_all_auths`). The pool tests read the chain through a small set of fixed readings (the same interface the real chain reader implements, so the tests run offline); the live pool script runs the real pool against the real chain, and also receives the signed webhook deliveries of a real smart payout and a real classic payout on a local receiver. The Postgres adapter is exercised by the same storage tests only when `POOL_TEST_DATABASE_URL` points at a throwaway database (the test drops and recreates its table, so never point it at a database a pool uses); the SQLite adapter always is. The command line tests drive the real program with a scripted terminal and standard input (there is no pseudo-terminal in the unit tests; the hidden prompt was checked by hand on one), and one test replaces `fetch` with a function that fails, to show that the offline commands never reach for the network; the live `sign` step goes further and runs inside an empty network namespace. The batch contract's compiled file is kept in `contracts/artifacts` so a clone without a Rust toolchain can run the batch checks; `npm run contracts:build` rebuilds it. `contracts/fee-token` is a deliberately misbehaving token (it takes one percent of every transfer and announces both movements), kept only so the live checks can show that a payout whose simulation disagrees with its decode is stopped; it is labelled test only in its source, its hash is not trusted by the registry, and no product code deploys it. The books tests use a recording of real testnet Horizon and RPC answers for five accounts (payments, offers, claimable balances, a liquidity pool, fee bumps and an issuer) replayed through the same reader interfaces the real chain readers implement; the live books script runs the real pool against the real chain. A treasury's second RPC check compares two public endpoints that run the same software, so it catches an endpoint that is stale or wrong, not a flaw in the software itself. The simulation check compares balance changes with the decode for Stellar Asset Contracts only; for any other token only its events are compared, and the answer says so. Everything that needs the network is a live script, not a test.
