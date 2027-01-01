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
import { Asks, Disclosure, Notice, Page, PageHead } from "../design/kit/index.js";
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
  const [copied, setCopied] = useState<"" | "copied" | "failed">("");
  const commands = passkeyCommands(made.line);
  return (
    <section className="pg-sec" data-testid="passkey-line">
      <div className="pg-sec-head">
        <h2 className="pg-sec-title">
          {made.name}: {passkeyLabel(made.fingerprint)}
        </h2>
      </div>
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
            const done = navigator.clipboard?.writeText(made.line);
            if (done === undefined) {
              setCopied("failed");
              return;
            }
            void done.then(
              () => setCopied("copied"),
              () => setCopied("failed"),
            );
          }}
        >
          Copy the line
        </button>{" "}
        {copied === "copied" && "Copied."}
        {copied === "failed" && "Could not copy: select the line and copy it by hand."}
      </p>
      <Disclosure summary="Also on the command line">
        <p>To create a treasury with this passkey and two keys:</p>
        <pre>{commands.create}</pre>
        <p>To add it to a treasury you already have:</p>
        <pre>{commands.add}</pre>
        <p>
          <Link href="/docs/command-line">Every command line capability</Link>
        </p>
      </Disclosure>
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
    <Page
      state={refused ? "unavailable" : state}
      head={
        <PageHead
          label="Passkey"
          title="Add a passkey"
          lead="For a teammate who will sign: make a passkey here and send its line to whoever sets up the treasury."
          status={
            made.length > 0
              ? `${made.length} made on this site`
              : refused
                ? "Cannot make one here"
                : "Ready"
          }
          tone={refused ? "warning" : made.length > 0 ? "success" : "neutral"}
        />
      }
    >
      <p>
        A passkey lets this device approve a treasury's payouts with its screen lock. It is bound to
        the host name it was made on, here {host}: one made here approves only here. The deployed
        site is motion-carried.vercel.app and a local build is localhost, and neither passkey works
        on the other.
      </p>
      {refused ? (
        <Notice tone="warning" title="A passkey cannot be made here">
          {refused}
        </Notice>
      ) : (
        <form onSubmit={(e) => void register(e)}>
          <p>
            <label>
              A label for this passkey <input name="name" type="text" autoComplete="off" />
            </label>{" "}
          </p>
          <p>
            <small data-testid="passkey-name-note">
              The label only tells your passkeys apart. This device's passkey list shows it, and
              this browser shows it beside that passkey on these pages. It is never sent to the
              chain or to the pool, and no signer line or treasury holds it.
            </small>
          </p>
          <Asks asks={["passkey"]} />
          <p>
            Your browser makes a passkey on this device for {host}. It stays on this device and is
            never sent anywhere. You can delete it in your device's settings.
          </p>
          <p>
            <button type="submit" data-testid="passkey-register" disabled={state === "working"}>
              Register a passkey on this site
            </button>
          </p>
        </form>
      )}
      {state === "working" && <Notice tone="info" busy title="Waiting for your device..." />}
      <div data-testid="passkey-result" role={state === "error" ? "alert" : "status"}>
        {result !== "" && (
          <Notice
            tone={state === "error" ? "error" : "success"}
            title={state === "error" ? "No passkey was made" : "Passkey made"}
          >
            {result}
            {state === "done" &&
              " Next: copy its line below and send it to whoever sets up the treasury."}
          </Notice>
        )}
      </div>
      {made.map((m) => (
        <Line key={m.line} made={m} />
      ))}
    </Page>
  );
}
