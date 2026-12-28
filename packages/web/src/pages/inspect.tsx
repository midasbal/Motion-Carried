import { type FormEvent, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  addressFromHash,
  type InspectEnv,
  inspectEnv,
  inspectTarget,
  loadInspectAccount,
  loadInspectAuthority,
  loadInspectBooks,
  loadInspectCheck,
  SMART_SENTENCE,
} from "../data/inspect.js";
import { Link } from "../router.js";
import { keyed, Screen, Section } from "./parts.js";
import { useAsync } from "./use-async.js";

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
    <main data-state={state}>
      <h1>Inspect a mainnet account</h1>
      <section data-testid="inspect-notice" className="inspect-notice">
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
      </section>
      <AddressForm typed={typed} />
      {target?.kind === "invalid" && (
        <p role="alert" data-testid="inspect-invalid">
          {target.sentence}
        </p>
      )}
      {target?.kind === "smart" && (
        <section data-testid="inspect-smart" data-state="ready">
          <h2>Smart account</h2>
          <p>{SMART_SENTENCE}</p>
        </section>
      )}
      {target?.kind === "classic" && <Classic address={target.address} onWorking={setWorking} />}
    </main>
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
      <label>
        Account address (G or C){" "}
        <input
          name="address"
          type="text"
          size={60}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
        />
      </label>{" "}
      <button type="submit">Inspect</button>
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
      <Section title={`Account ${address}`} testid="inspect-account" load={account}>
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
    loadInspectAuthority(env, address),
  );
  const check = useAsync(`inspect-check:${address}`, () => loadInspectCheck(env, address));
  const books = useAsync(`inspect-books:${address}`, (control) =>
    loadInspectBooks(env, address, control),
  );
  const settled = [authority, check, books].every((s) => s.phase !== "loading");
  useEffect(() => onWorking(!settled), [settled, onWorking]);
  return (
    <>
      <Section title="Who controls it" testid="authority" load={authority}>
        {(text) => <Screen text={text} />}
      </Section>
      <Section title="What the check finds" testid="check" load={check}>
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
      <section data-testid="books" data-state={books.phase}>
        <h2>The books, proved from Horizon</h2>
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
