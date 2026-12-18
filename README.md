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
```

Layout: `packages/core` (signing library), `packages/cli`, `packages/pool`, `packages/indexer`, `packages/web`, `contracts/batch`, `scripts/live`.

## Mocks

The product code contains none. Unit tests use data recorded from real testnet transactions, with two stated exceptions: the passkey tests sign with a software authenticator (a real P-256 key made in memory, standing in for a browser), and the contract tests run in the Soroban test environment with authorization mocked (`mock_all_auths`). Everything that needs the network is a live script, not a test.
