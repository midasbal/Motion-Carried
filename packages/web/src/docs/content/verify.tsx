import { Callout, DocsTable, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "what-you-can-give-it",
    title: "What you can give it",
    body: (
      <>
        <p>
          The <TextLink href="/verify">Verify</TextLink> page has one box and one file chooser. Type
          or paste into the box, or choose a file, then press <strong>Verify</strong>. Before it
          does anything, it says what it took your input to be, for example "Recognised: an audit
          pack."
        </p>
        <DocsTable label="What Verify accepts">
          <table>
            <caption>What Verify accepts and what it does with each</caption>
            <thead>
              <tr>
                <th scope="col">You give it</th>
                <th scope="col">What it does</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">
                  A proposal id or a transaction hash (64 characters of 0 to 9 and a to f)
                </th>
                <td>
                  Asks the pool for a proposal with that id first, then Stellar for a transaction
                  with that hash. A proposal is checked from its own signed bytes before anything of
                  it is shown. A transaction is shown with the proposal it belongs to, when there is
                  one.
                </td>
              </tr>
              <tr>
                <th scope="row">A treasury address (starts with G or C)</th>
                <td>
                  Gives you a link to open that treasury. If a C address turns out to be a token
                  contract and not a treasury, it says so.
                </td>
              </tr>
              <tr>
                <th scope="row">A transaction as text (base64)</th>
                <td>
                  Decodes it here, in words, for a classic account. It is not a proposal: nobody has
                  asked anyone to approve it.
                </td>
              </tr>
              <tr>
                <th scope="row">A proposal file (.json, exported from the command line)</th>
                <td>
                  Checks every part of the file again on your device, including each approval, and
                  shows the proposal only if it all verifies.
                </td>
              </tr>
              <tr>
                <th scope="row">An audit pack (.json)</th>
                <td>
                  Checks the pack against Stellar's record, line by line, and gives a verdict. See{" "}
                  <TextLink href="/docs/books-and-audit-packs">The books and audit packs</TextLink>.
                </td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <p>
          A file can be chosen or its text pasted. A file bigger than any real proposal file or
          audit pack is refused, so a hostile file cannot fill your browser's memory.
        </p>
        <Callout tone="never">
          Never paste a secret key. If the box sees one, it refuses it and does nothing with it.
          Verify never needs a key of yours.
        </Callout>
      </>
    ),
  },
  {
    id: "what-it-says",
    title: "What each result says",
    body: (
      <>
        <p>
          While it works, a notice says <strong>Checking</strong>. If the answer is slow, the page
          says it is still waiting and offers a retry.
        </p>
        <h3>A proposal</h3>
        <p>
          You see what it pays in plain sentences first. Under them: a line from the independent
          check, which is a second program that recomputes the same bytes; the proposal's status;
          and a link to open its page. Under <strong>Details</strong> are the full decode, the
          approvals so far, and each piece of the payout with its transaction on Stellar, if it has
          run. Where the pool numbers a proposal, that number is shown as the pool's, not signed,
          and different in another pool.
        </p>
        <h3>A transaction</h3>
        <p>
          Its ledger, when it closed, whether it succeeded, the account that sent it, the fee and
          how many operations it had. If a proposal led to it, that proposal is shown too. If the
          pool knows of no proposal behind it, it says so.
        </p>
        <h3>An audit pack</h3>
        <p>First comes one verdict:</p>
        <ul>
          <li>
            <strong>These books hold.</strong> Nothing failed, and every check could be made.
          </li>
          <li>
            <strong>Checked only in part.</strong> Nothing failed, but some checks could not be
            made, and are marked CANNOT CHECK.
          </li>
          <li>
            <strong>Something in this pack failed.</strong> Do not rely on it. The line marked
            FAILED says what differs.
          </li>
        </ul>
        <p>
          Then the whole result: every check with its mark, and what no pack can establish. When
          nothing failed and Stellar confirmed something of the pack, a{" "}
          <strong>Vouch for this pack</strong> part appears under it, for a signer of the treasury
          to attest it with a passkey.
        </p>
        <h3>When it cannot say</h3>
        <ul>
          <li>
            <strong>Verify cannot read this.</strong> It could not tell what you gave it. The line
            says why: not JSON, not a 64 character id, a muxed address, and so on.
          </li>
          <li>
            <strong>This could not be checked.</strong> It read the input but could not finish the
            check, for example a pack made for another network, or a proposal the pool has never
            heard of. The sentence says which. Nothing was guessed.
          </li>
          <li>
            <strong>The check could not finish.</strong> A read of Stellar or the pool failed. Press
            the retry button.
          </li>
        </ul>
        <p>
          A proposal file that does not verify shows nothing from the file at all. It says "This
          file did not verify" and why.
        </p>
      </>
    ),
  },
  {
    id: "on-your-device",
    title: "On your device, with no account",
    body: (
      <>
        <p>
          There is no sign-in and no account. Verify is a page of this site, and the checking runs
          in your own browser. It does not take the pool's word, or the file's, for anything. It
          works each answer out again from Stellar's record and from the signed bytes.
        </p>
        <ul>
          <li>
            For a <strong>proposal id</strong>, your browser asks the pool for the proposal, then
            recomputes its id, its fingerprint and every approval itself. A pool that sends
            something altered is refused.
          </li>
          <li>
            For a <strong>proposal file</strong>, the proposal comes from the file, not from the
            pool. Your browser checks every part of it, then reads the treasury's state from Stellar
            to say what it would do.
          </li>
          <li>
            For an <strong>audit pack</strong>, your browser reads Stellar only. The pool is not
            asked, and the file is not sent to us.
          </li>
        </ul>
        <p>
          The independent check is a second program, written separately in Rust and compiled to
          WebAssembly. It runs in your browser too. See{" "}
          <TextLink href="/docs/independent-checker">The independent checker</TextLink>. This site
          reads the test network, so a pack made for another network is not checked, and the page
          says so.
        </p>
        <Callout tone="note">
          The only servers Verify asks are the pool and Stellar's public servers, and only to look
          up what you gave it. It asks nothing of you in return: no name, no key, no sign-in.
        </Callout>
      </>
    ),
  },
  {
    id: "sample-packs",
    title: "Try it on a sample",
    body: (
      <>
        <p>
          Under the result, Verify carries four sample packs. Each has a{" "}
          <strong>Check it here</strong> button and a <strong>Download</strong> link. The honest one
          says it holds. The same pack with one payee changed says where, and fails.
        </p>
        <p>
          The classic treasury pair can be tried at any time. The passkey treasury pair is kept as a
          record: Stellar's public node no longer keeps history that far back, so its chain checks
          now say "cannot check", though its sums and signatures still verify. The page says so
          beside them.
        </p>
        <p>
          There is also a button in the box, <strong>Use the example payout's id</strong>, which
          fills it with the id of a real payout on the example treasury. If you followed the guided
          route and made your own payout, it offers <strong>Use your payout's id</strong> instead.
        </p>
        <p>
          An address of the form <code>/verify?pack=honest</code> opens the page and checks that
          sample at once. The names are <code>honest</code>, <code>changed</code>,{" "}
          <code>smart-honest</code> and <code>smart-changed</code>. The address never carries a file
          of yours or any other link.
        </p>
      </>
    ),
  },
];
