import { type FormEvent, useState } from "react";
import { heldTokens, saveReadToken, type TokenRow } from "../data/read-token.js";
import { failureText } from "../data/text.js";
import {
  Asks,
  EmptyState,
  Notice,
  Page,
  PageHead,
  PageSection,
  ShortId,
} from "../design/kit/index.js";
import { AccessSection } from "./access.js";
import type { PageProps } from "./props.js";

const NOTICE =
  "A read token lets this browser open one private treasury's payouts and books. It is kept in this browser's local storage, or only in this tab when you tick the box, until you remove it or it expires. Anyone who can use this browser profile can read it, so keep it on a device you trust. It only reads: it cannot sign or move money. A signer issues a token in the part below, or with carried treasury read-token issue.";

function readRows(app: PageProps["app"]): { rows: TokenRow[]; problem?: string } {
  try {
    return { rows: heldTokens(app) };
  } catch (e) {
    return { rows: [], problem: failureText(e) };
  }
}

export function TokensPage({ app }: PageProps) {
  const [held, setHeld] = useState(() => readRows(app));
  const [result, setResult] = useState<{ text: string; ok: boolean } | undefined>();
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
    setResult({ text: outcome.message, ok: outcome.saved });
    if (outcome.saved) form.reset();
    setHeld(readRows(app));
  }

  const remove = (row: TokenRow): void => {
    try {
      app.tokens.remove(row.ref);
      setResult({ text: `Removed read token ${row.shortId} for ${row.treasury}.`, ok: true });
    } catch (e) {
      setResult({ text: failureText(e), ok: false });
    }
    setHeld(readRows(app));
  };

  return (
    <Page
      state={held.problem ? "error" : busy ? "loading" : "ready"}
      head={
        <PageHead
          label="Private treasuries"
          title="Private treasuries"
          lead="A private treasury shows its payouts and books only to people who hold one of its read tokens."
          status={
            held.problem
              ? "Tokens could not be read"
              : `${held.rows.length} ${held.rows.length === 1 ? "token" : "tokens"} saved here`
          }
          tone={held.problem ? "error" : "neutral"}
        />
      }
    >
      <p data-testid="notice">{NOTICE}</p>
      <PageSection
        title="Open a private treasury"
        id="open"
        lead="Save the read token a signer gave you, and this browser can read that treasury."
      >
        <form onSubmit={(e) => void save(e)}>
          <p>
            <label>
              Treasury address{" "}
              <input name="treasury" type="text" autoComplete="off" spellCheck={false} />
            </label>
          </p>
          <p>
            <label>
              Read token{" "}
              <input name="token" type="password" autoComplete="off" spellCheck={false} />
            </label>
          </p>
          <p>
            <label>
              <input name="tab" type="checkbox" /> This tab only
            </label>
          </p>
          <Asks asks={["read"]} />
          <p>
            Checks the token with the pool and keeps it in this browser only. Nothing is signed or
            sent to Stellar.
          </p>
          <p>
            <button type="submit" disabled={busy}>
              Save
            </button>
          </p>
        </form>
        {busy && <Notice tone="info" busy title="Checking with the pool..." />}
        <div data-testid="result">
          {result !== undefined && (
            <Notice
              tone={result.ok ? "success" : "error"}
              title={result.ok ? "Done" : "That token was not saved"}
            >
              {result.text}
            </Notice>
          )}
        </div>
      </PageSection>
      <PageSection title="Saved tokens" id="saved-tokens">
        {held.problem && (
          <Notice tone="error" title="Saved tokens could not be read">
            {held.problem}
          </Notice>
        )}
        {held.rows.length === 0 && !held.problem && (
          <EmptyState title="No read tokens are saved here">
            Save one above to open a private treasury in this browser.
          </EmptyState>
        )}
        <ul data-testid="saved">
          {held.rows.map((row) => (
            <li key={`${row.ref.where}:${row.ref.pool}:${row.ref.id}`}>
              <ShortId value={row.treasury} label="treasury address" copy={false} />, {row.kind}{" "}
              token {row.shortId}, {row.network}, pool {row.pool}, kept for {row.where}, expires{" "}
              {row.expires}{" "}
              <button type="button" onClick={() => remove(row)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
        {held.rows.length > 0 && (
          <p>
            Removing a token forgets it in this browser only. The token itself still works elsewhere
            until it expires or a signer revokes it.
          </p>
        )}
      </PageSection>
      <AccessSection app={app} onChanged={() => setHeld(readRows(app))} />
    </Page>
  );
}
