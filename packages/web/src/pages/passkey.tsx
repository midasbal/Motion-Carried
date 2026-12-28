import { passkeyLabel } from "@motion-carried/core";
import { type FormEvent, useState } from "react";
import {
  passkeyCommands,
  type RegisteredLine,
  registerPasskeyLine,
  rememberedPasskeys,
  unacceptedSite,
} from "../data/passkey.js";
import { signingRefusal } from "../data/signing.js";
import { failureText } from "../data/text.js";
import { Link } from "../router.js";
import type { PageProps } from "./props.js";

function browserStore(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

const noStore = { getItem: () => null, setItem: () => undefined };

function Line({ made }: { made: RegisteredLine }) {
  const [copied, setCopied] = useState(false);
  const commands = passkeyCommands(made.line);
  return (
    <section data-testid="passkey-line">
      <h2>
        {made.name}: {passkeyLabel(made.fingerprint)}
      </h2>
      <p>
        Your signer line. It holds only public data. Paste all of it as a signer line into{" "}
        <Link href="/create">Create a treasury</Link> (a line each for the other signers), or into a
        governance proposal on the Govern page of a treasury you already have, to add this signer.{" "}
        {made.fingerprint} is only this passkey's name.
      </p>
      <p data-testid="passkey-check">
        To be sure a teammate holds the same passkey, read each other this check on another channel
        (a call or a message, not the page): <strong>{made.check}</strong>
      </p>
      <p>
        <textarea data-testid="signer-line" readOnly rows={4} cols={70} value={made.line} />
      </p>
      <p>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(made.line).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          Copy the line
        </button>{" "}
        {copied && "Copied."}
      </p>
      <p>Or on the command line, to create a treasury with it and two keys:</p>
      <pre>{commands.create}</pre>
      <p>Or on the command line, to add it to a treasury you already have:</p>
      <pre>{commands.add}</pre>
    </section>
  );
}

export function PasskeyPage({ app }: PageProps) {
  const store = browserStore() ?? noStore;
  const host = window.location.hostname;
  const [made, setMade] = useState(() => rememberedPasskeys(store, host));
  const [result, setResult] = useState("");
  const [state, setState] = useState<"idle" | "working" | "done" | "error">("idle");
  const refused = signingRefusal(app) ?? unacceptedSite(app, window.location.origin);

  async function register(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const name = (event.currentTarget.elements.namedItem("name") as HTMLInputElement).value;
    setState("working");
    setResult("");
    try {
      const { passkeyMaker } = await import("../signers/kits.js");
      const line = await registerPasskeyLine(app, passkeyMaker(app.network), store, name);
      setMade((rows) => [...rows, line]);
      setResult(
        `Registered ${passkeyLabel(line.fingerprint)} for ${line.host}. Its check, to read to a teammate on another channel: ${line.check}.`,
      );
      setState("done");
    } catch (e) {
      setResult(failureText(e));
      setState("error");
    }
  }

  return (
    <main data-state={refused ? "unavailable" : state}>
      <h1>Register a passkey</h1>
      <p>
        A passkey lets this device approve a treasury's payouts with its screen lock. It is bound to
        the host name it was made on, here {host}: one made here approves only here. The deployed
        site is motion-carried.vercel.app and a local build is localhost, and neither passkey works
        on the other.
      </p>
      {refused ? (
        <p role="alert">{refused}</p>
      ) : (
        <form onSubmit={(e) => void register(e)}>
          <p>
            <label>
              A label for this passkey <input name="name" type="text" autoComplete="off" />
            </label>{" "}
            <button type="submit" data-testid="passkey-register" disabled={state === "working"}>
              Register a passkey on this site
            </button>
          </p>
          <p>
            <small data-testid="passkey-name-note">
              The label only tells your passkeys apart. This device's passkey list shows it, and
              this browser shows it beside that passkey on these pages. It is never sent to the
              chain or to the pool, and no signer line or treasury holds it.
            </small>
          </p>
        </form>
      )}
      <p data-testid="passkey-result">{result}</p>
      {made.map((m) => (
        <Line key={m.line} made={m} />
      ))}
    </main>
  );
}
