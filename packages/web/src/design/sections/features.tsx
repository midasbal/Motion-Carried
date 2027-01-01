import type { ReactNode } from "react";
import { REFERENCE_PAYOUT_PROPOSAL } from "../../data/reference.js";
import { useGuide } from "../../pages/guide.js";
import { Link } from "../../router.js";
import { Key } from "../marks.js";
import { Sheet } from "../sheet.js";
import { APPROVERS, ORDER, PAYOUT, STEPS, TREASURY, WALK_PAYOUT } from "./facts.js";
import { SectionHead } from "./head.js";
import { hostedPath } from "./links.js";
import "./features.css";

const hosted = hostedPath;

/** The same sentence the app's governance check gives for a change that would leave nothing able to change the treasury. */
const LOCKOUT_FIRST =
  "after this proposal no rule could authorize calls to the treasury itself, so its signers, rules and policies could never be changed again.";
const LOCKOUT_LAST = "Add a replacement governance rule first, in an earlier proposal.";

interface RowProps {
  /** Which of the three, 0 to 2: the order the columns arrive in. */
  readonly n: number;
  readonly title: ReactNode;
  readonly text: string;
  readonly link: ReactNode;
  readonly card: ReactNode;
}

/**
 * One feature: its title, words and link, and a light interface card under them. The three features
 * share their rows (the row is a subgrid of the section's), so titles, texts, links and cards line up
 * across the columns whatever the length of a text, and the three cards are one height.
 */
function Row({ n, title, text, link, card }: RowProps) {
  return (
    <div className="ft-row">
      <h3 className="ft-title" data-rise={2 + n}>
        {title}
      </h3>
      <p className="ft-text" data-rise={2 + n}>
        {text}
      </p>
      <p className="ft-link" data-rise={2 + n}>
        {link}
      </p>
      <div className="ft-cardwrap" data-rise={5 + n}>
        {card}
      </div>
    </div>
  );
}

function Tag({ children, tone }: { children: string; tone: "ok" | "stop" }) {
  return <span className={`ft-tag ft-tag-${tone}`}>{children}</span>;
}

function PayoutsCard() {
  const rows = [
    { what: PAYOUT.label, amount: `${PAYOUT.amount} XLM`, ledger: PAYOUT.executedLedger },
    { what: WALK_PAYOUT.label, amount: WALK_PAYOUT.amount, ledger: WALK_PAYOUT.executedLedger },
  ];
  return (
    <figure className="ft-card pcard" aria-label="Two payouts of the example treasury, both paid">
      <div className="ft-card-head">
        <span>Payouts</span>
        <span>Example treasury, recorded</span>
      </div>
      <ul className="ft-list">
        {rows.map((r) => (
          <li key={r.what} className="ft-item">
            <span className="ft-item-main">
              <strong>{r.what}</strong>
              <span className="ft-mono">{r.amount}</span>
            </span>
            <span className="ft-item-side">
              <Tag tone="ok">Paid</Tag>
              <span className="ft-mono ft-muted">ledger {r.ledger}</span>
            </span>
          </li>
        ))}
      </ul>
      <p className="ft-card-foot">Each was approved by 2 of 3 passkeys before it could run.</p>
    </figure>
  );
}

function RefusalCard() {
  return (
    <figure
      className="ft-card pcard"
      aria-label="A change to the treasury that the app refuses before anything is sent"
    >
      <div className="ft-card-head">
        <span>Change the treasury</span>
        <Tag tone="stop">Refused</Tag>
      </div>
      <p className="ft-change">Remove rule 1, the rule that controls changes</p>
      <p className="ft-quote">
        <strong>LOCKOUT:</strong> {LOCKOUT_FIRST} {LOCKOUT_LAST}
      </p>
      <p className="ft-card-foot">These are the app's own words. Nothing was sent.</p>
    </figure>
  );
}

function PasskeysCard() {
  return (
    <figure
      className="ft-card pcard"
      aria-label="The two passkeys that approved the reference payout"
    >
      <div className="ft-card-head">
        <span>Approvals</span>
        <span>Rule {PAYOUT.rule}: 2 of 3 passkeys</span>
      </div>
      <ul className="ft-list">
        {APPROVERS.map((who, i) => (
          <li key={who} className="ft-item">
            <span className="ft-item-main">
              <strong>{who}</strong>
              <span className="ft-muted">signed on its own device</span>
            </span>
            <span className="ft-item-side">
              <Tag tone="ok">Approved</Tag>
              <span className="ft-mono ft-muted">ledger {STEPS[i + 1]?.ledger}</span>
            </span>
          </li>
        ))}
      </ul>
      <p className="ft-card-foot">
        The standing order's rule {ORDER.rule} needs no signers. Stellar enforces it by itself.
      </p>
    </figure>
  );
}

/** What you get: three things, each with a card made of the reference treasury's recorded facts. */
export function Features() {
  const guide = useGuide();
  return (
    <Sheet
      n="02"
      name="What you get"
      tone="amber"
      className="sheet-ft"
      labelledBy="ft-title"
      id="what-you-get"
    >
      <SectionHead
        lead={9}
        title={
          <span id="ft-title">
            Every payout in plain <Key shape="swoop">words.</Key>
          </span>
        }
        text="Three things you get, each shown with real records from the example treasury."
      />
      <div className="ft-rows">
        <Row
          n={0}
          title="Read it before you sign it."
          text="A payout reads as one plain sentence: how much, to whom, and which rule allows it. It runs only when enough people have approved."
          link={
            <a className="link-line" href={hosted(`/proposal/${REFERENCE_PAYOUT_PROPOSAL}`)}>
              Open the example payout
            </a>
          }
          card={<PayoutsCard />}
        />
        <Row
          n={1}
          title="Stopped before it is sent."
          text="Signers and rules change by proposal, like any payout. A change that would lock everyone out is refused, with the reason."
          link={
            <a className="link-line" href={hosted(`/govern/${TREASURY}`)}>
              Open the change page of the example treasury
            </a>
          }
          card={<RefusalCard />}
        />
        <Row
          n={2}
          title="Your keys stay with you."
          text="Each signer approves with a passkey, which never leaves their own device. No page of this site ever holds a signer's key."
          link={
            <Link className="link-line" href="/create" onClick={() => guide.start("own")}>
              Make your own treasury
            </Link>
          }
          card={<PasskeysCard />}
        />
      </div>
    </Sheet>
  );
}
