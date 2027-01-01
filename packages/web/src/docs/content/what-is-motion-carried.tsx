import { Callout, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "what-it-is",
    title: "What it is",
    body: (
      <>
        <p>
          Motion Carried is a shared treasury for a team on Stellar. The money sits in one account.
          Several people, the signers, decide together when it moves. A payout goes out only when
          enough of them have approved it.
        </p>
        <p>
          What is different is how a signer approves. Before anyone approves, their own device works
          out what the payout will do and shows it as a plain sentence. The device does not take our
          server's word for it.
        </p>
        <p>
          It runs on Stellar's test network, where coins are free and worth nothing. You can press
          every button without risk. The app can read an account on the real network, but it never
          signs for one.
        </p>
      </>
    ),
  },
  {
    id: "the-problem",
    title: "The problem it solves",
    body: (
      <>
        <p>
          In most shared wallets a signer is shown a screen and asked to approve. The screen was
          made by a server. If that server is wrong, or has been tampered with, it can show one
          payee and send another, and the signer has no way to tell.
        </p>
        <p>
          Approving something you cannot read is the weak point. Motion Carried closes it. Every
          signer's device rebuilds the payout from its raw data, and a device that finds a
          difference refuses to go on.
        </p>
      </>
    ),
  },
  {
    id: "the-device-check",
    title: "How your device checks a payout",
    body: (
      <>
        <p>
          The pool, our server, keeps proposals and approvals so that signers can find them. It
          cannot sign for anyone. When you open a proposal, your own device does the following
          before it offers you the approve button:
        </p>
        <ol>
          <li>
            It works out the proposal's id again from the raw data, and compares it with the id the
            pool gave.
          </li>
          <li>
            It rebuilds the fingerprint, the short code that each passkey signs. The fingerprint is
            made from the payout's exact bytes, so changing anything in the payout changes it.
          </li>
          <li>
            It reads the payout as one plain sentence: how much, to whom, and which rule allows it.
          </li>
          <li>It checks the signatures already given against the fingerprint.</li>
          <li>
            It asks a second opinion: a separate program, written on its own in another language,
            checks the same data and must agree.
          </li>
        </ol>
        <p>
          If the pool changes the payee, the amount or the fingerprint, your device does not match,
          and it refuses. You can watch this happen on the first page with the button "Now let the
          pool lie", and on a proposal's page under "Watch this device refuse a lying pool".
        </p>
        <Callout tone="limit" label="A limit">
          The second opinion comes from the same site as the page. It protects you from a mistake in
          one of the two programs. It cannot protect you from a site that serves a changed page and
          a changed checker together.
        </Callout>
        <p>
          For the details of how the fingerprint is built and how the second check works, see the
          developer docs: <TextLink href="/docs/fingerprint">The fingerprint</TextLink> and{" "}
          <TextLink href="/docs/independent-checker">The independent checker</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "what-you-can-do",
    title: "What you can do with it",
    body: (
      <>
        <dl>
          <dt>Make a treasury</dt>
          <dd>
            Make passkeys on your device, choose a spending rule and create the treasury from your
            browser, with no wallet and no seed phrase.{" "}
            <TextLink href="/docs/make-a-treasury">Make your own treasury</TextLink>.
          </dd>
          <dt>Propose a payout</dt>
          <dd>
            Write who gets how much. The page checks the list against Stellar and the pool before
            anything is posted.
          </dd>
          <dt>Approve a payout</dt>
          <dd>
            Each signer approves with a passkey after their device has checked it. Once enough have
            approved, anyone may carry it out.{" "}
            <TextLink href="/docs/approve-a-payout">Approve a payout</TextLink>.
          </dd>
          <dt>Set up standing orders</dt>
          <dd>
            A payment that repeats on a schedule, approved once.{" "}
            <TextLink href="/docs/standing-orders">Standing orders</TextLink>.
          </dd>
          <dt>Keep books</dt>
          <dd>
            Every payment out of the treasury goes in its books. The books are added up against what
            Stellar reports, and you can download them as an audit pack.{" "}
            <TextLink href="/docs/books-and-audit-packs">The books and audit packs</TextLink>.
          </dd>
          <dt>Verify</dt>
          <dd>
            Check a proposal or an audit pack on your own device, with no account, on the{" "}
            <TextLink href="/verify">Verify</TextLink> page.
          </dd>
          <dt>Change the rules</dt>
          <dd>
            Signers, thresholds and limits change by proposal, like any payout. A change that would
            lock everyone out is refused, with the reason.
          </dd>
        </dl>
      </>
    ),
  },
  {
    id: "who-and-not",
    title: "Who it is for, and what it is not",
    body: (
      <>
        <p>
          It is for a team that holds money together on Stellar: the people who approve payouts, and
          the people who check the books later. You do not need to be a developer to use it.
          Anything that lives only on the command line is said so where it comes up, and listed in
          the <TextLink href="/docs/command-line">command line</TextLink> docs.
        </p>
        <p>What it is not:</p>
        <ul>
          <li>It is not a wallet. There is nothing to install and no seed phrase to keep.</li>
          <li>
            It does not hold your keys. Your passkey stays on your device. Pages make only throwaway
            keys, to pay network fees and to set up a new treasury, and keep them in memory.
          </li>
          <li>It is not ready for real money. It signs on the test network only.</li>
        </ul>
        <p>
          Read <TextLink href="/docs/safety">Safety and the test network</TextLink> for what is
          real, what is test only, and what the product does not promise. To try it now, go to{" "}
          <TextLink href="/docs/make-a-treasury">Make your own treasury</TextLink>.
        </p>
      </>
    ),
  },
];
