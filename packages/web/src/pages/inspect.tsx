import { type FormEvent, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  addressFromHash,
  type InspectEnv,
  inspectEnv,
  inspectTarget,
  loadInspectAccount,
  loadInspectAuthorityView,
  loadInspectBooks,
  loadInspectCheck,
  SMART_SENTENCE,
} from "../data/inspect.js";
import {
  Asks,
  Disclosure,
  KeyValue,
  Notice,
  Page,
  PageHead,
  Placeholder,
  ShortId,
} from "../design/kit/index.js";
import { Link } from "../router.js";
import { keyed, Screen, Section } from "./parts.js";
import { useAsync } from "./use-async.js";
import { Retry } from "./waiting.js";

const subscribe = (fn: () => void): (() => void) => {
  window.addEventListener("hashchange", fn);
  return () => window.removeEventListener("hashchange", fn);
};

/**
 * The address lives in the part of the link after the #. A browser never sends that part to the
 * site's host, so the host's logs cannot show which account someone looked at.
 */
function useAddress(): string {
  return addressFromHash(
    useSyncExternalStore(
      subscribe,
      () => window.location.hash,
      () => "",
    ),
  );
}

/** The page does not use the app's own network or pool: it reads the main network's Horizon and nothing else. */
export function InspectPage() {
  const typed = useAddress();
  const target = typed === "" ? undefined : inspectTarget(typed);
  // A classic account is done when every section has answered; the other cases answer at once.
  const [working, setWorking] = useState(true);
  const state =
    target?.kind === "invalid"
      ? "error"
      : target?.kind === "classic" && working
        ? "loading"
        : "ready";
  return (
    <Page
      state={state}
      head={
        <PageHead
          label="Main network"
          title="Look up a real account"
          lead="Main network, read only: nothing is signed or sent."
          status="Main network, read only"
          tone="info"
        />
      }
    >
      <Notice tone="info" title="What this page does" testId="inspect-notice">
        <p>
          This page is read only. It signs nothing, keeps nothing in this browser and does not use a
          pool or any key. The only server it asks is Horizon, the public server of the main Stellar
          network (https://horizon.stellar.org).
        </p>
        <p>
          It is meant for accounts you are responsible for, or that are public by design, such as a
          token issuer. Everything it shows is already public on the network.
        </p>
        <p>
          The address you type, or that is in the link after the #, stays in this browser: the part
          of a link after the # is never sent to this site's host. It goes only to Horizon, together
          with the addresses of that account's signers.
        </p>
      </Notice>
      <AddressForm typed={typed} />
      {target?.kind === "invalid" && (
        <Notice tone="error" title="That is not an account address" testId="inspect-invalid">
          {target.sentence}
        </Notice>
      )}
      {target?.kind === "smart" && (
        <section className="pg-sec" data-testid="inspect-smart" data-state="ready">
          <div className="pg-sec-head">
            <h2 className="pg-sec-title">Smart account</h2>
          </div>
          <p>{SMART_SENTENCE}</p>
        </section>
      )}
      {target?.kind === "classic" && <Classic address={target.address} onWorking={setWorking} />}
    </Page>
  );
}

function AddressForm({ typed }: { typed: string }) {
  const [value, setValue] = useState(typed);
  // A link followed or a back button changes the address: the box follows it.
  useEffect(() => setValue(typed), [typed]);
  function go(e: FormEvent): void {
    e.preventDefault();
    window.location.hash = encodeURIComponent(value.trim());
  }
  return (
    <form data-testid="inspect-form" onSubmit={go}>
      <p>
        <label>
          Account address (G or C){" "}
          <input
            name="address"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.currentTarget.value)}
          />
        </label>
      </p>
      <Asks asks={["read"]} />
      <p>Reads the account from Horizon on the main network. Nothing is signed or sent.</p>
      <p>
        <button type="submit">Inspect</button>
      </p>
    </form>
  );
}

function Classic({
  address,
  onWorking,
}: {
  address: string;
  onWorking: (working: boolean) => void;
}) {
  const env = useMemo<InspectEnv>(() => inspectEnv(), []);
  const account = useAsync(`inspect-account:${address}`, () => loadInspectAccount(env, address));
  const found = account.phase === "ready" && account.value.exists;
  useEffect(() => {
    if (account.phase === "loading") onWorking(true);
    else if (!found) onWorking(false);
  }, [account.phase, found, onWorking]);
  return (
    <>
      <Section
        title="The account"
        lead={<ShortId value={address} label="account address" />}
        from="Horizon"
        testid="inspect-account"
        load={account}
      >
        {(a) => <p>{a.text}</p>}
      </Section>
      {found && <Existing env={env} address={address} onWorking={onWorking} />}
    </>
  );
}

function Existing({
  env,
  address,
  onWorking,
}: {
  env: InspectEnv;
  address: string;
  onWorking: (working: boolean) => void;
}) {
  const authority = useAsync(`inspect-authority:${address}`, () =>
    loadInspectAuthorityView(env, address),
  );
  const check = useAsync(`inspect-check:${address}`, () => loadInspectCheck(env, address));
  const books = useAsync(`inspect-books:${address}`, (control) =>
    loadInspectBooks(env, address, control),
  );
  const settled = [authority, check, books].every((s) => s.phase !== "loading");
  useEffect(() => onWorking(!settled), [settled, onWorking]);
  return (
    <>
      <Section title="Who controls it" from="Horizon" testid="authority" load={authority}>
        {(a) => (
          <>
            {a.rules.length + a.signers.length > 0 && (
              <KeyValue
                testId="authority-rules"
                items={[
                  ...a.rules.map((r) => ({ key: r.title, value: r.says })),
                  ...(a.signers.length === 0
                    ? []
                    : [{ key: "Signing keys", value: a.signers.join(", ") }]),
                ]}
              />
            )}
            {a.rules.length + a.signers.length === 0 && <p>{a.text}</p>}
            {a.rules.length + a.signers.length > 0 && (
              <Disclosure summary="The full text">
                <Screen text={a.text} />
              </Disclosure>
            )}
          </>
        )}
      </Section>
      <Section title="What the check finds" from="Horizon" testid="check" load={check}>
        {(c) => (
          <>
            <p data-testid="check-counts">
              {c.critical} critical, {c.warnings} warning{c.warnings === 1 ? "" : "s"}, {c.notes}{" "}
              note{c.notes === 1 ? "" : "s"}.
            </p>
            <Screen testid="check-text" text={c.text} />
          </>
        )}
      </Section>
      <section className="pg-sec" data-testid="books" data-state={books.phase}>
        <div className="pg-sec-head">
          <h2 className="pg-sec-title">The books, proved from Horizon</h2>
        </div>
        {books.phase === "loading" && (
          <>
            <Placeholder
              label={`Reading the account's payments from Horizon${books.progress ? `: ${books.progress}` : ""}`}
            />
            <p>
              <button type="button" onClick={books.stop}>
                Stop
              </button>
            </p>
          </>
        )}
        {books.phase === "error" && (
          <Notice
            tone="error"
            title="The books were not read"
            action={<Retry onRetry={books.retry} />}
          >
            {books.error.replace(/ Try again\.$/, "")}
          </Notice>
        )}
        {books.phase === "ready" && (
          <>
            <p data-testid="proof" data-proven={books.value.proven ? "yes" : "no"}>
              {books.value.headline}
            </p>
            {keyed(books.value.why).map(({ key, line: w }) => (
              <p key={key} data-testid="proof-why">
                {w}
              </p>
            ))}
            <ul>
              {keyed(books.value.proofs).map(({ key, line }) => (
                <li key={key}>{line}</li>
              ))}
            </ul>
            <p>
              Read from {books.value.source}. Who approved each payment is not looked up here;{" "}
              <code>carried books</code> does that.
            </p>
            <Screen testid="statement" text={books.value.statement} />
          </>
        )}
      </section>
      <p>
        <Link href="/">Back to the first page</Link>
      </p>
    </>
  );
}
