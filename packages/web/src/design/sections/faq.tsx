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
    a: "Then it is caught, which is rather the point. The pool is our server, and your device rebuilds the payout from its raw data. If the server changes the payee, the amount or the fingerprint, your device refuses it.",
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
    a: "We would rather not, thank you. Your passkey stays on your device, and no page ever holds it. Pages make only throwaway keys, to pay network fees and to set up a new treasury, kept in memory and never saved.",
  },
  {
    q: "What is a passkey doing here?",
    a: "It does the job of a seed phrase, without anything to copy onto a sticky note. Your phone or laptop makes the key and keeps it behind its own unlock. Your approval counts toward the treasury's rule, 2 of 3 for the example payout.",
    link: () => (
      <a className="link-line" href={hostedPath(`/treasury/${TREASURY}`)}>
        Open the example treasury
      </a>
    ),
  },
  {
    q: "Do I need a wallet?",
    a: "No wallet, no extension, no seed phrase. Any browser can read the example treasury, and one that can make passkeys can create a new one. If your device cannot make passkeys, you can still walk the whole route read only.",
    link: () => (
      <Link className="link-line" href="/create">
        Make your own
      </Link>
    ),
  },
  {
    q: "What can a standing order do, and what can't it?",
    a: "It pays one amount of one coin to one payee, at most once a period, for a set number of payments. It needs no signature each time, and it cannot be pointed anywhere else. A missed payment is not made up later, and the team ends it by approving a proposal to remove it.",
  },
  {
    q: "How are the books proved?",
    a: "A spreadsheet believes whatever you type into it. Ours are added up again by whoever opens the audit pack: the opening balance plus every movement must equal the balance Stellar reports. The difference is printed, and anything but 0 is not proved.",
    link: () => (
      <Link className="link-line" href={packVerifyPath("honest")}>
        Check a sample pack
      </Link>
    ),
  },
  {
    q: "Can a change lock us out of our own treasury?",
    a: "It can try. Changes to signers, rules and limits go through a proposal, like a payout, and one that would lock everyone out is refused with the reason. The app would rather argue with you than with Stellar.",
  },
  {
    q: "Is this real money?",
    a: "No. This copy runs on Stellar's test network, where coins are free and worth nothing, so press every button. The app can read an account on the real network, but it never signs for one.",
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
    <Sheet
      n="09"
      name="Questions"
      tone="amber"
      className="sheet-fq"
      labelledBy="fq-title"
      id="questions"
    >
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
            Most products say trust us. We would rather you checked. Where we can, an answer links
            to the page that proves it.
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
