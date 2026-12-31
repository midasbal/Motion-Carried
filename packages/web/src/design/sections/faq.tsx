import { type ReactNode, useState } from "react";
import { packVerifyPath, watchRefusalLink } from "../../data/reference.js";
import { Link } from "../../router.js";
import { Count, wholeTo } from "../count.js";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import { TREASURY } from "./facts.js";
import { hostedPath } from "./links.js";
import "./faq.css";

interface Question {
  readonly q: string;
  /** The answer: at most three sentences, each true of this product. */
  readonly a: string;
  /** One link to the page that shows it, when there is one. */
  readonly link?: () => ReactNode;
}

const QUESTIONS: readonly Question[] = [
  {
    q: "What if the pool lies?",
    a: "Then it is caught, which is rather the point of asking. Your device rebuilds the proposal's id and digest from the raw bytes and refuses a pool that changes the payee, the amount or the digest. The pool only passes proposals and signatures along; it never holds a key.",
    link: () => {
      const watch = watchRefusalLink(window.location.origin);
      return watch === undefined ? null : (
        <a className="link-line" href={watch.href}>
          Now let the pool lie
        </a>
      );
    },
  },
  {
    q: "Do you hold anyone's keys?",
    a: "We would rather not, thank you. A signer you make here is a passkey: its private key never leaves its device, and no page ever holds a signer's key. The only keys a page makes are throwaway ones that pay network fees, kept in memory and never saved; in a handover creation the paying key also holds the setup rule until the team's governance removes it.",
  },
  {
    q: "What is a passkey doing here?",
    a: "The job a seed phrase pretends to do, without anything to copy onto a sticky note. Your device makes the key and keeps it behind its own unlock, and your approval is a signature from it. The chain counts that signature toward the rule's threshold, 2 of 3 for the reference payout.",
    link: () => (
      <a className="link-line" href={hostedPath(`/treasury/${TREASURY}`)}>
        Open the reference treasury
      </a>
    ),
  },
  {
    q: "Do I need a wallet?",
    a: "No wallet needed, no extension, no seed phrase. A browser that can make passkeys is enough to make a treasury, and any browser can read the reference one. A device that cannot make passkeys can still walk the whole route read only.",
    link: () => (
      <Link className="link-line" href="/create">
        Make your own
      </Link>
    ),
  },
  {
    q: "What can a standing order do, and what can't it?",
    a: "It pays one amount of one token to one payee, no more than once a period and for a fixed number of payments, with no signature each time. That is all it can do: nobody holds a key for it, it cannot be pointed anywhere else, and a missed period is not caught up. The treasury's own governance ends it by removing its rule.",
  },
  {
    q: "How are the books proved?",
    a: "A spreadsheet believes whatever was typed into it. Ours are added up again by whoever opens the audit pack: the opening balance plus every movement has to equal the balance the chain reports. The difference is printed, and anything but 0 is not proved.",
    link: () => (
      <Link className="link-line" href={packVerifyPath("honest")}>
        Check a sample pack
      </Link>
    ),
  },
  {
    q: "Can a change lock us out of our own treasury?",
    a: "It can try. Signers, rules and limits change by proposal, like any payout, and a change that would leave nobody able to approve is refused, with the reason, before anything is sent. The app would rather argue with you than with the chain.",
  },
  {
    q: "Is this real money?",
    a: "No. The hosted copy runs on the Stellar test network, where lumens come free from a faucet and buy nothing, which is why you may press every button. The app can read a mainnet account, but it never signs for one.",
  },
];

const COUNT = QUESTIONS.length;
const COUNT_AT = wholeTo(COUNT);

/**
 * The questions, a section of its own above the close. On the left a calm column that stays put under
 * the header while the questions scroll past: a tile with the number of questions and a tile that
 * says what this is, the heading and a lead. On the right the questions as one panel of rows with hard
 * rules between them; a row opens to its answer (a smooth height and a fade, the mark turning from a
 * plus to a minus) and opening one closes the one that was open. Each row is a button with its answer
 * a labelled region, so the keyboard and a screen reader reach all of it.
 */
export function Faq() {
  const [open, setOpen] = useState<number | undefined>(undefined);
  return (
    <Sheet n="09" name="Questions" tone="amber" className="sheet-fq" labelledBy="fq-title">
      <div className="fq">
        <div className="fq-side">
          <div className="fq-tiles" data-rise="0">
            <span className="fq-tile fq-tile-n">
              <Count final={String(COUNT)} at={COUNT_AT} />
              <span className="fq-qm" aria-hidden="true">
                ?
              </span>
            </span>
            <span className="fq-tile fq-tile-tag">FAQ</span>
          </div>
          <h2 className="sh-title fq-title" id="fq-title" data-rise="1">
            Fair questions, <Key shape="swoop">checkable answers.</Key>
          </h2>
          <p className="sh-text fq-lead" data-rise="2">
            Most products ask you to take their word. We would rather you checked, so where we can,
            an answer points at the page that proves it.
          </p>
          <Note aim="ur" className="fq-note">
            ask away
          </Note>
        </div>
        <ol className="fq-list pcard" data-rise="3">
          {QUESTIONS.map((item, i) => {
            const isOpen = open === i;
            return (
              <li className="fq-row" key={item.q} data-open={isOpen}>
                <h3 className="fq-q">
                  <button
                    type="button"
                    className="fq-btn"
                    id={`fq-b-${i}`}
                    aria-expanded={isOpen}
                    aria-controls={`fq-a-${i}`}
                    onClick={() => setOpen(isOpen ? undefined : i)}
                  >
                    <span className="fq-n" aria-hidden="true">
                      {String(i + 1).padStart(2, "0")}
                    </span>
                    <span className="fq-text">{item.q}</span>
                    <span className="fq-mark" aria-hidden="true" />
                  </button>
                </h3>
                <section
                  className="fq-a"
                  id={`fq-a-${i}`}
                  aria-labelledby={`fq-b-${i}`}
                  inert={!isOpen}
                >
                  <div className="fq-a-in">
                    <p>{item.a}</p>
                    {item.link?.()}
                  </div>
                </section>
              </li>
            );
          })}
        </ol>
      </div>
    </Sheet>
  );
}
