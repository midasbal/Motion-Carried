import { recognise } from "@motion-carried/core";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { withDeadline } from "../data/deadline.js";
import { failureText } from "../data/text.js";
import {
  loadVerify,
  MAX_FILE_BYTES,
  recognisedSentence,
  type VerifyResult,
  verifySource,
} from "../data/verify.js";
import { Button, FileField, Notice, TextField } from "../design/kit/index.js";
import { Link } from "../router.js";
import { AttestSection } from "./attest.js";
import { keyed, Screen } from "./parts.js";
import { ProposalDetail } from "./proposal-detail.js";
import type { PageProps } from "./props.js";
import { Retry, StillWaiting } from "./waiting.js";
import "../design/cards.css";
import "../design/verify-form.css";

type Phase = "idle" | "loading" | "ready" | "error";

function Result({ app, result }: { app: PageProps["app"]; result: VerifyResult }) {
  switch (result.kind) {
    case "proposal":
      return <ProposalDetail page={result.page} withLink />;
    case "transaction":
      return (
        <>
          {keyed(result.lines).map(({ key, line }) => (
            <p key={key}>{line}</p>
          ))}
          {result.proposals.map((p) => (
            <ProposalDetail key={p.id} page={p} withLink />
          ))}
        </>
      );
    case "treasury":
      return (
        <p>
          <Link href={`/treasury/${encodeURIComponent(result.address)}`}>
            Open the treasury {result.address}
          </Link>
        </p>
      );
    case "decode":
      return <Screen text={result.lines.join("\n")} />;
    case "audit": {
      const verdict = verdictOf(result.verdict.ok, result.verdict.text);
      return (
        <>
          <Notice tone={verdict.tone} title={verdict.title} testId="verify-verdict">
            {result.verdict.text}
          </Notice>
          <Screen text={result.text} />
          {result.attest && <AttestSection app={app} pack={result.attest} />}
        </>
      );
    }
    case "message":
      return result.tone === "info" ? (
        <Notice tone="info">{result.text}</Notice>
      ) : (
        <Notice tone="warning" title="This could not be checked">
          {result.text}
        </Notice>
      );
  }
}

/**
 * The verdict of a pack, said before its whole result: it holds (nothing failed and every check was
 * made, which core says only once something was compared with the chain), something failed, or it
 * could be checked only in part. It repeats the verification's own sentence under a short title; it
 * adds nothing to what was checked.
 */
function verdictOf(
  ok: boolean,
  text: string,
): { tone: "success" | "warning" | "error"; title: string } {
  if (!ok) return { tone: "error", title: "Something in this pack failed" };
  if (/every check could be made/.test(text)) return { tone: "success", title: "These books hold" };
  return { tone: "warning", title: "Checked only in part" };
}

/** A text for the page to check as if it had been typed or chosen: a new `id` makes the page check it again. */
export interface VerifyRequest {
  readonly id: number;
  readonly text: string;
  /** Told once how the check ended, so the place that asked can show it beside what it asked about. */
  readonly settled?: (outcome: VerifyOutcome) => void;
}

/** How a requested check ended: what it came to, that it could not be made, or that a newer one took its place. */
export type VerifyOutcome =
  | { readonly kind: "audit"; readonly ok: boolean; readonly text: string }
  | { readonly kind: "other" }
  | { readonly kind: "error"; readonly text: string }
  | { readonly kind: "replaced" };

/** The sentence beside a pack when its check has ended: the verdict first, then where the rest is. */
export function endedText(outcome: VerifyOutcome): string {
  switch (outcome.kind) {
    case "audit":
      return `${outcome.text} The whole result is below.`;
    case "error":
      return `The check could not be made: ${outcome.text}`;
    case "replaced":
      return "Another check was started, so this one was dropped.";
    case "other":
      return "Checked. The result is below.";
  }
}

export function VerifyPage({
  app,
  above,
  request,
  heading = "Verify anything",
  beforeForm,
  afterResult,
  suggest,
}: PageProps & {
  readonly above?: ReactNode;
  readonly request?: VerifyRequest;
  /** The heading over the checking part of the page. */
  readonly heading?: ReactNode;
  /** Shown between the heading and the form (the reference packs, on the first page). */
  readonly beforeForm?: ReactNode;
  /** Shown under the result (the sample packs, on the Verify page). */
  readonly afterResult?: ReactNode;
  /** A value the box offers to fill itself with when it is pressed. */
  readonly suggest?: { readonly label: string; readonly value: string };
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [recognised, setRecognised] = useState("");
  const [result, setResult] = useState<VerifyResult>();
  const [error, setError] = useState<string>();
  /** The name of the file chosen, shown beside the button that chooses it. */
  const [chosen, setChosen] = useState("");
  const fieldId = useId();
  /** What was given is not something Verify reads (recognisedSentence's "Not recognised"). */
  const unread = recognised.startsWith("Not recognised");
  const latest = useRef(0);
  const lastText = useRef("");

  async function run(text: string): Promise<VerifyOutcome> {
    const mine = ++latest.current;
    lastText.current = text;
    const found = recognise(text);
    setRecognised(recognisedSentence(found));
    setResult(undefined);
    setError(undefined);
    setPhase("loading");
    try {
      const answer = await withDeadline("the chain or the pool", () => loadVerify(app, found));
      if (mine !== latest.current) return { kind: "replaced" };
      setResult(answer);
      setPhase("ready");
      return answer.kind === "audit"
        ? { kind: "audit", ok: answer.verdict.ok, text: answer.verdict.text }
        : { kind: "other" };
    } catch (e) {
      if (mine !== latest.current) return { kind: "replaced" };
      const text = failureText(e);
      setError(text);
      setPhase("error");
      return { kind: "error", text };
    }
  }

  const asked = useRef(0);
  useEffect(() => {
    if (request === undefined || request.id === asked.current) return;
    asked.current = request.id;
    void run(request.text).then((outcome) => request.settled?.(outcome));
  });

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const { elements } = event.currentTarget;
    const field = elements.namedItem("input") as HTMLInputElement;
    const picker = elements.namedItem("file") as HTMLInputElement;
    const source = verifySource(field.value, picker.files?.[0]);
    if (typeof source === "string") void run(source);
    else void choose(source);
  };

  const choose = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setRecognised("Not recognised: that file is larger than any proposal file or audit pack.");
      setResult(undefined);
      setPhase("ready");
      return;
    }
    await run(await file.text());
  };

  return (
    <main data-state={phase} className="vp">
      {above}
      {above === undefined ? <h1>{heading}</h1> : <h2>{heading}</h2>}
      {beforeForm}
      <p>
        Paste an id or an address, or open a file: your own browser works it out again from
        Stellar's record, and takes nothing the pool or the file says on trust.
      </p>
      <form onSubmit={submit} className="vf pcard">
        <TextField
          label="Proposal id, hash, address or transaction"
          id={`${fieldId}-input`}
          data-testid="verify-input"
          name="input"
          aria-invalid={unread ? "true" : undefined}
          after={
            suggest && (
              <button
                type="button"
                data-testid="verify-suggest"
                className="kl"
                data-size="s"
                onClick={(e) => {
                  const field = e.currentTarget.form?.elements.namedItem(
                    "input",
                  ) as HTMLInputElement | null;
                  if (!field) return;
                  field.value = suggest.value;
                  field.focus();
                }}
              >
                {suggest.label}
              </button>
            )
          }
        />
        <FileField
          label="Or a proposal file or audit pack"
          name="file"
          accept=".json,application/json"
          chosen={chosen}
          onChange={(e) => {
            // The field is emptied, so what is on show and what Verify reads stay the same.
            const field = e.target.form?.elements.namedItem("input") as HTMLInputElement | null;
            if (field) field.value = "";
            setChosen(e.target.files?.[0]?.name ?? "");
            void choose(e.target.files?.[0]);
          }}
        />
        <Button type="submit" size="l" className="vf-go">
          Verify
        </Button>
      </form>
      {unread ? (
        <Notice tone="warning" title="Verify cannot read this" className="vf-state">
          {/* The notice's title says it is not recognised; the sentence says why. */}
          <p data-testid="recognised">{recognised.replace(/^Not recognised: /, "")}</p>
        </Notice>
      ) : (
        <p data-testid="recognised" className="vf-recognised">
          {recognised}
        </p>
      )}
      <section data-testid="result" className="vf-result">
        {phase === "loading" && (
          <Notice
            tone="info"
            busy
            title="Checking"
            className="vf-state"
            action={
              <StillWaiting
                active
                what="the answer to this lookup"
                onRetry={() => void run(lastText.current)}
              />
            }
          >
            Reading what it needs from Stellar's record and the pool, and recomputing it here.
            Nothing is sent.
          </Notice>
        )}
        {error && (
          <Notice
            tone="error"
            title="The check could not finish"
            className="vf-state"
            action={<Retry onRetry={() => void run(lastText.current)} />}
          >
            {error}
          </Notice>
        )}
        {/* Input Verify cannot read is said once, in the notice above; the rest is its answer. */}
        {result && !unread && <Result app={app} result={result} />}
      </section>
      {afterResult}
    </main>
  );
}
