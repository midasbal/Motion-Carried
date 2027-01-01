import type { PoolProposal } from "@motion-carried/core";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AppEnv } from "../data/env.js";
import {
  approvalStopped,
  type Lie,
  type Offer,
  offers,
  type Refusal,
  verdictLine,
  watchRefusal,
} from "../data/lying-pool.js";
import { watchRequested } from "../data/reference.js";
import { failureText } from "../data/text.js";
import { Button, Disclosure, Notice } from "../design/kit/index.js";

/** The sentence before the buttons: what a press does and what it does not. */
export const LYING_POOL_BEFORE =
  "Press one of these. This page takes the answer the pool gave it for this proposal, makes a copy in this browser, changes one thing in the copy, and runs the real check on the copy. The copy is an altered copy made in this browser: the pool and the chain are not changed, nothing is sent, and nothing here can be approved or executed.";

/** The sentence after a press. */
export const LYING_POOL_AFTER =
  "That was an altered copy made in this browser. The pool and the chain were not changed, nothing was sent, and the copy was thrown away.";

/** What the section proves and what it does not. */
export const LYING_POOL_SCOPE =
  "This shows the check on this device refusing an altered pool answer. It does not prove that this site itself was not changed. Rebuilding the independent checker's file from a clone with npm run digest:wasm -- --check, and comparing its hash with the recorded one, covers that.";

const asked = (): boolean =>
  typeof window !== "undefined" && watchRequested(window.location.search);

type Shown =
  | { readonly phase: "idle" }
  | { readonly phase: "running"; readonly lie: Lie }
  | { readonly phase: "done"; readonly result: Refusal }
  | { readonly phase: "error"; readonly lie: Lie; readonly text: string };

/**
 * The section on a proposal page that lets anyone watch this device refuse a lying pool. It holds
 * the answer the page already verified and the app, and nothing else: no signer, no key, and none
 * of the code that approves, executes or posts.
 */
export function LyingPoolSection({ app, held }: { app: AppEnv; held: PoolProposal }) {
  const [shown, setShown] = useState<Shown>({ phase: "idle" });
  const running = useRef(false);
  const box = useRef<HTMLDetailsElement>(null);
  const wanted = asked();
  const choices: Offer[] = useMemo(() => offers(held), [held]);

  useEffect(() => {
    if (wanted && typeof box.current?.scrollIntoView === "function") box.current.scrollIntoView();
  }, [wanted]);

  async function press(lie: Lie): Promise<void> {
    if (running.current) return;
    running.current = true;
    setShown({ phase: "running", lie });
    try {
      setShown({ phase: "done", result: await watchRefusal(app, held, lie) });
    } catch (e) {
      setShown({ phase: "error", lie, text: failureText(e) });
    } finally {
      running.current = false;
    }
  }

  const busy = shown.phase === "running";
  return (
    <Disclosure
      detailsRef={box}
      testId="lying-pool"
      open={wanted || undefined}
      summary="Watch this device refuse a lying pool"
    >
      <p className="pp-lie-line" data-testid="lie-before">
        {LYING_POOL_BEFORE}
      </p>
      <ul className="pp-lies">
        {choices.map((c) => (
          <li key={c.lie}>
            <Button
              press="line"
              size="s"
              data-testid={`lie-${c.lie}`}
              disabled={busy || !c.available}
              onClick={() => void press(c.lie)}
            >
              {c.label}
            </Button>
            {!c.available && <p className="pp-why">{c.why}</p>}
          </li>
        ))}
      </ul>
      {shown.phase === "running" && (
        <Notice tone="info" busy title="Checking the altered copy" testId="lie-running" />
      )}
      {shown.phase === "error" && <Notice tone="error" title={shown.text} />}
      {shown.phase === "done" && <Found r={shown.result} />}
      <p className="pp-note" data-testid="lie-scope">
        {LYING_POOL_SCOPE}
      </p>
    </Disclosure>
  );
}

function Found({ r }: { r: Refusal }) {
  const refused = r.refusal !== undefined;
  return (
    <div className="pp-result" data-testid="lie-result" data-lie={r.lie} data-refused={refused}>
      <p data-testid="lie-verdict" role="status">
        <strong>{verdictLine(r)}</strong>
      </p>
      <p data-testid="lie-changed">What was changed in the copy: {r.changed}.</p>
      <p data-testid="lie-found">
        {refused
          ? `What this device found: it recomputed the proposal from the raw data and the pool's copy does not match, so it refused the copy. ${r.refusal}`
          : "What this device found: nothing wrong with the copy. That should not happen: do not sign anything on this page."}
      </p>
      <p data-testid="lie-control">
        {r.unalteredPasses
          ? "The pool's own, unaltered answer passes the same check."
          : "The pool's own, unaltered answer does not pass the same check either."}
      </p>
      <p data-testid="lie-approve">{approvalStopped(r)}</p>
      <p data-testid="lie-independent">
        What the independent checker (a second implementation in Rust, run in this browser) said
        about the copy: {r.independent.text}
      </p>
      <p data-testid="lie-after">{LYING_POOL_AFTER}</p>
    </div>
  );
}
