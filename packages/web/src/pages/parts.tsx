import type { ConfirmationPlan } from "@motion-carried/core";
import type { ReactNode } from "react";
import type { Typed } from "../data/approve.js";
import { type IndependentResult, WITHOUT_CHECK_SENTENCE } from "../data/independent.js";
import { exampleLineFor, exampleReasonFor } from "../data/reference.js";
import { Placeholder } from "../design/kit/index.js";
import { Link } from "../router.js";
import type { Loaded } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

/** One block of a page that loads on its own: its heading, and its state in `data-state` for anyone who reads the page by machine. */
export function Section<T>({
  title,
  testid,
  load,
  from = "the network and the pool",
  lead,
  children,
}: {
  title: ReactNode;
  testid: string;
  load: Loaded<T>;
  /** What the section reads from, named when it waits: "the pool", "Stellar's network". */
  from?: string;
  /** One plain line under the title, for a part whose name alone does not say what it is. */
  lead?: ReactNode;
  children: (value: T) => ReactNode;
}) {
  return (
    <section className="pg-sec" data-testid={testid} data-state={load.phase}>
      <div className="pg-sec-head">
        <h2 className="pg-sec-title">{title}</h2>
        {lead !== undefined && <p className="pg-sec-lead">{lead}</p>}
      </div>
      {load.phase === "loading" && (
        <Placeholder label={`Reading from ${from}${load.progress ? `: ${load.progress}` : ""}`} />
      )}
      {load.phase === "loading" && <StillWaiting active what={from} onRetry={load.retry} />}
      {load.phase === "error" && (
        <>
          <p role="alert">{load.error.replace(/ Try again\.$/, "")}</p>
          <p>
            <Retry onRetry={load.retry} />
          </p>
        </>
      )}
      {load.phase === "ready" && children(load.value)}
    </section>
  );
}

/** Text that is laid out by the program (a screen of the command line) and must keep its lines. */
export function Screen({ testid, text }: { testid?: string; text: string }) {
  return <pre data-testid={testid}>{text}</pre>;
}

/** Lines for a list: the same line twice (two equal payments) must still have two different keys. */
export function keyed(lines: readonly string[]): { key: string; line: string }[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const n = (seen.get(line) ?? 0) + 1;
    seen.set(line, n);
    return { key: `${line}#${n}`, line };
  });
}

/** The typed confirmation a plan asks for: the id, or a yes, and the end of each first-time payee's address. */
export function Confirmation({
  plan,
  typed,
  setTyped,
  verb,
  yesText = `I have read what this proposal does and ${verb} every chunk of it`,
  code,
}: {
  plan: ConfirmationPlan;
  typed: Typed;
  setTyped: (t: Typed) => void;
  /** What the person is confirming, in a word: "approve" or "post". */
  verb: string;
  /** The sentence the box is ticked for, when the default does not fit the action. */
  yesText?: string;
  /** Which code the box wants and where it is shown, for a page where a person meets more than one code. */
  code?: { readonly name: string; readonly shownAt: string };
}) {
  return (
    <div>
      {plan.reasons.length > 0 && (
        <p>The proposal's id must be typed because: {plan.reasons.join("; ")}.</p>
      )}
      {plan.kind === "type-id" ? (
        <p>
          <label>
            {code
              ? `Type the ${code.name} ${plan.token}, ${code.shownAt}, to ${verb}`
              : `Type ${plan.token} to ${verb}`}{" "}
            <input
              name="confirm-id"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={typed.id}
              onChange={(e) => setTyped({ ...typed, id: e.target.value })}
            />
          </label>
        </p>
      ) : (
        <p>
          <label>
            <input
              name="confirm-yes"
              type="checkbox"
              checked={typed.yes}
              onChange={(e) => setTyped({ ...typed, yes: e.target.checked })}
            />{" "}
            {yesText}
          </label>
        </p>
      )}
      {keyed(plan.firstPayees).map(({ key, line: address }, i) => (
        <p key={key}>
          <label>
            This treasury has never paid {address}. Type its last {plan.typedTail} characters to go
            on{" "}
            <input
              name={`confirm-tail-${i}`}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={typed.tails[i] ?? ""}
              onChange={(e) => {
                const tails = [...typed.tails];
                tails[i] = e.target.value;
                setTyped({ ...typed, tails });
              }}
            />
          </label>
        </p>
      ))}
    </div>
  );
}

/**
 * What stands between a person and the sign buttons when the second implementation did not agree
 * or could not run: the sentence that blocks, and for a check that could not run the unticked box
 * that goes on without it. A check that ran and disagreed has no box.
 */
export function SecondCheckGate({
  result,
  skip,
  setSkip,
  verb,
}: {
  result: IndependentResult;
  skip: boolean;
  setSkip: (v: boolean) => void;
  /** "Approving" or "Posting". */
  verb: string;
}) {
  return (
    <>
      {result.blocked !== undefined && !skip && (
        <p role="alert" data-testid="independent-blocked">
          {verb} is blocked here. {result.blocked}
        </p>
      )}
      {result.overridable && (
        <p data-testid="without-second-check-note">
          <label>
            <input
              name="without-second-check"
              data-testid="without-second-check"
              type="checkbox"
              checked={skip}
              onChange={(e) => setSkip(e.target.checked)}
            />{" "}
            Approve without the second check
          </label>{" "}
          {WITHOUT_CHECK_SENTENCE}
        </p>
      )}
    </>
  );
}

/** The line beside a button that is off because a confirmation is not complete: what is still missing. Nothing when nothing is. */
export function StillNeeded({ text }: { text: string | undefined }) {
  return text === undefined ? null : (
    <p data-testid="still-needed" role="status">
      {text}
    </p>
  );
}

/** One plain line that names the command for something this app leaves to the command line by design. */
export function CommandNote({ children }: { children: ReactNode }) {
  return (
    <p data-testid="command-note">
      <small>
        Command line only, by design: {children} The README lists all of them, and the{" "}
        <Link href="/docs/command-line">command line docs</Link> give each command in full.
      </small>
    </p>
  );
}

/** At the top of the reference treasury's pages: it is an example to read, and where to go to make one that works. */
export function ExampleBanner({ address }: { address?: string }) {
  return (
    <p data-testid="reference-readonly" role="note">
      {exampleLineFor(address)} To try what needs a signer,{" "}
      <Link href="/create" data-testid="reference-make-your-own">
        Make your own
      </Link>
      .
    </p>
  );
}

/** A control that needs a signer, off on the reference treasury, with the reason beside it. */
export function ExampleOff({
  testid,
  label,
  address,
  reason = exampleReasonFor(address),
}: {
  testid: string;
  label: string;
  /** The treasury, so the classic reference says "keys" where the smart one says "passkeys". */
  address?: string;
  /** Its own reason, for a control that is off for another cause than needing a signer. */
  reason?: string;
}) {
  return (
    <>
      <button type="button" data-testid={testid} disabled title={reason}>
        {label}
      </button>{" "}
      <small data-testid={`${testid}-reason`}>{reason}</small>
    </>
  );
}

/**
 * The one sentence every wallet button carries: the wallet path has only ever been run with a local
 * key standing in for the wallet. Nothing is hidden by it; it is said where the button is.
 */
export const WALLET_CAVEAT =
  "The wallet button talks to the Varial extension through its published SDK. It has not been tried with a real extension: every test signs with a local key standing in for the wallet, through the same entry point, so a real wallet's own screen and behaviour are unverified.";

export function WalletCaveat() {
  return <small data-testid="wallet-caveat">{WALLET_CAVEAT}</small>;
}
