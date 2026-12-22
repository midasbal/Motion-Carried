import { recognise } from "@motion-carried/core";
import { useState } from "react";
import {
  loadAttention,
  loadAuthority,
  loadBooksSection,
  loadEvents,
  loadHealth,
  loadOpenProposals,
  type SpendingFiles,
} from "../data/treasury.js";
import { Link } from "../router.js";
import { Screen, Section } from "./parts.js";
import type { PageProps } from "./props.js";
import { useAsync } from "./use-async.js";

export function TreasuryPage({ app, params }: PageProps) {
  const named = recognise(params.address ?? "");
  if (named.kind !== "treasury") {
    return (
      <main data-state="error">
        <h1>Treasury</h1>
        <p role="alert">That is not a treasury address (a G or a C address).</p>
      </main>
    );
  }
  return <Treasury app={app} address={named.address} />;
}

/** Hand the text to the browser as a file; nothing is sent anywhere. */
function download(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function Spending({ files, treasury }: { files: readonly SpendingFiles[]; treasury: string }) {
  const [by, setBy] = useState("month");
  const shown = files.find((f) => f.by === by);
  if (!shown) return null;
  const name = `spending-${treasury.slice(0, 8)}-by-${shown.by}`;
  return (
    <section data-testid="spending">
      <h3>Spending by payee</h3>
      <p>
        <label>
          Period{" "}
          <select name="period" value={by} onChange={(e) => setBy(e.currentTarget.value)}>
            {files.map((f) => (
              <option key={f.by} value={f.by}>
                {f.by}
              </option>
            ))}
          </select>
        </label>{" "}
        <button
          type="button"
          data-testid="spending-csv"
          onClick={() => download(`${name}.csv`, "text/csv", shown.csv)}
        >
          Download CSV
        </button>{" "}
        <button
          type="button"
          data-testid="spending-json"
          onClick={() => download(`${name}.json`, "application/json", shown.json)}
        >
          Download JSON
        </button>
      </p>
      <Screen testid="spending-text" text={shown.text} />
    </section>
  );
}

function Treasury({ app, address }: { app: PageProps["app"]; address: string }) {
  const attention = useAsync(`attention:${address}`, () => loadAttention(app, address));
  const open = useAsync(`open:${address}`, () => loadOpenProposals(app, address));
  const authority = useAsync(`authority:${address}`, () => loadAuthority(app, address));
  const health = useAsync(`health:${address}`, () => loadHealth(app, address));
  const books = useAsync(`books:${address}`, (control) => loadBooksSection(app, address, control));
  const events = useAsync(`events:${address}`, () => loadEvents(app, address));
  // The page is done when every section has answered; a section that could not be read says so itself.
  const settled = [attention, open, authority, health, books, events].every(
    (s) => s.phase !== "loading",
  );
  return (
    <main data-state={settled ? "ready" : "loading"}>
      <h1>Treasury {address}</h1>
      <p>
        <Link href={`/propose/${address}`} data-testid="propose-link">
          Propose a payout
        </Link>
      </p>
      <Section title="Needs attention" testid="attention" load={attention}>
        {(text) => <Screen text={text} />}
      </Section>
      <Section title="Open proposals" testid="open-proposals" load={open}>
        {(v) =>
          v.rows.length === 0 ? (
            <p>{v.empty}</p>
          ) : (
            <>
              <ul>
                {v.rows.map((r) => (
                  <li key={r.id}>
                    <Link href={`/proposal/${r.id}`}>{r.shortId}</Link> {r.status}, {r.chunks} chunk
                    {r.chunks === 1 ? "" : "s"}, created {r.createdAt}
                    {r.label ? `, label: ${r.label}` : ""}
                  </li>
                ))}
              </ul>
              {v.cut && <p>More proposals are open than are shown here.</p>}
            </>
          )
        }
      </Section>
      <Section title="Who can do what" testid="authority" load={authority}>
        {(text) => <Screen text={text} />}
      </Section>
      <Section title="Rent" testid="health" load={health}>
        {(text) => <Screen text={text} />}
      </Section>
      <section data-testid="books" data-state={books.phase}>
        <h2>Books</h2>
        {books.phase === "loading" && (
          <p>
            Loading... {books.progress ?? ""}{" "}
            <button type="button" onClick={books.stop}>
              Stop
            </button>
          </p>
        )}
        {books.phase === "error" && <p role="alert">{books.error}</p>}
        {books.phase === "ready" && (
          <>
            <p data-testid="proof">{books.value.headline}</p>
            <ul>
              {books.value.proofs.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
            <p>Read from {books.value.source}.</p>
            <Screen testid="statement" text={books.value.statement} />
            <Spending files={books.value.spending} treasury={address} />
          </>
        )}
      </section>
      <Section title="Recent events" testid="events" load={events}>
        {(v) =>
          v.rows.length === 0 ? (
            <p>{v.empty}</p>
          ) : (
            <ul>
              {v.rows.map((e) => (
                <li key={e.seq}>
                  {e.at}: {e.type}, {e.text}
                </li>
              ))}
            </ul>
          )
        }
      </Section>
    </main>
  );
}
