import { Callout, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "about-this-page",
    title: "About this page",
    body: (
      <>
        <p>
          This is the plan after the hackathon: what we would improve, and the ideas we have. It is
          drafted from what the repository shows today, and it carries no dates.
        </p>
        <Callout tone="note" label="A draft">
          The team is still editing this page. Treat it as a direction, not a promise.
        </Callout>
      </>
    ),
  },
  {
    id: "bring-the-command-line-to-the-app",
    title: "The command line, in the app",
    body: (
      <>
        <p>
          Some things work only on the command line, and the app already says so where they would be
          needed (<TextLink href="/docs/command-line">The command line</TextLink> lists them). The
          ones a team would most want in the app are these.
        </p>
        <ul>
          <li>
            <strong>Webhooks and watching.</strong> A signer can register, list and remove a webhook
            only with <code>carried webhook</code>. A page for it would call the same pool routes.
          </li>
          <li>
            <strong>Classic multisig treasuries.</strong> They are created and governed only with{" "}
            <code>carried treasury create classic</code> and <code>carried govern classic</code>.
            The app can already read and pay from one.
          </li>
          <li>
            <strong>Runs that wait for approvals, and CSV statements.</strong>{" "}
            <code>carried run --when-ready</code> and <code>carried books export</code> have no
            page.
          </li>
          <li>
            <strong>Signers with a key instead of a passkey.</strong> A treasury with{" "}
            <code>ed25519:</code> key signers is created only on the command line, and a key kept on
            a machine approves only there.
          </li>
        </ul>
        <p>
          The library under both is shared, so most of this is a page over functions that exist. The
          work is in the interface and in keeping its checks as strict as the command line's.
        </p>
      </>
    ),
  },
  {
    id: "the-main-network",
    title: "The main network",
    body: (
      <>
        <p>
          Motion Carried signs only on the Stellar test network, and the code refuses to sign on the
          main network. The app can read a main network account on its Inspect page, and the pool
          and the command line can read one, but nothing more. A move to the main network would need
          at least these.
        </p>
        <ul>
          <li>
            <strong>An independent audit of our two contracts.</strong> The standing order policy
            and the batch contract are deployed on the test network only, and the repository records
            no audit of either.
          </li>
          <li>
            <strong>The contracts deployed and pinned on the main network</strong>, with their code
            hashes, as the test network's are. The pool today serves only classic treasuries there.
          </li>
          <li>
            <strong>A production pool.</strong> The hosted pool is a single deployment on the test
            network. It would need its own database with backups, monitoring, and an RPC of its own,
            because the main network has no default RPC in the app or in the pool.
          </li>
          <li>
            <strong>Processes the repository does not contain</strong>: how keys are handled, who is
            told when something goes wrong, and how a fault in the pool or the site is announced.
          </li>
          <li>
            <strong>A deliberate change of the signing rule</strong>, and a policy for the site that
            names the main network's endpoints, each with its own review.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "known-limits",
    title: "Limits we know",
    body: (
      <>
        <ul>
          <li>
            <strong>Short history on the public RPC.</strong> It keeps about seven days, so the
            books of an older smart treasury movement rest on the arithmetic and the signed
            proposals. A source with a longer history would close it.
          </li>
          <li>
            <strong>The wallet button is untried.</strong> It has never been used with a real wallet
            extension. Passkeys are the tested way to approve in the browser.
          </li>
          <li>
            <strong>One site serves the page and the checker.</strong> The second check guards
            against a fault in one implementation, not against a changed site. See{" "}
            <TextLink href="/docs/security-model">Security model</TextLink>.
          </li>
          <li>
            <strong>Rent.</strong> A treasury's parts live only while their rent is paid, and a new
            account's instance lives a week. The app shows the time left and extends it, but it does
            not extend it by itself.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "policies-and-checks",
    title: "More policies, more read by the second check",
    body: (
      <>
        <p>
          <strong>More kinds of rule.</strong> The product reads four kinds of policy: a threshold,
          a weighted threshold, a spending limit and the standing order. A rule of another kind is
          shown as unknown and never counted. Adding one, for example a rule that limits a payee or
          an hour of the day, means teaching the authority map, the decode and the independent
          checker about it together, which is where the code is already organised to take it.
        </p>
        <p>
          <strong>A wider second check.</strong> The independent checker reports any call it does
          not know as not read, and does not work out how an amount displays in a token's decimals.
          Each call it learns turns a "not read" into a comparison.
        </p>
      </>
    ),
  },
  {
    id: "notifications-and-phones",
    title: "More ways to be told, and to approve",
    body: (
      <>
        <p>
          <strong>More notification channels.</strong> A treasury can send events to Discord, Slack
          or a signed JSON receiver, and offers an Atom feed. Email or a push message would be a new
          kind of delivery beside these, going through the same guard on what the pool may reach.
          The events themselves already say only short ids, counts and links, never payees or
          amounts.
        </p>
        <p>
          <strong>A phone friendly approval view.</strong> The check and the passkey approval
          already run in the browser, so a narrow view that shows one proposal, its decode and one
          button is a matter of layout and not a new trust question. It would be opened from a
          notification.
        </p>
        <p>
          The <TextLink href="/docs/contracts">contracts</TextLink> and the{" "}
          <TextLink href="/docs/pool-api">pool's API</TextLink> are documented, so others can build
          these as well.
        </p>
      </>
    ),
  },
];
