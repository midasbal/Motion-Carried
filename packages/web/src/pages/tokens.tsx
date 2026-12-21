import { type FormEvent, useState } from "react";
import { heldTokens, saveReadToken, type TokenRow } from "../data/read-token.js";
import { failureText } from "../data/text.js";
import { AccessSection } from "./access.js";
import type { PageProps } from "./props.js";

const NOTICE =
  "A read token is kept in this browser's local storage, or in this tab's session storage when you tick the box, and it stays there until you remove it or the token expires. Any script on this page can read it: the page's Content-Security-Policy lets only this site's own scripts run, and anyone with access to this browser profile can read it too. It reads one treasury's plans and books and cannot sign or move money. A signer issues a token below, or with carried treasury read-token issue.";

function readRows(app: PageProps["app"]): { rows: TokenRow[]; problem?: string } {
  try {
    return { rows: heldTokens(app) };
  } catch (e) {
    return { rows: [], problem: failureText(e) };
  }
}

export function TokensPage({ app }: PageProps) {
  const [held, setHeld] = useState(() => readRows(app));
  const [result, setResult] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget;
    const field = (name: string) => (form.elements.namedItem(name) as HTMLInputElement).value;
    setBusy(true);
    const outcome = await saveReadToken(app, {
      treasury: field("treasury"),
      token: field("token"),
      tabOnly: (form.elements.namedItem("tab") as HTMLInputElement).checked,
    });
    setBusy(false);
    setResult(outcome.message);
    if (outcome.saved) form.reset();
    setHeld(readRows(app));
  }

  const remove = (row: TokenRow): void => {
    try {
      app.tokens.remove(row.ref);
      setResult(`Removed read token ${row.shortId} for ${row.treasury}.`);
    } catch (e) {
      setResult(failureText(e));
    }
    setHeld(readRows(app));
  };

  return (
    <main data-state={held.problem ? "error" : busy ? "loading" : "ready"}>
      <h1>Read tokens</h1>
      <p data-testid="notice">{NOTICE}</p>
      <form onSubmit={(e) => void save(e)}>
        <p>
          <label>
            Treasury address{" "}
            <input name="treasury" type="text" autoComplete="off" spellCheck={false} />
          </label>
        </p>
        <p>
          <label>
            Read token <input name="token" type="password" autoComplete="off" spellCheck={false} />
          </label>
        </p>
        <p>
          <label>
            <input name="tab" type="checkbox" /> This tab only
          </label>
        </p>
        <p>
          <button type="submit" disabled={busy}>
            Save
          </button>
        </p>
      </form>
      <p data-testid="result">{result}</p>
      <h2>Saved tokens</h2>
      {held.problem && <p role="alert">{held.problem}</p>}
      {held.rows.length === 0 && !held.problem && <p>No read tokens are saved.</p>}
      <ul data-testid="saved">
        {held.rows.map((row) => (
          <li key={`${row.ref.where}:${row.ref.pool}:${row.ref.id}`}>
            {row.treasury}, {row.kind} token {row.shortId}, {row.network}, pool {row.pool}, kept for{" "}
            {row.where}, expires {row.expires}{" "}
            <button type="button" onClick={() => remove(row)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      <AccessSection app={app} onChanged={() => setHeld(readRows(app))} />
    </main>
  );
}
