import { Callout, CodeBlock, DocsTable, TextLink } from "../../design/kit/index.js";
import { TrustMap } from "../diagrams.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "device",
    title: "The device",
    body: (
      <>
        <p>
          A signer's device is the browser running the web app, or the command line program{" "}
          <code>carried</code>. Both call one library, <code>packages/core</code>, for every read,
          every check and every line of decode text, so the two never disagree about what a proposal
          does. The library is browser safe: it imports nothing from Node.
        </p>
        <p>
          Before a signer approves, the device does these things itself and takes nothing on the
          pool's word:
        </p>
        <ul>
          <li>
            <strong>Verifies what the pool sent</strong>: the proposal id, every signature payload
            and digest, every approval and the proposer's proof are recomputed (
            <code>verifyPoolProposal</code>). A mismatch is a refusal. See{" "}
            <TextLink href="/docs/fingerprint">The fingerprint</TextLink>.
          </li>
          <li>
            <strong>Decodes the signed bytes</strong> into plain words: who is paid, how much of
            which token, and what else the call changes about the treasury. The decode is computed
            from the authorization entry or the transaction, never copied from a field the pool
            supplied.
          </li>
          <li>
            <strong>Asks the independent checker</strong>, a second implementation in Rust, to
            compute the same hashes and the same list of payments and changes from the same bytes.
            The web app runs it as WebAssembly, and the command line runs a native program.
          </li>
          <li>
            <strong>Reads the chain</strong> and revalidates. The pool's status is never used to
            decide whether to execute.
          </li>
        </ul>
        <p>
          Signing happens on the device. A passkey is asked through the browser's WebAuthn API (
          <code>packages/web/src/signers/passkeys.ts</code>) and its private key never leaves the
          authenticator. The command line signs with an Ed25519 key kept in a local keystore (a file
          sealed with a passphrase, with scrypt and AES-256-GCM,{" "}
          <code>packages/cli/src/keystore.ts</code>) and can sign offline. A page never holds a
          signer's key: the only keys the web app makes are disposable paying keys, held in memory
          for one action and funded from the test network's faucet.
        </p>
        <p>
          The device also sends the transaction that executes an approved payout, and tells the pool
          which transaction it was, so the pool can read it from the chain.
        </p>
      </>
    ),
  },
  {
    id: "pool",
    title: "The signature pool",
    body: (
      <>
        <p>
          The pool (<code>packages/pool</code>) is an HTTP service. It stores and relays proposals
          and approvals, keeps books, and sends notifications. The endpoints are in{" "}
          <TextLink href="/docs/pool-api">The pool's API</TextLink>. A pool serves one network, the
          test network by default, and listens on 127.0.0.1 port 8787 when it is started with no
          configuration.
        </p>
        <h3>Where it keeps things</h3>
        <p>
          A SQLite file by default (<code>.motion-carried/pool.sqlite</code>), or Postgres when{" "}
          <code>DATABASE_URL</code> is set. Both sit behind one store interface, and the schema is
          versioned with numbered steps that only move forward (
          <code>packages/pool/src/schema.ts</code>
          ). The tables hold proposals, events, webhooks, deliveries, books and their movements, the
          transactions behind proposals, the private treasuries and the read tokens.
        </p>
        <h3>What it stores, and what it never holds</h3>
        <ul>
          <li>
            It stores proposals, each with the proof that a current signer made it, and the
            approvals added to them. All of it is public data: an approval is a signature over a
            digest.
          </li>
          <li>
            It stores webhook addresses and secrets sealed with a key it is given (
            <code>POOL_SECRET_KEY</code>, required when the data is in Postgres).
          </li>
          <li>
            It stores a read token only as the SHA-256 of its secret; the token itself is shown once
            at issue.
          </li>
          <li>Its events hold numbers only: no payee, amount or label is ever part of an event.</li>
          <li>
            It holds no signing key, never signs and never pays. Clients never send it a private
            key, and a proposal that looks like it holds a secret key is refused.
          </li>
        </ul>
        <h3>What it checks</h3>
        <p>
          The pool verifies a proposal before it stores it, and reads the chain to decide whether
          the person who made a proposal or an approval is a current signer of the treasury. It also
          reads the chain to learn whether a chunk's nonce was consumed, and to read the transaction
          a client names after executing. It is a relay with a record, and nothing else relies on it
          being honest: every client verifies what it gets back.
        </p>
        <Callout tone="note">
          A treasury can turn private reads on. Every read route of the pool then answers as it
          would for an address it knows nothing about, unless the request carries a valid read
          token, so a refusal never says that the address is private.
        </Callout>
        <p>
          The hosted pool is on Railway at{" "}
          <code>https://motion-carried-production.up.railway.app</code> (health at{" "}
          <code>/v1/health</code>). Writes from a browser are accepted from the pool's own web app
          only; programs send no <code>Origin</code>.
        </p>
      </>
    ),
  },
  {
    id: "stellar",
    title: "Stellar",
    body: (
      <>
        <p>
          Everything that moves money is on Stellar, and the chain is where a claim ends. The
          product uses three services of the test network and one of the main network:
        </p>
        <ul>
          <li>
            <strong>The Soroban RPC</strong> (<code>https://soroban-testnet.stellar.org</code>)
            simulates calls, reads contract and ledger entries, reads events and takes Soroban
            transactions. A second RPC, <code>https://soroban-rpc.testnet.stellar.gateway.fm</code>,
            is used to compare the books and as the pool's fallback when the first does not answer.
          </li>
          <li>
            <strong>Horizon</strong> (<code>https://horizon-testnet.stellar.org</code>) serves
            classic accounts, transaction lookups and the whole history of a classic treasury.
          </li>
          <li>
            <strong>Friendbot</strong> (<code>https://friendbot.stellar.org</code>) gives free test
            coins.
          </li>
          <li>
            <strong>Horizon of the main network</strong> (<code>https://horizon.stellar.org</code>)
            is read only. The product signs and sends on the test network only.
          </li>
        </ul>
        <p>
          The treasury itself is a smart account, an OpenZeppelin account contract, or a classic
          multisig account. A smart account checks each signature against the digest in its own
          authorization check and applies its rules, thresholds and spending limits, so the chain
          refuses an approval the rules do not allow whatever a pool said. The contracts are in{" "}
          <TextLink href="/docs/contracts">The contracts</TextLink>.
        </p>
        <Callout tone="limit">
          The public Soroban RPC keeps about seven days of history, so chain checks of older smart
          treasury movements rely on the arithmetic and the signed proposals. Classic treasuries are
          checked against Horizon, which keeps the whole history.
        </Callout>
      </>
    ),
  },
  {
    id: "indexer-and-checker",
    title: "The books indexer and the independent checker",
    body: (
      <>
        <h3>The books indexer</h3>
        <p>
          <code>packages/indexer</code> reads the chain for the books. For a smart treasury it scans
          the treasury's events through the RPC; for a classic account it scans its payments through
          Horizon. It folds the movements into a statement with an opening balance, every movement
          and a closing balance, and proves the closing balance against the balance the chain
          reports. Where a second RPC exists it compares the two and says what differs.
        </p>
        <p>
          The pool runs the indexer for the treasuries it was asked to keep books for (a signer
          registers a treasury), syncing a few at a time. <code>loadBooks</code>, the one function
          that builds a proved statement, is used by both the command line and the web app. On the
          test network it starts from the pool's stored movements and redoes the proof against the
          chain, or reads the chain itself when asked (<code>--direct</code> on the command line).
          See <TextLink href="/docs/books-and-audit-packs">The books and audit packs</TextLink>.
        </p>
        <h3>The independent checker</h3>
        <p>
          <code>contracts/digest-check</code> is a Rust crate that recomputes, from the official XDR
          types, the signature payload and the digest of a smart chunk, the transaction hash of a
          classic one, what is paid in either, and what changes about the treasury itself. It is
          asked by line and answers by line. The command line builds and asks a native program. The
          web app loads the WebAssembly build from the site, hashes it before it is compiled, and
          refuses a file whose SHA-256 is not the one the build recorded in{" "}
          <code>contracts/artifacts/digest_check.toolchain.json</code>. The comparison with the
          TypeScript decode is one function in <code>packages/core/src/independent.ts</code>, used
          by both. See <TextLink href="/docs/independent-checker">The independent checker</TextLink>
          .
        </p>
      </>
    ),
  },
  {
    id: "flows",
    title: "What flows between them",
    body: (
      <>
        <TrustMap />
        <DocsTable label="What flows between the parts and what each may do">
          <table>
            <caption>The flows and who may do what</caption>
            <thead>
              <tr>
                <th scope="col">From</th>
                <th scope="col">To</th>
                <th scope="col">What travels</th>
                <th scope="col">What the receiver may do with it</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Device</th>
                <td>Pool</td>
                <td>
                  A new proposal with the proof of a current signer; an approval session; the hash
                  of an executing transaction; a signed request to cancel, withdraw, register a
                  webhook, turn private reads on or off, issue or revoke a read token, or keep
                  books.
                </td>
                <td>
                  Store and relay it, after checking it against itself and the chain. It may refuse
                  it. It cannot create an approval, because it holds no key.
                </td>
              </tr>
              <tr>
                <th scope="row">Pool</th>
                <td>Device</td>
                <td>Proposals with their approvals, lists, statements, events, the Atom feed.</td>
                <td>
                  The device verifies all of it and trusts none of it. A changed payee, amount or
                  digest is refused.
                </td>
              </tr>
              <tr>
                <th scope="row">Device</th>
                <td>Stellar</td>
                <td>Reads, simulations and the signed transaction that executes a payout.</td>
                <td>
                  The chain applies the account's rules. Signing and sending are on the test network
                  only.
                </td>
              </tr>
              <tr>
                <th scope="row">Pool</th>
                <td>Stellar</td>
                <td>Reads only: signers and rules, ledger, nonces, transactions, movements.</td>
                <td>It records what the chain shows. It sends nothing.</td>
              </tr>
              <tr>
                <th scope="row">Device</th>
                <td>Checker</td>
                <td>Request lines made from the proposal's own bytes.</td>
                <td>
                  Answers with hashes, payments and changes. A disagreement with the decode is a
                  failed check.
                </td>
              </tr>
              <tr>
                <th scope="row">Pool</th>
                <td>A webhook receiver</td>
                <td>Signed event notifications, over https to a public host.</td>
                <td>The receiver verifies the signature. See the pool's API topic.</td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <p>
          No part of the product holds a signer's private key except the signer's own device. The{" "}
          <TextLink href="/docs/security-model">Security model</TextLink> topic says what each part
          trusts and what no part ever holds.
        </p>
      </>
    ),
  },
  {
    id: "layout",
    title: "Package layout",
    body: (
      <>
        <p>
          The repository is an npm workspace. The packages are in <code>packages/</code>, the
          contracts and the Rust checker in <code>contracts/</code>.
        </p>
        <CodeBlock
          label="Repository layout"
          code={`packages/core      the shared library: digests, decode, linter, proposals,
                   revalidation, create and govern planners, books, authority map;
                   also what a screen reads and prints. Browser safe.
packages/cli       the carried program, built on core
packages/pool      the signature pool (HTTP, SQLite or Postgres); holds no key
packages/indexer   chain reading for the books, and loadBooks
packages/web       the web app (Vite and React)
contracts/batch            the batch contract
contracts/standing-order   the standing order policy
contracts/digest-check     the independent checker (Rust; native and WebAssembly)
contracts/artifacts        the built wasm files and their recorded hashes
scripts            the live checks, the story and the demo
openapi.json       the pool's API, checked against its routes by a test`}
        />
        <p>
          There is one implementation of every read: the command line and the web app call the same
          core functions for the decode and its text, the books, the audit re-check, the authority
          map, rent health and open proposals. A screen puts its reading in core and keeps only its
          files, prompts and pages. A test fails if either side composes a payout, a governance
          change or a treasury creation itself.
        </p>
        <p>
          To run the parts on your own machine, see{" "}
          <TextLink href="/docs/run-it-yourself">Running it yourself</TextLink>.
        </p>
      </>
    ),
  },
];
