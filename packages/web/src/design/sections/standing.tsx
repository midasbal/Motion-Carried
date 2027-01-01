import { useRef } from "react";
import { Count, Tick, useTickProgress, wholeTo } from "../count.js";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import { ORDER, TREASURY } from "./facts.js";
import { SectionHead } from "./head.js";
import { hostedPath } from "./links.js";
import "./standing.css";

const SENT = ORDER.sent.length;
const AMOUNT = Number(ORDER.amount);

/**
 * The standing order, a section of its own: a schedule the chain keeps by itself. The four recorded
 * terms of the reference treasury's order are laid out with room, and their figures count up to the
 * recorded values as the section arrives; "2 of 2" counts its payments, each with a tick. The note
 * points at the last of the four: no signature is needed, and no new one each time.
 */
export function Standing() {
  const paid = useRef<HTMLDivElement>(null);
  useTickProgress(paid);
  return (
    <Sheet
      n="03"
      name="The standing order"
      tone="green"
      className="sheet-so"
      labelledBy="so-title"
      id="the-standing-order"
    >
      <SectionHead
        lead={7}
        title={
          <span id="so-title">
            Payments that run <Key shape="loop">on a schedule.</Key>
          </span>
        }
        text="A standing order pays one amount to one payee, at most once per period. It needs no new signature each time. This is the example treasury's, and what it has paid."
      />
      <dl className="so-facts">
        <div className="so-fact pcard" data-rise="2">
          <dt>Pays exactly</dt>
          <dd>
            <Count
              final={ORDER.amount}
              at={(p) => (AMOUNT * p).toFixed(Number.isInteger(AMOUNT) ? 0 : 2)}
            />{" "}
            <span className="so-unit">{ORDER.asset}</span>
          </dd>
        </div>
        <div className="so-fact pcard" data-rise="3">
          <dt>At most once every</dt>
          <dd>
            <Count final={String(ORDER.everySeconds)} at={wholeTo(ORDER.everySeconds)} />{" "}
            <span className="so-unit">seconds</span>
          </dd>
        </div>
        <div className="so-fact pcard" data-rise="4" ref={paid}>
          <dt>Payments sent</dt>
          <dd>
            <Count
              final={`${SENT} of ${ORDER.allowed}`}
              at={(p) => `${Math.round(SENT * p)} of ${ORDER.allowed}`}
            />
            <span className="so-ticks">
              <Tick n={1} />
              <Tick n={2} />
            </span>
          </dd>
        </div>
        <div className="so-fact so-fact-none pcard" data-rise="5">
          <dt>New signature needed</dt>
          <dd className="so-none">none</dd>
          <Note aim="ul" className="so-note">
            no new signature each time
          </Note>
        </div>
      </dl>
      <p className="so-link" data-rise="6">
        <a className="link-line" href={hostedPath(`/treasury/${TREASURY}`)}>
          Open the example treasury
        </a>
      </p>
    </Sheet>
  );
}
