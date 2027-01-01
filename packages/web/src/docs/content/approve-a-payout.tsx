import { Callout, TextLink } from "../../design/kit/index.js";
import { PayoutJourney } from "../diagrams.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "draft",
    title: "Draft a payout",
    body: (
      <>
        <p>
          Open your treasury and press "Propose a payout". That opens the proposal page for the
          treasury, and a signer fills it in:
        </p>
        <ul>
          <li>
            Payees, one per line, as address, amount, and optionally the asset and a memo. You can
            also load a CSV file. "Suggest a first payout" fills in a sample you can change.
          </li>
          <li>A label for the signers, if you want one. It becomes the payout's title.</li>
          <li>
            "Pay in", if the treasury has a payout rule for more than one token, and "Rule that
            approves the payout", which starts on the rule made for the chosen token.
          </li>
          <li>"Proposed by": which signer of the treasury you are proposing as.</li>
        </ul>
        <p>
          Press "Check the list and draft the proposal". The page builds the payout and checks it
          against Stellar and the pool. Nothing is sent. If the list has a problem the page says
          what and why, and nothing can be posted.
        </p>
        <p>
          You cannot propose on the example treasury, which is only there to read. Make your own
          treasury first: <TextLink href="/docs/make-a-treasury">Make your own treasury</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "checks",
    title: "The checks before anything is posted",
    body: (
      <>
        <p>After the draft, the page shows what you are about to propose, every step of it, and:</p>
        <ul>
          <li>
            The totals, and a check of the treasury's balance against what the list would send.
          </li>
          <li>
            A check of each payee. A payee this treasury has never paid before is flagged, and so is
            one that looks like another address.
          </li>
          <li>
            The second check: a separate program, run on your own device, that works out the same
            payout and must agree with the first. If it disagrees, posting is blocked. If it simply
            could not run, a box lets you go on without it, and the page says plainly what that
            gives up.
          </li>
        </ul>
        <p>
          To post, tick the box that says you have read what the proposal does. If a payee check
          found something serious, you type the proposal's short id instead: the start of its
          fingerprint. For every first-time payee you also type the last eight characters of the
          address. These small chores are there so that nobody approves a payee they have not looked
          at.
        </p>
        <p>
          Then press "Sign as proposer with the passkey and post". Your passkey signs, and the
          proposal is posted to the pool. It pays nothing yet. You can cancel it until it is carried
          out. The page answers "Proposed" and links to the proposal.
        </p>
      </>
    ),
  },
  {
    id: "journey",
    title: "From proposed to paid",
    body: (
      <>
        <p>
          Every proposal has a page at its own address, named by its fingerprint. A band at the top
          shows where it is. A payout goes Proposed, then Approved, then Paid. A payout that does
          not reach Paid ends in its own word instead: Refused, Expired or Cancelled.
        </p>
        <PayoutJourney />
        <dl>
          <dt>Proposed</dt>
          <dd>
            It is collecting approvals. The status line reads "Waiting for 2 more approvals", or
            fewer as they come in, and a row of slots shows how many are needed and who has
            approved.
          </dd>
          <dt>Approved</dt>
          <dd>
            It has every approval it needs. The status reads "Approved: ready to carry out", and
            "Being carried out" while it is being sent.
          </dd>
          <dt>Paid</dt>
          <dd>
            Every step ran. The transactions are linked to Stellar's record. If only some steps
            landed, the status reads "Part of it ran" and the rest can be carried out again.
          </dd>
          <dt>Refused</dt>
          <dd>
            "Refused by Stellar": it would no longer run as approved, for instance because a rule
            changed or a limit was used up. Nothing was paid.
          </dd>
          <dt>Expired</dt>
          <dd>
            It ran out of time before it had its approvals, or before it was carried out. Nothing
            was paid. The page's facts show when it runs out.
          </dd>
          <dt>Cancelled</dt>
          <dd>A signer stopped it. Nothing was paid.</dd>
        </dl>
        <p>
          A proposal can also be "On hold for now", for a reason the page states. The approvals are
          kept, and the hold lifts by itself once the cause is gone.
        </p>
        <p>
          The same page shows a timeline of what happened to it, and links to the{" "}
          <TextLink href="/verify">Verify</TextLink> page to check the fingerprint yourself.
        </p>
      </>
    ),
  },
  {
    id: "approve",
    title: "What a signer sees, and approving",
    body: (
      <>
        <p>A signer opens the proposal and finds, from the top:</p>
        <ol>
          <li>
            A band that says "Your device rebuilt this payout and checked it", and that the
            fingerprint matches. If the check disagrees with the pool, the band says "The check
            disagrees with the pool" and "Do not approve this."
          </li>
          <li>"What it pays": the plain sentences, with the addresses said by their ends.</li>
          <li>"Approvals": the slots.</li>
          <li>
            "What you can do": the approve section, with the same facts again, every step of them.
          </li>
        </ol>
        <p>
          "How we know" opens a short account of what the device recomputed and what the second
          check covered. "Watch this device refuse a lying pool", where it appears, lets you alter a
          copy of the pool's answer and see your device turn it down.
        </p>
        <p>
          To approve, give the same small confirmation as when proposing: the box, or the short id
          when the page asks for it, and the last characters of any first-time payee. Then press
          "Approve with a passkey". Your device asks for the passkey, and the approval is posted to
          the pool. Nothing is paid by approving. If the payout has several steps, your device asks
          for the passkey once for each step. If this browser holds more than one passkey that can
          still approve, "Approve as" lets you name which one.
        </p>
        <p>
          The page then says "Your approval was added". When it has every approval, the page says
          that anyone may carry it out. Otherwise the other signers approve in turn, each on their
          own device. Two passkeys held in one browser can approve one after the other without a
          reload.
        </p>
        <Callout tone="limit">
          "Approve with a wallet" and "Approve with a signed result pasted back" are there for a
          signer whose key lives in a wallet. The wallet button has not been tried with a real
          wallet extension. The pasted result has been tested only with a local key.
        </Callout>
      </>
    ),
  },
  {
    id: "carry-out",
    title: "Carrying it out",
    body: (
      <>
        <p>
          Once a payout has every approval, anyone may send it to Stellar. The approvals authorize
          the payment. The account that sends it only pays the network fee, and is never a signer.
        </p>
        <p>
          In the part of the page named "Carry out this payout", type the proposal's short id, the
          start of the fingerprint on the page, then choose one of three ways:
        </p>
        <ul>
          <li>"Connect a wallet and send".</li>
          <li>
            "Prepare the transaction to sign in any wallet", which you sign elsewhere and paste
            back.
          </li>
          <li>
            "Pay the fees with a key made in this page (1 faucet request)": a key made for this page
            load only, funded once by the test network's faucet, never saved.
          </li>
        </ul>
        <p>
          It runs once and cannot be undone. Keep the tab open while it waits for Stellar's record.
          The payout then reads Paid, each step links to its transaction, and the payment appears in
          the treasury's books. See{" "}
          <TextLink href="/docs/books-and-audit-packs">The books and audit packs</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "change-your-mind",
    title: "Changing your mind, and changes to the treasury itself",
    body: (
      <>
        <p>
          Under "Change your mind", a signer can withdraw their own approval, or cancel the
          proposal, until it is carried out. You choose which signer to act as, confirm, and use
          your passkey. A cancelled proposal shows Cancelled and nothing is paid.
        </p>
        <p>
          The rules of the treasury change by proposal in exactly the same way. Adding or removing a
          signer, changing a threshold or a limit, or removing a rule is a "Governance change"
          instead of a payout, and it needs the governance signers. Its page says "Changed" where a
          payout says "Paid". A change that would lock everyone out is refused, with the reason,
          before anything is sent.
        </p>
        <p>
          Some things are command line only, such as approving with a key kept on your machine or
          signing offline. See <TextLink href="/docs/command-line">The command line</TextLink>. For
          a payment that repeats, see{" "}
          <TextLink href="/docs/standing-orders">Standing orders</TextLink>.
        </p>
      </>
    ),
  },
];
