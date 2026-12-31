import { type ReactNode, useEffect, useRef } from "react";
import { REFERENCE_PAYOUT_PROPOSAL } from "../../data/reference.js";
import { useGuide } from "../../pages/guide.js";
import { Link } from "../../router.js";
import { APPROVERS, ORDER, PAYOUT, STEPS, TREASURY, WALK_PAYOUT } from "./facts.js";
import { ease, enter, follow, setVar } from "./frame.js";
import { SectionHead } from "./head.js";
import { hostedPath } from "./links.js";
import "./features.css";

const hosted = hostedPath;

/** The same sentence the app's governance check gives for a change that would leave nothing able to change the treasury. */
const LOCKOUT_FIRST =
  "after this proposal no rule could authorize calls to the treasury itself, so its signers, rules and policies could never be changed again.";
const LOCKOUT_LAST = "Add a replacement governance rule first, in an earlier proposal.";

interface RowProps {
  readonly side: 1 | -1;
  readonly title: ReactNode;
  readonly text: string;
  readonly link: ReactNode;
  readonly card: ReactNode;
}

/**
 * One feature: its words on one side, a light interface card on the other. Both rise into place a
 * short way as the row comes into the window, over the page's one entrance distance; both are a
 * function of the row's position, so they run backwards on the way up.
 */
function Row({ side, title, text, link, card }: RowProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      setVar(el, "--ci", ease(enter(box.top, vh, 0.96, 0.58)));
      setVar(el, "--ti", ease(enter(box.top, vh, 0.92, 0.54)));
    });
  }, []);
  return (
    <div className={`ft-row ${side === 1 ? "ft-right" : "ft-left"}`} ref={ref}>
      <div className="ft-words">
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

/** The standing order as one quiet row: its real terms and what it has paid, in the reference treasury. */
function StandingOrder() {
  const facts: readonly (readonly [string, string])[] = [
    ["Pays exactly", `${ORDER.amount} ${ORDER.asset}`],
    ["At most once every", `${ORDER.everySeconds} seconds`],
    ["Payments sent", `${ORDER.sent.length} of ${ORDER.allowed}`],
    ["Signature needed", "none"],
  ];
  return (
    <div className="ft-order">
      <div className="ft-words">
        <h3 className="ft-title">The chain can pay on a schedule.</h3>
        <p className="ft-text">
          A standing order lets the chain pay one amount to one payee, no more than once in a
          period, with no signature needed. This is the reference treasury's, and what it has paid.
        </p>
        <p className="ft-link">
          <a className="link-line" href={hosted(`/treasury/${TREASURY}`)}>
            Open the reference treasury
          </a>
        </p>
      </div>
      <dl className="ft-facts">
        {facts.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** What you get: three things, each with a card made of the reference treasury's recorded facts, and the standing order. */
export function Features() {
  const guide = useGuide();
  return (
    <section className="lp-band ft" aria-labelledby="ft-title">
      <div className="lp-in">
        <SectionHead
          label="What you get"
          title={<span id="ft-title">Everything the chain does, readable.</span>}
          text="Four things the app gives you, each shown here with the reference treasury's recorded facts."
        />
        <div className="ft-rows">
          <Row
            side={1}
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
            title="Keys that stay put."
            text="Signers are passkeys. A private key never leaves the device that made it, and no page of this site ever holds one."
            link={
              <Link className="link-line" href="/create" onClick={() => guide.start("own")}>
                Make your own treasury
              </Link>
            }
            card={<PasskeysCard />}
          />
          <StandingOrder />
        </div>
      </div>
    </section>
  );
}
