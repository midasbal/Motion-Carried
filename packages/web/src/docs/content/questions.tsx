import { TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "first-page-questions",
    title: "The questions on the first page",
    body: (
      <>
        <p>
          The first page ends with a section of questions, each with a short answer. Here is each
          question, and where these docs go deeper.
        </p>
        <ul>
          <li>
            What if the pool lies? Read{" "}
            <TextLink href="/docs/what-is-motion-carried">What Motion Carried is</TextLink> and{" "}
            <TextLink href="/docs/approve-a-payout">Approve a payout</TextLink>.
          </li>
          <li>
            Do you hold anyone's keys? Read{" "}
            <TextLink href="/docs/safety">Safety and the test network</TextLink> and{" "}
            <TextLink href="/docs/security-model">Security model</TextLink>.
          </li>
          <li>
            What is a passkey doing here? Read{" "}
            <TextLink href="/docs/make-a-treasury">Make your own treasury</TextLink>.
          </li>
          <li>
            Do I need a wallet? Read{" "}
            <TextLink href="/docs/make-a-treasury">Make your own treasury</TextLink>.
          </li>
          <li>
            What can a standing order do, and what can't it? Read{" "}
            <TextLink href="/docs/standing-orders">Standing orders</TextLink>.
          </li>
          <li>
            How are the books proved? Read{" "}
            <TextLink href="/docs/books-and-audit-packs">The books and audit packs</TextLink> and{" "}
            <TextLink href="/docs/verify">Verify</TextLink>.
          </li>
          <li>
            Can a change lock us out of our own treasury? Read{" "}
            <TextLink href="/docs/approve-a-payout">Approve a payout</TextLink>, which also covers
            changes to the treasury itself.
          </li>
          <li>
            Is this real money? Read{" "}
            <TextLink href="/docs/safety">Safety and the test network</TextLink>.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "by-what-you-want-to-do",
    title: "By what you want to do",
    body: (
      <>
        <ul>
          <li>
            Understand the idea first:{" "}
            <TextLink href="/docs/what-is-motion-carried">What Motion Carried is</TextLink>.
          </li>
          <li>
            Make a treasury, or finish one you started:{" "}
            <TextLink href="/docs/make-a-treasury">Make your own treasury</TextLink>.
          </li>
          <li>
            Draft, approve and carry out a payout:{" "}
            <TextLink href="/docs/approve-a-payout">Approve a payout</TextLink>.
          </li>
          <li>
            Pay something on a schedule:{" "}
            <TextLink href="/docs/standing-orders">Standing orders</TextLink>.
          </li>
          <li>
            Check a file or a proposal: <TextLink href="/docs/verify">Verify</TextLink>.
          </li>
          <li>
            Keep a treasury alive over time: <TextLink href="/docs/rent">Rent</TextLink>.
          </li>
          <li>
            See what is not finished: <TextLink href="/docs/whats-next">What's next</TextLink>.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "when-nothing-answers",
    title: "When nothing here answers",
    body: (
      <>
        <p>
          Look in the README of the repository. It says what the product does, how to run it, and
          lists every capability that lives only on the command line. The developer docs in the
          sidebar hold the exact commands and the detail behind each part.
        </p>
      </>
    ),
  },
];
