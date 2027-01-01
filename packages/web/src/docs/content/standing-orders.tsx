import { Callout, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "what-it-is",
    title: "What a standing order is",
    body: (
      <>
        <p>
          A standing order is one exact payment, repeated: one token, one payee, one amount. The
          signers approve it once, as a change to the treasury. After that, from its first due time,
          each payment can be sent without any signer signing for it. The treasury's own contract
          checks every payment and allows only that payee and that amount, at most once in each
          period, for the number of payments the signers approved.
        </p>
        <p>
          Nobody holds a key for it. Because of that, nobody can point it somewhere else, and a
          stranger who sends a due payment changes nothing about where the money goes.
        </p>
        <Callout tone="limit">
          Nothing sends a payment by itself. The contract allows a payment once it is due, but
          someone has to send it. Anyone may, and the page has a button for it. A payment that was
          missed is not made up later.
        </Callout>
      </>
    ),
  },
  {
    id: "set-one-up",
    title: "Setting one up",
    body: (
      <>
        <p>
          Open the treasury. In its section "Standing orders", press "Propose a standing order". A
          form asks for:
        </p>
        <ul>
          <li>Token: "native" for XLM, or a token contract's address.</li>
          <li>Payee: a G, C or M address.</li>
          <li>Amount of each payment.</li>
          <li>Least time between two payments, written like 90s, 45m, 12h, 30d or 2w.</li>
          <li>Number of payments, from 1 to 1000.</li>
          <li>
            When the first payment is due: on a date in UTC, for instance 2027-01-03T09:00, or a
            length of time from now, such as 7d.
          </li>
          <li>A name for the order's rule, optional, at most 20 bytes.</li>
        </ul>
        <p>
          "Suggest a first payment" fills in a sample. Then press "Check the change and draft the
          proposal". The page checks the order against Stellar and writes it out in words. Your own
          device also checks the draft a second time, as it does for a payout. Nothing is sent.
        </p>
        <p>
          The draft includes a warning you should read, because it is true: anyone can send each of
          these payments with no approval asked, and the order does not count against any payout
          limit of the treasury. It also states what the treasury can now pay out in total, to that
          payee.
        </p>
        <p>
          To post it, confirm as you would for a payout: type the change id printed on the page, and
          the last characters of the payee's address if this treasury has never paid it. Press "Sign
          as proposer with the passkey and post". Nothing changes yet. The governance signers
          approve it on its proposal page, and someone carries it out, exactly as in{" "}
          <TextLink href="/docs/approve-a-payout">Approve a payout</TextLink>. Only then does the
          standing order exist.
        </p>
        <p>
          On the example treasury, "Preview a standing order" drafts and reads an order but never
          posts it.
        </p>
      </>
    ),
  },
  {
    id: "paying",
    title: "How the payments happen",
    body: (
      <>
        <p>
          Each order in the treasury's list shows its rule, a status, the payee, the amount each
          time, how often, the payments left out of the total, and when the next is due. The status
          is one of:
        </p>
        <dl>
          <dt>waiting</dt>
          <dd>The next payment is not due yet.</dd>
          <dt>DUE: anyone may send it now</dt>
          <dd>The time has come.</dd>
          <dt>OVERDUE: due and not sent</dt>
          <dd>It was due and nobody has sent it.</dd>
          <dt>finished</dt>
          <dd>Every payment has been made.</dd>
        </dl>
        <p>
          When an order is due, the page offers "Send this payment". Anyone may press it, and the
          payment goes only to the payee, whoever presses it. The page makes a key in memory to pay
          the network fee, asks the test network's faucet to fund it, and never saves it. It is
          never a signer. Before anything is sent, the page checks the payee again, as for a payout.
          The page reports success after the payment, and the order shows one fewer payment left.
        </p>
        <p>
          The payment also goes in the treasury's books, shown as sent under the standing order
          rather than as a payment with no proposal. See{" "}
          <TextLink href="/docs/books-and-audit-packs">The books and audit packs</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "limits",
    title: "What limits it",
    body: (
      <>
        <ul>
          <li>
            One token, one payee and one exact amount for every payment. To pay something else, make
            another order.
          </li>
          <li>
            At least one minute between two payments, and a payment is never sent sooner than one
            full period after the last one. The next is due one period after the time the last was
            sent.
          </li>
          <li>At most 1000 payments in one order.</li>
          <li>
            A missed period is not caught up. If nobody sends it, that payment is not made later on
            top of the next one.
          </li>
          <li>
            The wait for the first payment and the period must fit in how long Stellar keeps stored
            data alive. The plan states the longest span and refuses an order beyond it.
          </li>
          <li>
            It does not use the treasury's payout limit: the signers decide it once, in full, when
            they approve it. Amount times payments is what they are committing.
          </li>
          <li>A treasury made with a classic multisig has no standing orders.</li>
          <li>
            If the treasury has another rule that can be used without a signature, the plan flags it
            as critical: such a rule could use up one of the order's payments without it being sent.
            Remove that rule, or give it signers and a threshold.
          </li>
        </ul>
        <p>
          The order's record on Stellar is extended each time a payment is sent. See{" "}
          <TextLink href="/docs/rent">Rent</TextLink> for how long each part of a treasury lives.
        </p>
      </>
    ),
  },
  {
    id: "see-and-end",
    title: "Seeing it, cancelling it and the command line",
    body: (
      <>
        <p>
          Every order is listed on the treasury's page with its terms and how many payments are
          left. Its payments are in the books, and each one has a transaction on Stellar's record.
        </p>
        <p>
          To end an order, press "Propose cancelling this order" under it. That drafts the removal
          of its rule. The payments left are never sent. A payment already on its way that lands
          before the removal is a legitimate payment. Nothing is cancelled until the governance
          signers approve and carry out the proposal.
        </p>
        <p>
          Two things have no button and live only on the command line: setting a date on which the
          order's rule ends, and using a different deployment of the order policy. A due payment can
          also be sent from a terminal instead of the page. See{" "}
          <TextLink href="/docs/command-line">The command line</TextLink>. The order policy's
          deployed contract and its code hash are in{" "}
          <TextLink href="/docs/contracts">The contracts</TextLink>.
        </p>
      </>
    ),
  },
];
