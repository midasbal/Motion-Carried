# Motion Carried

Treasury operations for Stellar teams. Several people approve a payout from their own devices. Each signer sees in plain words what the chain will do, recomputed on their own device from the bytes they sign, instead of taken from our server's word. The books are checked against the chain.

Built for Stellar Hacks: Full Orbit. Runs on the Stellar test network.

- Live app: https://motion-carried.vercel.app
- Hosted pool: https://motion-carried-production.up.railway.app (health at `/v1/health`)
- License: MIT

## What it does

- **Smart treasuries** on OpenZeppelin smart accounts (stellar-accounts 0.8.0) with passkey signers, threshold policies and spending limits, created from the browser.
- **Approve what you can read.** Every proposal is decoded from the signed bytes on the signer's device, and a second, independent implementation written in Rust and compiled to WebAssembly checks the same bytes again.
- **A lying pool is refused.** The device recomputes the proposal and refuses a pool that changes the payee, the amount or the digest. The app lets anyone watch this happen.
- **Payouts and batch payouts**, proposed, approved by the required signers and executed.
- **Standing orders**, through our own policy contract: approve one payment schedule once, and the chain pays only that token, payee and amount, once per period.
- **Governance changes**: add or remove a signer, change a threshold or a spending limit, set a rule's expiry, remove a rule, with lockout changes refused before anything is sent.
- **Books proved against the chain**: opening balance plus every movement equals the balance the chain reports. Audit packs can be downloaded and verified by anyone.
- **Housekeeping**: rent read and extended, archived entries restored, a signer-loss drill, private reads with read tokens.
- **Classic multisig treasuries** from the command line.

## Try it in five minutes

1. Open https://motion-carried.vercel.app. The first page recomputes a real payout on your device as it loads.
2. Press "Now let the pool lie" and watch your device refuse an altered pool answer.
3. Open the reference treasury and its proposals: a real treasury on the test network, read only.
4. Press "Make your own" for a guided route over the real pages: make passkeys on your device, create a treasury, fund it from the test faucet, propose, approve, execute, and see the books prove it.

No wallet is needed. On a device that cannot make passkeys, the same route can be walked read only on the reference treasury.

## How to run

You need Node 22.13 or newer in the 22 line, Node 24 or Node 26 (`.nvmrc` names 22), and internet access. `node --version` must show one of these before you start. Rust is optional: it is used only by the independent checker.

```
npm ci --ignore-scripts
npm run app
```

`npm run app` starts a pool on 127.0.0.1 with its own SQLite file, builds the web app and prints the address to open (`http://localhost:4173`). It needs no key, no secret and no setting, and uses the test network. Ctrl+C stops it.

The whole story from the command line, from creating a treasury to proving its books:

```
npm run story
```

It takes a few minutes and uses one faucet request on the test network. It builds the independent checker first if Rust is installed.

### Environment variables

None are needed to run the app or the story. `.env.example` lists every setting the pool, the web build and the command line read, each with its default and a one-line explanation.

### Command line

```
npm run carried -- --help
```

### Tests

```
npm test
cd contracts && cargo test --locked
```

`npm test` and the story have been run on Node 22.24, 24.23 and 26.14.

## Verify on chain (testnet)

Deployed contracts:

| Contract | Id | Code hash |
|---|---|---|
| Standing order policy (ours) | `CD52FNCPNXNVLVORXSEAFEKERU2UPPUPCH5SFGXJAUVR2OQSAOZBZ2VM` | `855c61b7dd0ab3f9a8865b8b1420563079aca861f76cfa698530add8bb02865a` |
| Batch contract (ours) | `CDVOUCY3X76GLF2XNQLBROWH4UN2YJR4PG5GOFFKSQ3SLDJIEGXNPAET` | `0117ad899cf91d63cc308fac7907771bbda6f9edc62a37b264331a9153f84a5f` |
| Ed25519 verifier | `CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4` | |
| WebAuthn verifier | `CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F` | |
| Threshold policy | `CAZ2WFUDXGX265LOEARFEOYYUL6F4BYWXZLGUAWZNJY3MRFPNLSZVS4S` | |
| Weighted threshold policy | `CDBYLFLUNPAYGE3AHZSMB4TFWECFCCHX6CJFMFO6HRPKK2W5PFU2LCKE` | |
| Spending limit policy | `CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5` | |

Both of our contracts rebuild byte for byte to the deployed code hashes from the recipe recorded in `contracts/` (the toolchain and build files there).

Reference treasuries (read only, their keys discarded):

- Smart treasury: `CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H`
- Classic multisig, 2 of 3: `GA5LIQHQSHWOCHZTBKGFKG7KUNLQUX7N4HHBE5OZD2IZM7SW2TJV3XRF`

Transactions:

- A payout of 1.2345678 XLM approved by two signers: [`157172010d5216e3d72c54f1e3ef9bea691045bad75b62ad2f371be28a80eef8`](https://stellar.expert/explorer/testnet/tx/157172010d5216e3d72c54f1e3ef9bea691045bad75b62ad2f371be28a80eef8)
- A standing order added to the smart treasury: [`0906eb472b1a83bf22afa15ee796e9419e0ef27e351aa80c603264ecc01d90f5`](https://stellar.expert/explorer/testnet/tx/0906eb472b1a83bf22afa15ee796e9419e0ef27e351aa80c603264ecc01d90f5)
- An archived entry restored through the app: [`93d0f770df0bd252d67cc66a2233cbb84495c99948b9fa9260081dfcce0acee3`](https://stellar.expert/explorer/testnet/tx/93d0f770df0bd252d67cc66a2233cbb84495c99948b9fa9260081dfcce0acee3)

## Command line only, by design

These are in the command line (`carried`) and not in the web app: approving with a key kept on your machine (`carried approve --key`), signing offline (`carried sign`), a wallet link for a classic proposal (`carried sep7`), moving a proposal with its approvals to another pool (`carried export`, `carried import`), creating and governing classic multisig treasuries (`carried treasury create classic`, `carried govern classic`), smart treasuries with `ed25519:` signers (`carried treasury create smart`), runs that wait for approvals (`carried run`), watching events (`carried watch`), webhooks (`carried webhook add`), a CSV statement (`carried books export`) and a list of treasuries on this machine (`carried treasury list`).

## Stated limits

- Test network only. Mainnet is read only (the app can inspect a mainnet account).
- The wallet button talks to the Varial extension through its published SDK, but it has never been tried with a real extension. Passkeys are the tested way to sign in the browser.
- The public Soroban RPC keeps about seven days of history, so chain checks of older smart treasury movements rely on the arithmetic and the signed proposals. Classic treasuries are checked against Horizon, which keeps the whole history.
- `cargo audit` reports two advisories in crates reached only through soroban-sdk's native test host. Neither is in any contract wasm.

## Repository

- `packages/core`: the shared library used by both the web app and the command line
- `packages/web`: the web app
- `packages/cli`: the command line (`carried`)
- `packages/pool`: the signature pool (HTTP, SQLite or Postgres)
- `packages/indexer`: chain reading for the books
- `contracts`: the standing order policy, the batch contract, the independent checker and their tests
- `scripts`: the live checks, the story and the demo
