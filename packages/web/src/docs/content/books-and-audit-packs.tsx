import { Callout, DocsTable, TextLink } from "../../design/kit/index.js";
import { BooksAddUp } from "../diagrams.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "the-books",
    title: "What the books are",
    body: (
      <>
        <p>
          Every treasury has books. They list each movement of money in and out, asset by asset:
          what was received, what was sent, the fees, and the balance after each line. You find them
          on the treasury's page, under <strong>Books</strong>.
        </p>
        <p>
          The pool, our server, keeps a book for each treasury it knows. A treasury made on this
          site is registered with the pool when it is created. The pool's indexer reads Stellar for
          it and keeps it up to date. When you open the page, your browser reads the pool and
          Stellar and checks the two against each other. You can keep using the rest of the page
          while it does.
        </p>
        <p>The page shows the books in three ways:</p>
        <ul>
          <li>
            A stamp on top: <strong>Proved against Stellar</strong> or <strong>Not proved</strong>.
          </li>
          <li>One line for each asset, with what its proof says.</li>
          <li>The statement itself: every movement, with who approved each payment.</li>
        </ul>
        <p>
          A payment that came from a proposal shows who approved it. A payment sent under a standing
          order says so. Only assets that have moved are listed. A token the treasury holds but has
          never moved is not part of the proof.
        </p>
        <h3>Small incoming transfers</h3>
        <p>
          Anyone can send a treasury a tiny amount. The books count these, but show them apart, as
          "dust". When many tiny transfers come from one sender in one day, they can be folded into
          one row that keeps their exact count and total. The books also compare the senders of
          small transfers with the payees the treasury has paid, and warn about look-alike
          addresses. That is a known trick: a scammer sends a tiny amount from an address that looks
          like one you pay, hoping you copy it next time.
        </p>
        <p>
          The same books feed a spending report. On the treasury page you can take what was paid, by
          payee, by month, quarter or year, as a CSV or a JSON file.
        </p>
      </>
    ),
  },
  {
    id: "adding-up",
    title: "How the books add up against Stellar",
    body: (
      <>
        <p>
          The proof is one sum. The opening balance, plus every movement, must equal the balance
          that Stellar itself reports for that asset, read at the same ledger. If it does, the books
          are proved for that asset. If one movement is missing, or one amount is wrong, the sum
          does not come out, and the page says so.
        </p>
        <BooksAddUp />
        <p>
          The books also compare their movements with a second public node, and say which host it
          was. If the two nodes disagree about an amount, a payee or a count, that is named.
        </p>
        <p>Each asset line ends with one of these words:</p>
        <DocsTable label="What each proof word says">
          <table>
            <caption>What each proof word says</caption>
            <thead>
              <tr>
                <th scope="col">Word</th>
                <th scope="col">What it says</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">holds</th>
                <td>
                  The opening balance plus every movement equals the balance Stellar reports.
                  Nothing is missing.
                </td>
              </tr>
              <tr>
                <th scope="row">mismatch</th>
                <td>
                  Something is missing from the books, and Stellar's balance differs from the
                  movements by the amount shown.
                </td>
              </tr>
              <tr>
                <th scope="row">unproven</th>
                <td>
                  The sum cannot be made yet: the opening balance is not known, the books have not
                  read as far as the balance, or a stretch of history is not covered. The line says
                  which.
                </td>
              </tr>
              <tr>
                <th scope="row">unchecked</th>
                <td>Stellar's balance could not be read, so nothing is proved for this asset.</td>
              </tr>
              <tr>
                <th scope="row">issuer</th>
                <td>
                  The treasury issued this asset, so it holds none of it. There is no balance to
                  compare.
                </td>
              </tr>
              <tr>
                <th scope="row">unverified</th>
                <td>
                  A token contract that is not a Stellar Asset Contract and is not on the list this
                  pool proves. It is listed, but not proved.
                </td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <p>
          The first sentence of the books sums it up. "Proved" means every asset listed adds up.
          "Not proved" means at least one does not, and each asset says why. "The books cannot be
          proved because the history is incomplete" means the opening balance is not known.
        </p>
        <h3>Where the sum starts</h3>
        <p>
          The opening balance is the weak point of any sum, so the books say where it comes from. A
          treasury's books can start at its creation, at zero, shown from Stellar's record. Or they
          can start at a stated checkpoint, a balance given at a ledger: what came before is not
          proved, and what came after is. If neither is known, nothing can be proved from the
          beginning.
        </p>
      </>
    ),
  },
  {
    id: "audit-pack",
    title: "What an audit pack is",
    body: (
      <>
        <p>
          An audit pack is one file that holds the books and everything needed to check them again:
          for an auditor, a funder, or a teammate who wants to see for themselves.
        </p>
        <dl>
          <dt>The statement and its proof</dt>
          <dd>Every movement, every balance, and what the proof said for each asset.</dd>
          <dt>The proposals behind the payments</dt>
          <dd>
            In the same signed format as an exported proposal, so each one can be verified on its
            own.
          </dd>
          <dt>Who approved each payment</dt>
          <dd>Read from the transactions on Stellar.</dd>
          <dt>What no pack can establish</dt>
          <dd>Written into every pack, so nobody has to guess. See the last part of this page.</dd>
          <dt>A digest</dt>
          <dd>
            A fingerprint of the file's content. It shows that no part was changed on its own. It is
            not a signature: anyone can make a file that matches its own digest. What a pack proves
            comes from checking it against Stellar.
          </dd>
        </dl>
        <p>
          It is a plain JSON file. Its format is named <code>motion-carried-audit</code>, version 1.
          A file that is not that shape is refused by name, not read wrongly.
        </p>
        <h3>Make one</h3>
        <p>
          On the treasury page, under Books, press <strong>Make the audit pack</strong>. The page
          fetches the proposals behind each payment from the pool, builds the file, and offers it as
          a download named <code>audit-</code> followed by the start of the treasury's address.
          Nothing is signed or sent, and you can make one as often as you like.
        </p>
        <p>
          If the pool cannot give the proposals, no pack is made. A pack without them would claim
          less than it should.
        </p>
        <p>
          A pack is also a record of one moment. It shows Stellar's balances at the ledger named in
          it, not at any earlier or later one.
        </p>
      </>
    ),
  },
  {
    id: "check-a-pack",
    title: "Checking a pack on Verify",
    body: (
      <>
        <p>
          Anyone can check a pack, with no account and no trust in whoever made it. Open{" "}
          <TextLink href="/verify">Verify</TextLink> and choose the file. Your browser recomputes
          what the pack says and reads Stellar's record itself. It does not ask the pool, and the
          file stays on your device.
        </p>
        <p>
          The result lists its checks, each marked <strong>HOLDS</strong>, <strong>FAILED</strong>{" "}
          or <strong>CANNOT CHECK</strong>. They cover:
        </p>
        <ul>
          <li>The file is consistent: its digest matches its content.</li>
          <li>Every running balance and total follows from the opening and the movements.</li>
          <li>The statement, built again from the pack's own movements, comes out the same.</li>
          <li>
            Each proposal in the pack verifies on its own: ids, fingerprints and every approval.
          </li>
          <li>
            Each movement matches Stellar's record, field by field: amount, kind, payee, ledger,
            transaction. A payee changed by one letter shows up here.
          </li>
          <li>The opening: whether the treasury's creation is shown from Stellar.</li>
          <li>
            The balance now: Stellar's balance today equals the pack's closing balance plus every
            movement since.
          </li>
          <li>
            The approvers: each payment's signers are recovered again from its transaction, and must
            match what the pack says.
          </li>
        </ul>
        <p>Above the list, one verdict says what it all comes to:</p>
        <ul>
          <li>
            <strong>These books hold.</strong> Nothing failed, and every check could be made.
          </li>
          <li>
            <strong>Checked only in part.</strong> Nothing failed, but some checks could not be
            made, or nothing could be compared with Stellar. The pack is then neither confirmed nor
            refuted.
          </li>
          <li>
            <strong>Something in this pack failed.</strong> Do not rely on it. The check that failed
            names what differs.
          </li>
        </ul>
        <p>
          Verify carries four sample packs so you can see each case: an honest one, and the same one
          with a single payee changed, for a classic treasury and for a passkey treasury. The
          classic pair can be tried at any time. For the passkey pair, Stellar's public node no
          longer reaches back far enough, so it is kept as a record, and the page says so.
        </p>
        <h3>Vouching for a pack</h3>
        <p>
          When nothing in a pack failed and Stellar confirmed something of it, Verify offers{" "}
          <strong>Attest with a passkey</strong>. It works only for a passkey that is a current
          signer of the pack's treasury, and only on the test network. An attestation says one
          thing: that this signer's key vouched for exactly this content. It does not make anything
          true that Stellar does not hold, and its time is the signer's own word. Anyone can also
          remove an attestation from a file, so a pack with none says nothing about who has seen it.
        </p>
        <p>
          More on the page itself in <TextLink href="/docs/verify">Verify</TextLink>. The same check
          runs on the command line: see{" "}
          <TextLink href="/docs/command-line">The command line</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "what-books-cannot-show",
    title: "What the books cannot show",
    body: (
      <>
        <p>Every pack says these things about itself. They hold for the books too.</p>
        <ul>
          <li>
            <strong>One moment.</strong> The books show Stellar's balances at one ledger, not at any
            other.
          </li>
          <li>
            <strong>Who signed, not who they are.</strong> Approvers are read from the transactions:
            which key signed, not the person behind it, and not why.
          </li>
          <li>
            <strong>The pool's numbering.</strong> A proposal's number comes from the pool that held
            it and is not on Stellar. Its content and approvals are signed, and are checked.
          </li>
          <li>
            <strong>Names are only names.</strong> A token's own name for itself, a passkey's label
            and a proposal's label are display text. They are as they were when the pack was made,
            and nothing checks them.
          </li>
          <li>
            <strong>A token that lies.</strong> A token that reports false balances or events is not
            caught by a balance proof. Only Stellar Asset Contract tokens are identified by their
            own contract.
          </li>
          <li>
            <strong>Folded transfers.</strong> Incoming transfers folded into one row are checked as
            a count and a total per asset, sender and day, not one by one.
          </li>
          <li>
            <strong>A stated opening.</strong> If the opening balance was stated and not shown from
            the treasury's creation, only what happened after it is checked.
          </li>
        </ul>
        <Callout tone="limit">
          Stellar's public RPC keeps about seven days of history. For a passkey (smart) treasury,
          movements older than that can be re-checked only against the arithmetic and the signed
          proposals, and the creation of an older treasury may no longer be shown. In that case the
          books say so, and the pool's word for the opening is marked as the pool's word. Classic
          treasuries are checked against Horizon, which keeps the whole history.
        </Callout>
        <p>
          Read the result in that light: "Checked only in part" is an honest answer. It means the
          pack was not contradicted, but not everything in it could be confirmed. If the books of a
          treasury are private, see{" "}
          <TextLink href="/docs/private-treasuries">Private treasuries</TextLink>.
        </p>
      </>
    ),
  },
];
