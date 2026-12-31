import {
  packVerifyPath,
  REFERENCE_PACK_NAMES,
  REFERENCE_PACKS,
  referenceLink,
} from "../../data/reference.js";
import { Link } from "../../router.js";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import { SectionHead } from "./head.js";
import "../packs.css";
import "./verify.css";

/**
 * The first page's Verify section: four sample audit packs from a real test-network treasury, two
 * honest and two with one payee changed, each a card that says what Verify will say about it. "Check
 * it here" opens the Verify page on that pack, which checks it at once; the form itself, for a file or
 * an id of your own, is on that page and opened by the one main button under the cards.
 */
export function Verify() {
  if (referenceLink(window.location.origin) === undefined) return null;
  return (
    <Sheet n="08" name="Verify" tone="red" className="sheet-vf" labelledBy="vf-title">
      <SectionHead
        lead={7}
        title={
          <span id="vf-title">
            Four sample files to <Key shape="overdraw">check</Key>
          </span>
        }
        text="An audit pack is a file that holds a treasury's books. Two of these are honest, and two have one payee changed. Open one and see what Verify says."
      />
      <ul className="pk-grid" data-testid="sample-packs">
        {REFERENCE_PACK_NAMES.map((name, i) => {
          const kind = name.endsWith("changed") ? "changed" : "honest";
          return (
            <li
              className="pcard pk-card"
              key={name}
              data-kind={kind}
              data-testid={`sample-pack-${name}`}
              data-rise={2 + i}
            >
              <span className="pk-stamp" aria-hidden="true">
                {kind}
              </span>
              <span className="pk-line">{REFERENCE_PACKS[name].line}</span>
              <span className="pk-says">{REFERENCE_PACKS[name].says}</span>
              <span className="pk-actions">
                <Link
                  className="pk-check"
                  href={packVerifyPath(name)}
                  data-testid={`sample-check-${name}`}
                >
                  Check it here
                </Link>
                <a className="pk-download" href={REFERENCE_PACKS[name].file} download>
                  Download it
                </a>
              </span>
            </li>
          );
        })}
      </ul>
      <div className="vf-more" data-rise="6">
        <Link className="pill" href="/verify" data-testid="check-your-own">
          Check your own file <span className="pill-arrow">&rarr;</span>
        </Link>
        <Note aim="ul" className="vf-note">
          each opens in Verify
        </Note>
      </div>
    </Sheet>
  );
}
