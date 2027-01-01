<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/web/public/brand/wordmark-light.svg">
    <img src="packages/web/public/brand/wordmark.svg" alt="Motion Carried" width="360">
  </picture>
</p>

<p align="center">
  <img src="media/readme/lying-pool.png" alt="The example payout's page on the live app. The pool's answer was copied in the browser and the payee in the copy was changed to a different address. The first line of the result reads: Refused: the payee differs from what the entry authorizes. Below it the page shows the payee in the pool's answer and in the altered copy, says the pool's own unaltered answer passes the same check, and the independent Rust checker reports 3 of 6 comparisons disagree." width="900">
</p>

<p align="center"><sub>Captured on <a href="https://motion-carried.vercel.app/proposal/00188b1a0f6afad7783ba359d4b457d2dcfcab47526c68be3527e2a5ff5c0cd2?watch=lying-pool">the live app</a>: a copy of the pool's answer for a real, executed payout was given a different payee, and the visitor's own browser refused it. Press "Change the payee" there to see it happen on your device.</sub></p>

**Motion Carried is a shared treasury for Stellar teams, on OpenZeppelin smart accounts with passkeys and spending limits.** Several people approve a payout from their own devices. Before anyone approves, their device rebuilds the payout from the raw bytes they are about to sign and shows it in one plain sentence, so nobody has to take our server's word for what they sign. A second, independent implementation in Rust reads the same bytes again. The books are then proved against Stellar's own record, and anyone can check an audit pack in the browser.

Built for **Stellar Hacks: Full Orbit**. Runs on Stellar's **test network**: nothing here costs money.

[![CI](https://github.com/midasbal/Motion-Carried/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)
[![live app](https://img.shields.io/badge/live%20app-motion--carried.vercel.app-1f3a9c?labelColor=16140f)](https://motion-carried.vercel.app)
[![hosted pool](https://img.shields.io/badge/hosted%20pool-health-1c6a33?labelColor=16140f)](https://motion-carried-production.up.railway.app/v1/health)
[![Stellar test network](https://img.shields.io/badge/Stellar-test%20network-5b5546?labelColor=16140f)](#limitations)
[![OpenZeppelin stellar-accounts 0.8.0](https://img.shields.io/badge/OpenZeppelin-stellar--accounts%200.8.0-1f3a9c?labelColor=16140f)](packages/core/src/accounts/registry.ts)
[![Soroban SDK 30.0.0](https://img.shields.io/badge/Soroban%20SDK-30.0.0-1f3a9c?labelColor=16140f)](contracts/batch/Cargo.toml)
[![Rust 1.100.1](https://img.shields.io/badge/Rust-1.100.1-1f3a9c?labelColor=16140f)](contracts/rust-toolchain.toml)
[![TypeScript 7.0.2](https://img.shields.io/badge/TypeScript-7.0.2-1f3a9c?labelColor=16140f)](package.json)
[![Node 22 | 24 | 26](https://img.shields.io/badge/Node-22%20%7C%2024%20%7C%2026-1f3a9c?labelColor=16140f)](package.json)
[![License MIT](https://img.shields.io/badge/license-MIT-f5f1e7?labelColor=16140f)](LICENSE)

**Quick links:** [Live app](https://motion-carried.vercel.app) · [Watch your device catch a lie](https://motion-carried.vercel.app/proposal/00188b1a0f6afad7783ba359d4b457d2dcfcab47526c68be3527e2a5ff5c0cd2?watch=lying-pool) · [The example treasury](https://motion-carried.vercel.app/treasury/CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H) · [Check an audit pack](https://motion-carried.vercel.app/verify?pack=changed) · [Make your own](https://motion-carried.vercel.app/create) · [Docs](https://motion-carried.vercel.app/docs) · [Pool API (OpenAPI)](openapi.json)

> [!IMPORTANT]
> **Test network only.** The code refuses to sign on Stellar's main network; the main network is read only. Our two contracts have had no outside audit. Read [Limitations](#limitations) and [Security](#security) before drawing conclusions.

---

## Contents

- [What it does](#what-it-does)
- [Who it is for](#who-it-is-for)
- [Try it in five minutes](#try-it-in-five-minutes)
- [How a payout moves](#how-a-payout-moves)
- [The two checks on every approval](#the-two-checks-on-every-approval)
- [Books proved against the chain](#books-proved-against-the-chain)
- [Standing orders and governance](#standing-orders-and-governance)
- [For reviewers: each claim and where it is proved](#for-reviewers-each-claim-and-where-it-is-proved)
- [Architecture](#architecture)
- [Contracts and deployments](#contracts-and-deployments)
- [Run it yourself](#run-it-yourself)
- [In the app, or on the command line](#in-the-app-or-on-the-command-line)
- [Docs](#docs)
- [Security](#security)
- [Mocks and stand-ins](#mocks-and-stand-ins)
- [Limitations](#limitations)
- [What's next](#whats-next)
- [Repository layout](#repository-layout)
- [License and credits](#license-and-credits)

---

## What it does

A team keeps its money in one smart account on Stellar. Nobody can move it alone: a payout is proposed, the signers the rule requires approve it with their passkeys, and then anyone may send it. Motion Carried is the layer that makes each of those steps readable and checkable.

<p align="center">
  <img src="media/readme/landing.png" alt="The first screen of the live landing page: the Motion Carried stamp wordmark in the header, the headline Approve what you can read over a field of the example payout's real bytes, the sentence A shared treasury for Stellar teams, on OpenZeppelin smart accounts with passkeys and spending limits, and the main button Now let the pool lie, with a handwritten note: no wallet needed." width="900">
</p>

|                                    | What you get                                                                                                                                                                                                                                  | Where                                                     |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| **Smart treasuries**               | OpenZeppelin smart accounts (stellar-accounts 0.8.0) with passkey signers, threshold rules and spending limits, created from the browser. Four signers get payouts at 2 of 4 and changes at 3 of 4 by default, so one lost key stops neither. | App and command line                                      |
| **Approve what you can read**      | Every proposal is decoded from the bytes a signer signs, on that signer's device, into one plain sentence ("Send 1.2345678 XLM to GD3DW...WECK4"). A pool that changes the payee, the amount or the digest is refused.                        | App and command line                                      |
| **A second opinion**               | An independent implementation written in Rust, compiled to WebAssembly, reads the same bytes again and is compared with the decode the signer reads.                                                                                          | App (WebAssembly) and command line (native)               |
| **Payouts and batch payouts**      | Proposed, approved by the required signers and executed, with the missing confirmation named in one line.                                                                                                                                     | App and command line                                      |
| **Standing orders**                | Approve one payment schedule once; the chain itself then pays only that token, payee and amount, once per period, whoever presses send. Our own policy contract.                                                                              | App and command line                                      |
| **Governance**                     | Add or remove a signer, change a threshold or a spending limit, set or clear a rule's end, remove a rule. A change that would lock the team out is refused before anything is sent.                                                           | App and command line                                      |
| **Books proved against the chain** | Opening balance plus every movement equals the balance Stellar reports, per asset, with the difference shown. Audit packs download and verify in any browser.                                                                                 | App and command line                                      |
| **Housekeeping**                   | Rent read and extended, archived entries restored, a signer-loss drill, private treasuries behind read tokens, an Atom feed and signed webhooks (Discord, Slack or JSON).                                                                     | App and command line, webhooks on the command line        |
| **Classic multisig**               | Classic Stellar multisig accounts: the app reads them and pays from them; creating and governing them is on the command line.                                                                                                                 | Both, see [the table](#in-the-app-or-on-the-command-line) |

## Who it is for

|                       | The people who sign                                                                                    | The people who check                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Who**               | Founders, DAO stewards, grant committees and small finance teams who hold a shared treasury on Stellar | Auditors, accountants, treasurers and community members who have to trust the numbers                                                              |
| **Their problem**     | A multisig asks each signer to approve bytes they cannot read, shown by a server they cannot check     | A spreadsheet of payments proves nothing about what the chain actually did                                                                         |
| **What they do here** | Open the proposal, read one sentence their own device worked out, approve with a passkey               | Open the treasury's books, see each asset add up to Stellar's balance, or drop an audit pack on [Verify](https://motion-carried.vercel.app/verify) |
| **What they need**    | A browser that can make passkeys; no wallet, no extension, no seed phrase                              | A browser; nothing to install, nothing to sign                                                                                                     |

## Try it in five minutes

No wallet is needed for any of this, and nothing in steps 1 to 4 signs or sends anything.

1. **Watch your device catch a lie.** Open the [example payout](https://motion-carried.vercel.app/proposal/00188b1a0f6afad7783ba359d4b457d2dcfcab47526c68be3527e2a5ff5c0cd2?watch=lying-pool) and press "Change the payee", "Change the amount" or "Change the digest a signer would sign". The page copies the pool's real answer, changes one thing in the copy and runs the real check: the first line of the result names what was changed. This is the screenshot at the top of this page.
2. **Read the example payout.** The same page, from the top: what it pays in one sentence, its stage, the approvals it carried, and the green line that says your device rebuilt it from its raw bytes.
3. **Open the [example treasury](https://motion-carried.vercel.app/treasury/CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H).** A real treasury on the test network, read only: what it holds, "Proved against Stellar", its proposals as a list, then its books line by line.
4. **Check a file yourself.** [Verify](https://motion-carried.vercel.app/verify?pack=changed) opens a sample audit pack where one payee was changed, checks it against Stellar in your browser and names the line that fails. The [honest pack](https://motion-carried.vercel.app/verify?pack=honest) holds.
5. **Make your own.** "Make your own" on the first page starts a guided walk through the real pages: 7 steps, about 8 minutes, 4 requests for free test coins. You make four passkeys (three people and a backup), create the treasury, fund it, propose 1.5 XLM, approve with a second passkey, execute, and see the books prove it. Each button says what it will ask for before you press it.

<table>
  <tr>
    <td width="50%"><img src="media/readme/payout.png" alt="The example payout's page: PAYOUT, the title Q4 contractor payout, the sentence Send 1.2345678 XLM to GD3DW...WECK4. Approved under rule 2, a Paid badge, the stage Proposed, Approved, Paid, a green notice Paid: nothing is left to do, and a green notice Your device rebuilt this payout and checked it, with its fingerprint 00188b1a...0cd2."></td>
    <td width="50%"><img src="media/readme/treasury.png" alt="The example treasury's page: EXAMPLE TREASURY, its address CC4LX...YPT4H, a Read only example badge, a note that its passkeys were discarded, and a card: It holds 9,996.7654322 XLM and 98.5 WALK, Proved against Stellar, with Propose a payout switched off and its reason shown."></td>
  </tr>
  <tr>
    <td><sub>Step 2: the example payout, its stage and the device's own check.</sub></td>
    <td><sub>Step 3: the example treasury, what it holds and its proof.</sub></td>
  </tr>
</table>

<p align="center">
  <img src="media/readme/guide.png" alt="The guided walk's bar docked under the header: STEP 1 OF 7, See the claim, a seven-square progress mark with the first square filled, the button Next: Look at a real treasury, a quiet link Leave the guide, and the sentence You are reading the example treasury's real history, so nothing is sent and the faucet is not asked." width="900">
</p>
<p align="center"><sub>The guided walk's bar: one step, one sentence, one next action. On a device that cannot make passkeys, "Walk the same route on the example treasury" (shown here) walks the same steps on the example treasury's real history and sends nothing.</sub></p>

> [!TIP]
> **No passkey on this device?** Steps 1 to 4 need none. The creation page offers the read-only walk on the example treasury, and on the example treasury each action that needs a signer is switched off with its reason beside it.

---

## How a payout moves

```mermaid
sequenceDiagram
    autonumber
    participant A as Proposer
    participant P as Signature pool (holds no key)
    participant D as Each signer's device
    participant R as Rust checker (WebAssembly, in the same browser)
    participant S as Stellar test network
    A->>P: proposal: the authorization bytes, the plain sentence, a proof of who proposed
    D->>P: fetch the proposal and the approvals so far
    D->>D: rebuild account, expiry, call, payload and digest from the bytes
    alt the pool's stated proposal differs from the bytes
        D-->>D: refused, the field named in the first line, nothing shown to sign
    else it matches
        D->>R: the same bytes
        R-->>D: its own decode, compared field by field
        D->>D: passkey approves the digest
        D->>P: approval
    end
    Note over P,S: once the rule's approvals are in, anyone may send
    D->>S: the signed transaction (a key the page makes only to pay the fee)
    S-->>D: result, read back from the ledger it landed in
```

The pool is a relay and a memory. It stores proposals and approvals, keeps the books and sends notifications, but it never holds a key, never signs and never pays, and no client trusts its answers: each one is checked against its own signatures and the chain (see the [pool's API](openapi.json)).

## The two checks on every approval

|                            | The device's own check                                                                                | The independent checker                                                                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **What runs**              | The shared TypeScript library, in the signer's browser (or the command line)                          | A second implementation written in Rust, compiled to WebAssembly for the browser and native for the command line                                                      |
| **What it reads**          | The authorization bytes the signer is about to sign                                                   | The same bytes                                                                                                                                                        |
| **What it catches**        | A pool that lies: a stated account, expiry, call, payload or digest that differs from the bytes       | A mistake in our own decoder: the two implementations disagree                                                                                                        |
| **What happens**           | A changed answer is refused and the field is named in the first line; the page never shows it to sign | If the checker ran and disagreed, approving is blocked outright. If it could not run, approving is blocked unless the person ticks "Approve without the second check" |
| **What it does not claim** | It does not prove the site itself was not changed                                                     | It is not credited with catching a lying pool, and one site serves both, so it guards against a fault in one implementation, not a changed site                       |

<p align="center">
  <img src="media/readme/landing-checks.png" alt="The landing page's checks section: the headline Your own device does the checking, the line Five checks your device runs on the example payout before anyone signs, and a ring of five cards with the second in front: 2 of 5, The fingerprint, 3d5e5faa...ae0004a1, The code each passkey signs. Your device rebuilds it instead of trusting our server." width="900">
</p>

To check that the WebAssembly the site serves is the one this source builds, clone the repository and run `npm run digest:wasm -- --check`: it rebuilds the checker in a scratch folder and compares it with the hash recorded in [`contracts/artifacts/digest_check.toolchain.json`](contracts/artifacts/digest_check.toolchain.json). The page itself refuses a checker file whose hash is not that one.

---

## Books proved against the chain

Every treasury page shows its books per asset: each movement in plain words, the running total, and one line that says whether our books and Stellar's record agree.

<p align="center">
  <img src="media/readme/landing-books.png" alt="The landing page's books figure for the example treasury: Our books 9,996.7654322 XLM, added up from every payment, equals sign, They match, The chain 9,996.7654322 XLM, Stellar's own record at ledger 6459762. Below, how our books got there: started with 0, money in +10,000 XLM, money out -3.2345678 XLM (1 payout and 2 standing order payments), total 9,996.7654322 XLM, and the difference between the two: 0." width="900">
</p>

```mermaid
flowchart LR
    O["Opening balance<br/>0 XLM"] --> I["+ money in<br/>10,000 XLM"]
    I --> X["- money out<br/>3.2345678 XLM<br/>1 payout, 2 standing order payments"]
    X --> B["= our books<br/>9,996.7654322 XLM"]
    C["Stellar's balance<br/>9,996.7654322 XLM"] --> D{"difference"}
    B --> D
    D --> Z["0: proved"]
```

<table>
  <tr>
    <td width="50%"><img src="media/readme/books.png" alt="The example treasury's books on the live app: Proved: every asset listed adds up to the balance the chain reports. XLM: holds; WALK: holds. A ledger of 4 XLM movements: received 10000 from GAIH3ULL, sent 1.2345678 to GD3DWQHH, sent 1 to GCTG53X4 twice, running total 9996.7654322, then the green line Our books and Stellar's record agree: difference 0. Then 2 WALK movements."></td>
    <td width="50%"><img src="media/readme/verify-changed.png" alt="The Verify page after opening the sample pack with one payee changed: Recognised: an audit pack. A red notice: Something in this pack failed, do not rely on this pack. Below, every check of the pack: HOLDS for its digest, running balances, rebuilt statement, 3 proposals, asset names and opening; FAILED: 1 movement in the pack does not match the chain, with the counterparty in the pack and the one on the chain; HOLDS for the chain balance, the approvers and the payouts."></td>
  </tr>
  <tr>
    <td><sub>The example treasury's books: each asset, line by line, difference 0.</sub></td>
    <td><sub>Verify on a pack with one payee changed: every check listed, the failing line named.</sub></td>
  </tr>
</table>

An audit pack is one JSON file: the statement, the movements, the proposals with their approvals and a digest of the whole. Verify checks it again in the browser, line by line, against Stellar: the arithmetic, the rebuilt statement, every proposal's id and approvals, the asset names, the chain's balance and the approvers recovered from the transactions. It also says plainly what no pack can establish (a pack is a record made at one moment; approvers are who signed, not why).

<details>
<summary><b>The four sample packs</b></summary>

| Pack                                | What Verify says                                                                                                                              | Open it                                                                                     |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Classic treasury, honest            | It holds                                                                                                                                      | [`/verify?pack=honest`](https://motion-carried.vercel.app/verify?pack=honest)               |
| Classic treasury, one payee changed | It fails and names the movement                                                                                                               | [`/verify?pack=changed`](https://motion-carried.vercel.app/verify?pack=changed)             |
| Smart treasury, honest              | Its sums and signatures check out                                                                                                             | [`/verify?pack=smart-honest`](https://motion-carried.vercel.app/verify?pack=smart-honest)   |
| Smart treasury, one payee changed   | The changed payee is named while the public RPC still reaches back to the treasury's creation; after that the page keeps the pair as a record | [`/verify?pack=smart-changed`](https://motion-carried.vercel.app/verify?pack=smart-changed) |

The files are in [`packages/web/public/reference/`](packages/web/public/reference). The classic pair is checked against Horizon, which keeps the whole history, so it does not age.

</details>

---

## Standing orders and governance

**A standing order** is one context rule on the smart account, scoped to one token, with no signers and our [standing order policy](contracts/standing-order/src/lib.rs) as its only policy. It authorizes exactly `transfer(account, payee, amount)` on that token, no sooner than the next due time and never more than the agreed number of payments. Nobody holds a key for it: the payee, a keeper or a stranger may send each payment when it is due, and nothing but that payment is possible. A missed period is not caught up. The team's own governance adds the order and ends it; the policy has no admin and no upgrade path.

**Governance changes** are composed by one shared library for the app and the command line. Each change is decoded for every signer like a payout, with one sentence on who can act alone before and after. Lockout arithmetic lives in one place ([`classic/authority.ts`](packages/core/src/classic/authority.ts)), and a change that would leave the team unable to sign is refused before anything is sent. On the command line, a governance change needs its typed change id; `--yes` is refused for it.

---

## For reviewers: each claim and where it is proved

| Claim                                                                                  | Where to check it                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The device rebuilds the proposal from the bytes and refuses a pool that changed it     | Live: [the lying pool section](https://motion-carried.vercel.app/proposal/00188b1a0f6afad7783ba359d4b457d2dcfcab47526c68be3527e2a5ff5c0cd2?watch=lying-pool). Code: [`accounts/digest.ts`](packages/core/src/accounts/digest.ts), [`proposals/canonical.ts`](packages/core/src/proposals/canonical.ts) |
| A second, independent implementation reads the same bytes                              | [`contracts/digest-check`](contracts/digest-check), the one comparison in [`core/src/independent.ts`](packages/core/src/independent.ts), the browser loader [`web/src/data/independent.ts`](packages/web/src/data/independent.ts)                                                                      |
| The WebAssembly checker the page runs is the one this source builds                    | `npm run digest:wasm -- --check`; recorded hash in [`digest_check.toolchain.json`](contracts/artifacts/digest_check.toolchain.json)                                                                                                                                                                    |
| The app and the command line share one implementation of every read and every composer | [`scripts/one-implementation.test.ts`](scripts/one-implementation.test.ts) fails if either side builds its own                                                                                                                                                                                         |
| Both of our contracts match their deployed code                                        | Code hashes in [`contracts/artifacts`](contracts/artifacts) and [below](#contracts-and-deployments); the toolchain is pinned in [`rust-toolchain.toml`](contracts/rust-toolchain.toml)                                                                                                                 |
| A standing order can pay only its token, payee and amount, once per period             | [`contracts/standing-order/src/lib.rs`](contracts/standing-order/src/lib.rs) and its independent attack suite in [`contracts/standing-order-attacks`](contracts/standing-order-attacks)                                                                                                                |
| The books equal the chain                                                              | Live: the [example treasury](https://motion-carried.vercel.app/treasury/CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H) and [Verify](https://motion-carried.vercel.app/verify?pack=honest)                                                                                                   |
| No page stores a key                                                                   | [`web/src/data/keys-never-stored.test.ts`](packages/web/src/data/keys-never-stored.test.ts)                                                                                                                                                                                                            |
| Nothing signs on the main network                                                      | [`core/src/network.ts`](packages/core/src/network.ts) (`assertSigningAllowed`)                                                                                                                                                                                                                         |
| A private treasury answers as unknown without a valid read token                       | [`pool/src/auth.ts`](packages/pool/src/auth.ts)                                                                                                                                                                                                                                                        |
| Webhooks reach only public addresses                                                   | [`pool/src/ssrf.ts`](packages/pool/src/ssrf.ts) and its tests                                                                                                                                                                                                                                          |
| Every promise has a live claim on the test network                                     | [`AGENTS.md`](AGENTS.md), section "Where each promise is proved", and the scripts in [`scripts/live`](scripts/live)                                                                                                                                                                                    |

---

## Architecture

```mermaid
flowchart TB
    subgraph device["Each signer's device"]
        W["Web app (Vite, React)<br/>packages/web"]
        K["Passkey<br/>(WebAuthn)"]
        RW["Rust checker<br/>(WebAssembly)"]
    end
    CLI["carried command line<br/>packages/cli"]
    CORE["Shared library<br/>packages/core"]
    POOL["Signature pool<br/>packages/pool<br/>SQLite or Postgres, holds no key"]
    IDX["Books indexer<br/>packages/indexer"]
    subgraph stellar["Stellar test network"]
        SA["OpenZeppelin smart account"]
        POL["Policies: threshold, weighted,<br/>spending limit, standing order (ours)"]
        BAT["Batch contract (ours)"]
    end
    W --- CORE
    CLI --- CORE
    CORE --- IDX
    W -- "proposals, approvals, books" --> POOL
    CLI --> POOL
    K --> W
    RW --> W
    W -- "signed transactions, reads" --> SA
    SA --- POL
    SA --- BAT
    IDX -- "reads" --> stellar
```

| Part                                   | What it is                                                                                                                                                                           | Hosted at                                                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| [`packages/core`](packages/core)       | The signing library and everything a screen reads and prints: digests, decode, linter, proposals, create and govern planners, books, authority map, signer-loss drill. Browser safe. |                                                                                                                                      |
| [`packages/web`](packages/web)         | The web app: landing, treasury, proposal, create, propose, govern, rent, verify, private treasuries, passkeys, inspect and docs.                                                     | [motion-carried.vercel.app](https://motion-carried.vercel.app), with a strict Content-Security-Policy ([`vercel.json`](vercel.json)) |
| [`packages/pool`](packages/pool)       | The signature pool: HTTP, SQLite or Postgres, read tokens, Atom feed, signed webhooks. Described in [`openapi.json`](openapi.json).                                                  | [motion-carried-production.up.railway.app](https://motion-carried-production.up.railway.app/v1/health)                               |
| [`packages/indexer`](packages/indexer) | Reads the chain behind the books and builds one proved statement from a pool's movements or from the chain.                                                                          |                                                                                                                                      |
| [`packages/cli`](packages/cli)         | `carried`, the command line, on the same library.                                                                                                                                    |                                                                                                                                      |
| [`contracts`](contracts)               | The standing order policy, the batch contract, the independent checker and their tests.                                                                                              | Test network                                                                                                                         |

---

## Contracts and deployments

**Ours** are built from this repository; the others are OpenZeppelin's published contracts on the test network, used as they are.

| Contract                  | Source                                                       | Test network id                                                                                                                 |
| ------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Standing order policy     | ours, [`contracts/standing-order`](contracts/standing-order) | [`CD52FNCP...Z2VM`](https://stellar.expert/explorer/testnet/contract/CD52FNCPNXNVLVORXSEAFEKERU2UPPUPCH5SFGXJAUVR2OQSAOZBZ2VM)  |
| Batch contract            | ours, [`contracts/batch`](contracts/batch)                   | [`CDVOUCY3...NPAET`](https://stellar.expert/explorer/testnet/contract/CDVOUCY3X76GLF2XNQLBROWH4UN2YJR4PG5GOFFKSQ3SLDJIEGXNPAET) |
| Ed25519 verifier          | OpenZeppelin                                                 | [`CAAVTMCB...HKN4`](https://stellar.expert/explorer/testnet/contract/CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4)  |
| WebAuthn verifier         | OpenZeppelin                                                 | [`CC7EKIHQ...OM3F`](https://stellar.expert/explorer/testnet/contract/CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F)  |
| Threshold policy          | OpenZeppelin                                                 | [`CAZ2WFUD...VS4S`](https://stellar.expert/explorer/testnet/contract/CAZ2WFUDXGX265LOEARFEOYYUL6F4BYWXZLGUAWZNJY3MRFPNLSZVS4S)  |
| Weighted threshold policy | OpenZeppelin                                                 | [`CDBYLFLU...LCKE`](https://stellar.expert/explorer/testnet/contract/CDBYLFLUNPAYGE3AHZSMB4TFWECFCCHX6CJFMFO6HRPKK2W5PFU2LCKE)  |
| Spending limit policy     | OpenZeppelin                                                 | [`CC3CEYQA...NYPA5`](https://stellar.expert/explorer/testnet/contract/CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5) |

<details>
<summary><b>Full ids and the code hashes of our contracts</b></summary>

| Contract                  | Id                                                         | Code hash (sha256 of the wasm)                                     |
| ------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------ |
| Standing order policy     | `CD52FNCPNXNVLVORXSEAFEKERU2UPPUPCH5SFGXJAUVR2OQSAOZBZ2VM` | `855c61b7dd0ab3f9a8865b8b1420563079aca861f76cfa698530add8bb02865a` |
| Batch contract            | `CDVOUCY3X76GLF2XNQLBROWH4UN2YJR4PG5GOFFKSQ3SLDJIEGXNPAET` | `0117ad899cf91d63cc308fac7907771bbda6f9edc62a37b264331a9153f84a5f` |
| Ed25519 verifier          | `CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4` |                                                                    |
| WebAuthn verifier         | `CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F` |                                                                    |
| Threshold policy          | `CAZ2WFUDXGX265LOEARFEOYYUL6F4BYWXZLGUAWZNJY3MRFPNLSZVS4S` |                                                                    |
| Weighted threshold policy | `CDBYLFLUNPAYGE3AHZSMB4TFWECFCCHX6CJFMFO6HRPKK2W5PFU2LCKE` |                                                                    |
| Spending limit policy     | `CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5` |                                                                    |

Both of our contracts rebuild byte for byte to these code hashes from the recipe in [`contracts/`](contracts) (the toolchain files in [`contracts/artifacts`](contracts/artifacts) and [`rust-toolchain.toml`](contracts/rust-toolchain.toml)). The batch contract is stateless; the id above is a deployment of it, and `carried treasury create` can deploy one for a treasury from the same pinned code.

</details>

**Reference treasuries** (read only, their keys discarded):

| Treasury                             | Address                                                                                                                                                           | What it holds                                                 |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| The example smart treasury           | [`CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H`](https://motion-carried.vercel.app/treasury/CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H) | 4 proposals, all executed; XLM and a test token, books proved |
| The example classic multisig, 2 of 3 | [`GA5LIQHQSHWOCHZTBKGFKG7KUNLQUX7N4HHBE5OZD2IZM7SW2TJV3XRF`](https://motion-carried.vercel.app/treasury/GA5LIQHQSHWOCHZTBKGFKG7KUNLQUX7N4HHBE5OZD2IZM7SW2TJV3XRF) | The source of the classic sample packs                        |

**Transactions on the explorer:**

| What                                                       | Transaction                                                                                                                        |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| The example payout: 1.2345678 XLM approved by two passkeys | [`15717201...80eef8`](https://stellar.expert/explorer/testnet/tx/157172010d5216e3d72c54f1e3ef9bea691045bad75b62ad2f371be28a80eef8) |
| A standing order added to the example treasury             | [`0906eb47...1d90f5`](https://stellar.expert/explorer/testnet/tx/0906eb472b1a83bf22afa15ee796e9419e0ef27e351aa80c603264ecc01d90f5) |
| An archived entry restored through the app                 | [`93d0f770...0acee3`](https://stellar.expert/explorer/testnet/tx/93d0f770df0bd252d67cc66a2233cbb84495c99948b9fa9260081dfcce0acee3) |

---

## Run it yourself

> [!NOTE]
> **Node** 22.13 or newer in the 22 line, 24 or 26 (`engines` in [`package.json`](package.json); [`.nvmrc`](.nvmrc) names 22). `node --version` must show one of these. **Rust** is optional: it builds only the independent checker and the contracts, with the toolchain pinned in [`contracts/rust-toolchain.toml`](contracts/rust-toolchain.toml). Internet access is needed for the test network.

```bash
git clone https://github.com/midasbal/Motion-Carried.git
cd Motion-Carried
npm ci --ignore-scripts
npm run app          # a local pool on 127.0.0.1 with its own SQLite file, builds the web app, prints http://localhost:4173
```

`npm run app` needs no key, no secret and no setting, and uses the test network. Ctrl+C stops it.

```bash
npm run story                    # one treasury from creation to proved books on the command line, a few minutes, one faucet request
npm run carried -- --help        # the command line
npm run carried -- verify <proposal-id>     # recompute a proposal from its own contents
npm test                         # the offline unit tests
cd contracts && cargo test --locked         # the contracts
```

None of these needs an environment variable. [`.env.example`](.env.example) lists every setting the pool, the web build and the command line read, each with its default and one line on what it does. [CI](.github/workflows/ci.yml) runs the install, the type checks, Biome, the unit tests, the web build with its policy check, and the contract tests. The live checks on the test network (`npm run demo` and the `live:*` sets) send transactions and run outside CI.

---

## In the app, or on the command line

Everything the app promises can be done in the app. These live on the command line by design, and the app says so where they would be needed:

| On the command line only                           | Command                                                     |
| -------------------------------------------------- | ----------------------------------------------------------- |
| Approve with a key kept on your machine            | `carried approve --key`                                     |
| Sign offline                                       | `carried sign`                                              |
| A wallet link for a classic proposal (SEP-7)       | `carried sep7`                                              |
| Move a proposal with its approvals to another pool | `carried export`, `carried import`                          |
| Create and govern classic multisig treasuries      | `carried treasury create classic`, `carried govern classic` |
| Smart treasuries with `ed25519:` key signers       | `carried treasury create smart`                             |
| Runs that wait for approvals                       | `carried run`                                               |
| Watch events, add webhooks                         | `carried watch`, `carried webhook add`                      |
| A CSV statement                                    | `carried books export`                                      |
| The treasuries kept on this machine                | `carried treasury list`                                     |

---

## Docs

The app carries its own documentation at [/docs](https://motion-carried.vercel.app/docs): ten user topics, eight developer topics and What's next, each with its own address, with diagrams drawn in the app's own style.

<p align="center">
  <img src="media/readme/docs.png" alt="The docs page The fingerprint on the live app: a left index with two groups, User docs (What Motion Carried is, Make your own treasury, Approve a payout, Standing orders, The books and audit packs, Verify, Private treasuries, Rent, Safety and the test network, Questions) and Developer docs (Architecture, The fingerprint, The contracts, The pool's API, The command line), the article How a proposal's id and the digest a signer approves are built from its bytes, and an On this page list on the right." width="900">
</p>

| User docs                                                                                 | Developer docs                                                                        |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [What Motion Carried is](https://motion-carried.vercel.app/docs/what-is-motion-carried)   | [Architecture](https://motion-carried.vercel.app/docs/architecture)                   |
| [Make your own treasury](https://motion-carried.vercel.app/docs/make-a-treasury)          | [The fingerprint](https://motion-carried.vercel.app/docs/fingerprint)                 |
| [Approve a payout](https://motion-carried.vercel.app/docs/approve-a-payout)               | [The contracts](https://motion-carried.vercel.app/docs/contracts)                     |
| [Standing orders](https://motion-carried.vercel.app/docs/standing-orders)                 | [The pool's API](https://motion-carried.vercel.app/docs/pool-api)                     |
| [The books and audit packs](https://motion-carried.vercel.app/docs/books-and-audit-packs) | [The command line](https://motion-carried.vercel.app/docs/command-line)               |
| [Verify](https://motion-carried.vercel.app/docs/verify)                                   | [The independent checker](https://motion-carried.vercel.app/docs/independent-checker) |
| [Private treasuries](https://motion-carried.vercel.app/docs/private-treasuries)           | [Running it yourself](https://motion-carried.vercel.app/docs/run-it-yourself)         |
| [Rent](https://motion-carried.vercel.app/docs/rent)                                       | [Security model](https://motion-carried.vercel.app/docs/security-model)               |
| [Safety and the test network](https://motion-carried.vercel.app/docs/safety)              |                                                                                       |
| [Questions](https://motion-carried.vercel.app/docs/questions)                             | **Then:** [What's next](https://motion-carried.vercel.app/docs/whats-next)            |

For contributors, [`AGENTS.md`](AGENTS.md) holds the repository's hard rules and the live claim behind each promise.

<details>
<summary><b>On a phone</b></summary>

<p align="center">
  <img src="media/readme/phone-landing.png" alt="The landing page on a 390 pixel wide phone: the header folded to the wordmark, a menu button and Make your own; the field of bytes, the headline Approve what you can read, the sentence under it and the button Now let the pool lie." width="300">
</p>

</details>

---

## Security

| You trust                                      | You do not have to trust               | Why                                                                                                                                                                              |
| ---------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Your passkey and your device                   | The pool                               | The pool holds no key and never signs. Every answer it gives is checked on your device against its own signatures and the chain. A pool that changes a proposal is refused.      |
| OpenZeppelin's smart account and policies      | Our server's word on what you sign     | Your device rebuilds what you sign from the bytes; the plain sentence is computed there.                                                                                         |
| Our two contracts' code (no outside audit yet) | Whoever sends a standing order payment | The policy allows exactly one transfer to one payee per period, so the sender cannot change it.                                                                                  |
| The site that serves the page and the checker  |                                        | One site serves both, so the second check guards against a fault in one implementation, not a changed site. Clone and run `npm run digest:wasm -- --check` to check the checker. |

- **Keys.** The only keys a page makes are disposable keys that pay fees, held in memory; passkeys stay in the device or password manager. A test fails if a page stores a key ([`keys-never-stored.test.ts`](packages/web/src/data/keys-never-stored.test.ts)). No secret key or seed is in the repository; the live checks make throwaway test network keys at run time.
- **Network.** Signing is refused on the main network in code ([`network.ts`](packages/core/src/network.ts)); the main network is read only, for example on [/inspect](https://motion-carried.vercel.app/inspect), which reads a classic account from Horizon and stores nothing.
- **Private treasuries.** A signer can turn on private reads; then a read without a valid read token is answered exactly as for an address the pool does not know ([`auth.ts`](packages/pool/src/auth.ts)).
- **Webhooks.** JSON deliveries are signed, and the pool sends only to public addresses ([`ssrf.ts`](packages/pool/src/ssrf.ts)).
- **The page.** A strict Content-Security-Policy: scripts, styles, fonts and images only from the site itself, and connections only to the hosted pool, two test network RPCs, the test network's Horizon and faucet, and the main network's Horizon ([`vercel.json`](vercel.json)); a build whose policy does not match fails (`npm run build:web`).
- **Lockouts.** A governance change that would leave the team unable to sign is refused before anything is sent.

The docs' [Security model](https://motion-carried.vercel.app/docs/security-model) goes further.

## Mocks and stand-ins

The product itself uses no mocks: its pages read the real test network and the real hosted pool. The landing page's figures are read from the example treasury's recorded audit pack (one of the sample packs Verify checks against the chain), and its first card recomputes the example payout live. These stand-ins exist only in tests and live checks, and each is unavoidable there:

| Stand-in                                              | Where                                  | Why                                                                                                               |
| ----------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| A software authenticator for passkeys                 | Live browser checks                    | A headless browser has no fingerprint reader                                                                      |
| A local key where a wallet would sign                 | Live checks of the wallet path         | No real wallet extension has been used in any test (see [Limitations](#limitations))                              |
| `mock_all_auths`                                      | Most Rust contract tests               | Soroban's standard way to test contract logic apart from signatures; the attack suite runs against the built wasm |
| Recorded chain answers and small fake service objects | Unit tests                             | Unit tests run offline and fast                                                                                   |
| Fake webhook transports                               | Pool tests                             | No message leaves the machine in a test                                                                           |
| PGlite                                                | Pool tests of the Postgres store       | Runs Postgres in process, with no server                                                                          |
| The lying pool and a corrupted digest checker         | Live checks and the lying pool section | They are the adversary the checks exist to refuse; the page says it alters a copy in the browser                  |

## Limitations

- **Test network only.** The code refuses to sign on the main network. Our two contracts have had no outside audit.
- **The wallet button has never met a real wallet.** It talks to the Varial extension through its published SDK, but it has never been tried with a real extension. Passkeys are the tested way to sign in the browser.
- **History depth.** The public Soroban RPC keeps about seven days of history, so chain checks of older smart treasury movements rest on the arithmetic and the signed proposals. Classic treasuries are checked against Horizon, which keeps the whole history.
- **One site serves the page and the checker.** The second check guards against a fault in one implementation, not against a changed site; check the checker from a clone.
- **Rent.** A treasury's parts live only while their rent is paid. The app shows the time left and extends it, but does not extend it by itself.
- **Policies it reads.** The product reads four kinds of policy (threshold, weighted threshold, spending limit and the standing order). A rule of another kind is shown as unknown and never counted.
- **Some features are on the command line only**, listed [above](#in-the-app-or-on-the-command-line).
- **Dependency advisories.** `cargo audit` reports two advisories in crates reached only through soroban-sdk's native test host. Neither is in any contract wasm.

---

## What's next

The plan after the hackathon, drawn from what the repository shows today. It carries no dates.

|                                             | Next step                                                                                                                                                                                                                                                                                                   | Why it is within reach                                                                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The command line, in the app**            | Webhooks and watching, classic multisig create and govern, runs that wait for approvals, CSV statements, signers with a key instead of a passkey                                                                                                                                                            | The library under both is shared, so most of it is a page over functions that exist; the work is in the interface and in keeping its checks as strict as the command line's |
| **The main network**                        | An independent audit of our two contracts; the contracts deployed and pinned there with their code hashes; a production pool with its own database, backups, monitoring and an RPC of its own; key handling and incident processes; a deliberate, reviewed change of the signing rule and the site's policy | Each is a known piece of work; the repository holds none of them yet, and the code refuses the main network until then                                                      |
| **Limits we know**                          | A history source longer than seven days for old smart treasury movements; a real wallet extension tested end to end; rent extended on a schedule                                                                                                                                                            | Each is named in the app where it applies                                                                                                                                   |
| **More policies, read by the second check** | Teach the authority map, the decode and the independent checker new kinds of policy together                                                                                                                                                                                                                | The checker already reports any call it does not know as not read; each call it learns turns a "not read" into a comparison                                                 |
| **More ways to be told, and to approve**    | Email or push alongside Discord, Slack, signed JSON and the Atom feed; a phone-first approval view (one proposal, its decode, one button) opened from a notification                                                                                                                                        | Delivery goes through the same guard on what the pool may reach; the approval view is layout, not a new trust question                                                      |

---

## Repository layout

```text
packages/
  core/        the shared library: digests, decode, proposals, planners, books, authority map
  web/         the web app (Vite, React); public/reference holds the sample audit packs
  cli/         carried, the command line
  pool/        the signature pool: HTTP, SQLite or Postgres, read tokens, feed, webhooks
  indexer/     chain reading for the books
contracts/
  standing-order/          the standing order policy (ours, deployed)
  standing-order-attacks/  an independent attack suite against its built wasm
  batch/                   the batch contract (ours, deployed)
  digest-check/            the independent checker in Rust (native and WebAssembly)
  artifacts/               the pinned wasm files and their toolchain records
scripts/       the live checks on the test network, the story, the demo and the local app
media/readme/  the screenshots in this file, captured from the live app
openapi.json   the pool's HTTP API
```

---

## License and credits

**License:** [MIT](LICENSE).

**Built on:** [Stellar](https://stellar.org) and Soroban, [OpenZeppelin's Stellar smart accounts](https://github.com/OpenZeppelin/stellar-contracts) (stellar-accounts 0.8.0, used as published on the test network), the Stellar JavaScript SDK, React and Vite, and the libraries pinned in `package-lock.json` and `contracts/Cargo.lock`, each under its own licence.

**Screenshots:** every image in [`media/readme`](media/readme) was captured from [motion-carried.vercel.app](https://motion-carried.vercel.app) on 1 January 2027, with its real data from the test network and the hosted pool.

<p align="center"><sub>A test network product. Nothing here is financial advice.</sub></p>
