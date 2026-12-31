import { type ReactNode, useEffect, useRef } from "react";
import { REFERENCE_PAYOUT_PROPOSAL } from "../../data/reference.js";
import { useGuide } from "../../pages/guide.js";
import { Link } from "../../router.js";
import { APPROVERS, ORDER, PAYOUT, STEPS, TREASURY, WALK_PAYOUT } from "./facts.js";
import { ease, enter, follow, setVar } from "./frame.js";
import { Key, SectionHead } from "./head.js";
import { hostedPath } from "./links.js";
import "./features.css";

const hosted = hostedPath;

/** The same sentence the app's governance check gives for a change that would leave nothing able to change the treasury. */
const LOCKOUT_FIRST =
  "after this proposal no rule could authorize calls to the treasury itself, so its signers, rules and policies could never be changed again.";
const LOCKOUT_LAST = "Add a replacement governance rule first, in an earlier proposal.";

interface RowProps {
  readonly side: 1 | -1;
  readonly label: string;
  readonly title: ReactNode;
  readonly text: string;
  readonly link: ReactNode;
  readonly card: ReactNode;
}

/**
 * One feature: its words on one side, a clean light interface card on the other that slides in from
 * its own edge as the row comes into the window. Both slides are a function of the row's position,
 * so they run backwards on the way up.
 */
function Row({ side, label, title, text, link, card }: RowProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      setVar(el, "--ci", ease(enter(box.top, vh, 1.0, 0.52)));
      setVar(el, "--ti", ease(enter(box.top, vh, 0.96, 0.56)));
    });
  }, []);
  return (
    <div className={`ft-row ${side === 1 ? "ft-right" : "ft-left"}`} ref={ref}>
      <div className="ft-words">
        <p className="ft-label">{label}</p>
        <h3 className="ft-title">{title}</h3>
        <p className="ft-text">{text}</p>
        <p className="ft-link">{link}</p>
      </div>
      <div className="ft-cardwrap">{card}</div>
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
    <figure className="ft-card" aria-label="Two payouts of the reference treasury, both executed">
      <div className="ft-card-head">
        <span>Payouts</span>
        <span>Reference treasury, recorded</span>
      </div>
      <ul className="ft-list">
        {rows.map((r) => (
          <li key={r.what} className="ft-item">
            <span className="ft-item-main">
              <strong>{r.what}</strong>
              <span className="ft-mono">{r.amount}</span>
            </span>
            <span className="ft-item-side">
              <Tag tone="ok">Executed</Tag>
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
      className="ft-card"
      aria-label="A governance change the app refuses before anything is sent"
    >
      <div className="ft-card-head">
        <span>Change the treasury</span>
        <Tag tone="stop">Refused</Tag>
      </div>
      <p className="ft-change">Remove rule 1, the governance rule</p>
      <p className="ft-quote">
        <strong>LOCKOUT:</strong> {LOCKOUT_FIRST} {LOCKOUT_LAST}
      </p>
      <p className="ft-card-foot">The words the app shows. Nothing is sent to the chain.</p>
    </figure>
  );
}

function PasskeysCard() {
  return (
    <figure className="ft-card" aria-label="The two passkeys that approved the reference payout">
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
              <span className="ft-mono ft-muted">seen in ledger {STEPS[i + 1]?.ledger}</span>
            </span>
          </li>
        ))}
      </ul>
      <p className="ft-card-foot">
        Standing order rule {ORDER.rule} has no signers at all: the chain checks it alone.
      </p>
    </figure>
  );
}

/** Three things you get, each with a card made of the reference treasury's recorded facts. */
export function Features() {
  const guide = useGuide();
  return (
    <section className="lp-band lp-alt ft" aria-labelledby="ft-title">
      <div className="lp-in">
        <SectionHead
          sparkle
          label="What you get"
          title={
            <span id="ft-title">
              Everything the chain does, <Key>readable.</Key>
            </span>
          }
        />
        <div className="ft-rows">
          <Row
            side={1}
            label="Payouts"
            title="Read it before you sign it."
            text="A payout is shown as a plain sentence with its amount, its payee and the rule that allows it. It runs only once the approvals that rule asks for are in."
            link={
              <a className="link-line" href={hosted(`/proposal/${REFERENCE_PAYOUT_PROPOSAL}`)}>
                Open the reference payout
              </a>
            }
            card={<PayoutsCard />}
          />
          <Row
            side={-1}
            label="Changes to the treasury"
            title="Refused before it is sent."
            text="Signers, rules and limits can be changed by a proposal like any payout. A change that would leave nobody able to change the treasury again is refused, with the reason."
            link={
              <a className="link-line" href={hosted(`/govern/${TREASURY}`)}>
                Open the change page of the reference treasury
              </a>
            }
            card={<RefusalCard />}
          />
          <Row
            side={1}
            label="Signers"
            title="Keys that stay put."
            text="Signers are passkeys. A private key never leaves the device that made it, and no page of this site ever holds one."
            link={
              <Link className="link-line" href="/create" onClick={() => guide.start("own")}>
                Make your own treasury
              </Link>
            }
            card={<PasskeysCard />}
          />
        </div>
      </div>
    </section>
  );
}
