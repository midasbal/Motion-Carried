import { Callout, CodeBlock, DocsTable, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "what-it-recomputes",
    title: "What it recomputes",
    body: (
      <>
        <p>
          The checker is a small Rust program in <code>contracts/digest-check</code> (crate{" "}
          <code>motion-carried-digest-check</code>, library <code>digest_check</code>, binary{" "}
          <code>digest-check</code>). It is a second code base for the same job as the TypeScript
          library: it is written against the official XDR types of the <code>stellar-xdr</code>{" "}
          crate, builds every structure as a typed value, serializes it with the crate and hashes
          it, and shares no code with <code>packages/core</code>.
        </p>
        <p>
          It answers one request line with one answer line. The requests are built in{" "}
          <code>packages/core/src/independent.ts</code> from a proposal's raw material, for each
          chunk in order.
        </p>
        <DocsTable label="The requests of the checker">
          <table>
            <caption>
              The requests the checker answers, and what it reads out of the signed bytes
            </caption>
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">Answer</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <code>entry</code>
                </td>
                <td>
                  Smart chunk. From the unsigned authorization entry and the network passphrase: the
                  signature payload, the digest every signer approves, and, read out of the entry's
                  own credentials, the account, the expiry ledger and the number of authorization
                  contexts, which must equal the number of rule ids.
                </td>
              </tr>
              <tr>
                <td>
                  <code>digest</code>
                </td>
                <td>
                  The digest alone, from an account, the rule ids and a signature payload. The
                  digest is the SHA-256 of the XDR of the map with the keys <code>account</code>,{" "}
                  <code>context_rule_ids</code> and <code>signature_payload</code>.
                </td>
              </tr>
              <tr>
                <td>
                  <code>classic</code>
                </td>
                <td>Classic chunk. The transaction hash, from the envelope and the passphrase.</td>
              </tr>
              <tr>
                <td>
                  <code>paid-entry</code>, <code>paid-classic</code>
                </td>
                <td>
                  What is paid: the token, the payee and the amount of every token transfer and
                  batch payout in a smart entry's call tree, and of every payment and account
                  creation in a classic transaction.
                </td>
              </tr>
              <tr>
                <td>
                  <code>orders-entry</code>
                </td>
                <td>The standing order rule changes a smart entry holds.</td>
              </tr>
              <tr>
                <td>
                  <code>governance-entry</code>, <code>governance-classic</code>
                </td>
                <td>
                  Every change the bytes make to the treasury itself: each call of a smart entry
                  that is not a payment, each operation of a classic transaction that is not a
                  payment or an account creation (<code>gov.rs</code>).
                </td>
              </tr>
              <tr>
                <td>
                  <code>version</code>
                </td>
                <td>
                  The source stamp: the SHA-256 of <code>lib.rs</code>, <code>gov.rs</code>,{" "}
                  <code>main.rs</code> and <code>wasm.rs</code>, in that order, embedded when the
                  file was built.
                </td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <p>
          The governance reading is written from the OpenZeppelin smart account and policy contracts
          and from our standing order policy, and it knows nothing of how the product composes a
          change. An item is a signer added or removed, a threshold, a limit, a weight, an expiry, a
          rule added, renamed or removed, a policy added or removed, or, for a classic transaction,
          a set options or a bump sequence. A call, contract or argument shape it does not know is
          reported as <code>notread</code>, never as agreement.
        </p>
        <Callout tone="note">
          The checker does not recompute the proposal id. The id is the SHA-256 of the canonical
          JSON of the proposal's fixed part, and every client recomputes it in TypeScript (see{" "}
          <TextLink href="/docs/fingerprint">The fingerprint</TextLink>). The checker recomputes
          what the id's digest and payload stand on, and what the signed bytes pay and change.
        </Callout>
      </>
    ),
  },
  {
    id: "how-they-are-compared",
    title: "How the two are compared",
    body: (
      <>
        <p>
          One comparison, <code>compareIndependent</code> in{" "}
          <code>packages/core/src/independent.ts</code>, is used by the command line and by the
          browser. It supplies the requests and reads the answers, and neither side starts a process
          or loads a file in it. The rows it produces, for each chunk, are:
        </p>
        <ul>
          <li>
            Smart: the signature payload, the digest, the account and the expiry ledger read from
            the signed entry, and that the number of rule ids equals the number of contexts. Each is
            compared with what the proposal records.
          </li>
          <li>Classic: the transaction hash, compared with what the proposal records.</li>
          <li>
            What is paid, the standing order rule changes and the changes to the treasury itself.
            These are compared with the decode a person reads of the chunk (the structured data of
            its lines), so a decode that shows something the bytes do not, or hides something they
            do, disagrees with the checker.
          </li>
        </ul>
        <p>There are three outcomes, and each stops the approval differently.</p>
        <ul>
          <li>
            <strong>Disagreement.</strong> Any row that differs. The approval is refused with no way
            past it: "The independent check disagrees with this proposal", nothing is signed.
          </li>
          <li>
            <strong>Not read.</strong> The checker reported a part as <code>notread</code>. That is
            not a disagreement and not an agreement: nothing recomputed that part. The app blocks
            approving until the person ticks "Approve without the second check". The command line
            says so and goes on, unless it was asked for <code>--require-independent</code>.
          </li>
          <li>
            <strong>Not run.</strong> No checker was built, the file could not be loaded, or the
            browser has no WebAssembly. Nothing was compared and nothing is claimed. The app blocks
            approving until the box is ticked. The command line says so and goes on, unless it was
            asked for <code>--require-independent</code>, and then it refuses to sign.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "in-the-browser",
    title: "On your device, as WebAssembly",
    body: (
      <>
        <p>
          The same Rust source is compiled to WebAssembly and shipped with the app. The page loads
          it, hashes it, and only then asks it anything.
        </p>
        <h3>Building the file</h3>
        <CodeBlock label="Build it and record it" code={"npm run digest:wasm"} />
        <p>
          <code>scripts/digest-wasm.ts</code> runs{" "}
          <code>
            cargo build --release --locked --target wasm32-unknown-unknown -p
            motion-carried-digest-check --lib
          </code>{" "}
          with the cargo home, the Rust sysroot and the contracts folder remapped to fixed paths, so
          the file does not depend on where it was built. It writes{" "}
          <code>contracts/artifacts/digest_check.wasm</code> and a record next to it,{" "}
          <code>contracts/artifacts/digest_check.toolchain.json</code>, with the file's SHA-256, the
          source stamp and the compiler, target and command that made it. There is no binding
          generator: <code>wasm.rs</code> exports three plain functions and the page talks to them
          through the module's memory. <code>alloc(n)</code> gives a block to write a request into,{" "}
          <code>answer_line(ptr, n)</code> reads the request and returns a block holding the
          answer's length as four little endian bytes and then its UTF-8 text, and{" "}
          <code>release(ptr, n)</code> frees a block. The module reads no clock, no random source
          and no network.
        </p>
        <CodeBlock
          label="Rebuild it and compare byte for byte"
          code={"npm run digest:wasm -- --check"}
        />
        <p>
          The check rebuilds the file in a scratch folder and says whether it is the shipped file. A
          different compiler makes a different file, so on a machine without the recorded compiler,
          or without the target installed, it says why it did not compare instead of failing.
        </p>
        <h3>Loading it</h3>
        <ol>
          <li>
            <code>packages/web/src/data/independent-asset.ts</code> imports the file from{" "}
            <code>contracts/artifacts</code>, which the build emits with a hashed name, and embeds
            the record's SHA-256 and source stamp. The file is fetched from the same site as the
            page.
          </li>
          <li>
            <code>packages/web/src/data/independent.ts</code> refuses anything that is not a
            WebAssembly file, computes its SHA-256 with the browser's own crypto and compares it
            with the record. A file that is not the recorded one is a failed check, and is not
            compiled.
          </li>
          <li>
            It instantiates the module, asks <code>version</code>, and compares the answer with the
            recorded source stamp. It then asks the same request lines the command line asks a
            native program and reads them with the same comparison.
          </li>
          <li>
            If the file is not ready within 20 seconds, or cannot be fetched or started, the check
            is reported as not run, with the reason, and is tried again on the next proposal.
          </li>
        </ol>
        <p>
          The site's content security policy allows this with one addition,{" "}
          <code>'wasm-unsafe-eval'</code> in <code>script-src</code> (<code>vercel.json</code>).{" "}
          <code>npm run build:web</code> ends with <code>npm run check:web</code>, which fails when
          the built file and the record disagree. The check runs on the proposal page before an
          approval, in the payout and rules drafting pages, and in the "Watch this device refuse a
          lying pool" section of a proposal.
        </p>
      </>
    ),
  },
  {
    id: "on-the-command-line",
    title: "On the command line",
    body: (
      <>
        <p>
          The native program is built with cargo, and Rust is optional for everything else in the
          repository.
        </p>
        <CodeBlock label="Build the native checker" code={"npm run digest:build"} />
        <p>
          That is <code>cargo build --release --locked -p motion-carried-digest-check</code> in{" "}
          <code>contracts</code>, and it writes <code>contracts/target/release/digest-check</code>.
          When it exists, <code>carried verify</code>, <code>carried approve</code> and{" "}
          <code>carried sign</code> run it on every proposal they handle.{" "}
          <code>--digest-bin PATH</code> names another binary, and a path given on purpose is the
          only one tried. <code>--require-independent</code> refuses when the check could not run. A
          binary built from older source than the files in the repository reports another stamp and
          is refused as stale. Without the binary the command says the check is not built, and a
          script that must not go on without it passes <code>--require-independent</code>.
        </p>
        <p>
          The program reads one request per line from standard input and writes one answer per line,
          so it can be asked by hand. A line it cannot answer prints <code>error:</code> and the
          reason.
        </p>
        <CodeBlock
          label="Ask the native checker for its source stamp"
          code={"echo version | contracts/target/release/digest-check"}
        />
        <p>
          <code>carried verify PROPOSAL --xdr</code> prints the raw material a request is made from,
          and <code>carried help verify</code> lists the rest of its options. See{" "}
          <TextLink href="/docs/command-line">The command line</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "vectors-and-tests",
    title: "Vectors and tests",
    body: (
      <>
        <p>
          Three implementations answer the same requests: the TypeScript library, the native program
          and the WebAssembly build. They are held to one published file,{" "}
          <code>contracts/digest-check/vectors.json</code>, which lists inputs and the answers every
          implementation must give. Each runs it in its own test:
        </p>
        <ul>
          <li>
            <code>packages/core/src/vectors.test.ts</code>, for the TypeScript library.
          </li>
          <li>
            <code>contracts/digest-check/tests/vectors.rs</code>, for the native program (
            <code>npm run contracts:test</code>).
          </li>
          <li>
            <code>scripts/vectors.test.ts</code>, for the WebAssembly build.
          </li>
          <li>
            <code>scripts/differential.test.ts</code>, which feeds proposals and digests generated
            from a seed to the library, the WebAssembly build and the native program, and requires
            every digest and every list of payments to be the same.
          </li>
        </ul>
        <p>
          The file is generated from a seed by <code>npm run vectors</code>, and{" "}
          <code>npm run vectors -- --check</code> says whether the file on disk is what the seed
          gives. The tests that need the compiled checker skip when it is not built, and say so.
        </p>
      </>
    ),
  },
  {
    id: "what-agreement-means",
    title: "What agreement means",
    body: (
      <>
        <p>
          When the two agree, the hashes a signer's approval stands on, what the signed bytes pay
          and what they change about the treasury were each computed twice, by code that shares
          nothing, and came out the same. A fault in one of them (a bug in the decode, the digest or
          the hash code, or in a library) would have to be made in the other in the same way to go
          unnoticed.
        </p>
        <p>It does not mean any of these.</p>
        <ul>
          <li>
            <strong>That the payment is the one you meant.</strong> It says the bytes do what the
            decode says. Whether the payee and the amount are right is for the signers to judge,
            which is why the decode is shown in plain words first.
          </li>
          <li>
            <strong>That everything was read.</strong> A call or an operation the checker does not
            know is reported as not read and is never an agreement. The checker also does not read
            the sentences a person reads, and does not work out how an amount displays in a token's
            decimals.
          </li>
          <li>
            <strong>That the inputs are independent.</strong> The call tree comes from the same
            proposal, and the rule ids are the signers' choice: they are not in an unsigned entry.
            That the account contract computes the same digest itself is checked separately, by a
            read only simulation of its <code>auth_digest</code>.
          </li>
          <li>
            <strong>That the site is honest.</strong> A site that served a changed page and a
            changed checker together would pass its own check, because both come from the same site.
            The page hashes the file against a record that ships in the same build. A signer who
            must be safe from that rebuilds the file with{" "}
            <code>npm run digest:wasm -- --check</code> and compares the hash, or runs the native
            program from a clone.
          </li>
        </ul>
        <Callout tone="limit">
          The "Watch this device refuse a lying pool" section of a proposal shows the device's check
          refusing an altered pool answer. It does not prove that this site itself was not changed.
        </Callout>
        <p>
          What each part of the product is trusted with is in{" "}
          <TextLink href="/docs/security-model">Security model</TextLink>, and the page that checks
          a proposal without an account is <TextLink href="/verify">Verify</TextLink>.
        </p>
      </>
    ),
  },
];
