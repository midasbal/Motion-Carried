import { messageSignerLabel } from "@motion-carried/core";
import { useEffect, useRef, useState } from "react";
import { confirmed, stillNeeded, type Typed } from "../data/approve.js";
import { withDeadline } from "../data/deadline.js";
import type { AppEnv } from "../data/env.js";
import {
  draftGovernance,
  type GovernChange,
  type GovernDrafted,
  governFailure,
} from "../data/govern.js";
import { goOnWithout, mayPost } from "../data/independent.js";
import {
  creatorOf,
  loadPropose,
  type ProposeLoad,
  type ProposeTarget,
  type Proving,
  postProposal,
  proveProposer,
} from "../data/propose.js";
import { EXAMPLE_PREVIEW_REASON, isReferenceTreasury } from "../data/reference.js";
import { failureLines } from "../data/text.js";
import { Link } from "../router.js";
import {
  Confirmation,
  keyed,
  Screen,
  SecondCheckGate,
  StillNeeded,
  WalletCaveat,
} from "./parts.js";
import { PasteArea } from "./paste.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

type Phase = "idle" | "working" | "done" | "error";

/**
 * Everything that happens to a governance change after a form has stated it: who proposes, the
 * preview by core's planner, what a signer confirms on, the typed change id, the proposer's proof
 * and the post. The forms that state a change (the threshold page, the standing order forms) hand
 * it here; nothing about the change is composed in a page.
 */
export function GovernPanel({
  app,
  address,
  change,
  problem,
  intro,
  loaded,
}: {
  app: AppEnv;
  address: string;
  /** The change the form states now, or undefined while the form is not complete. */
  change: GovernChange | undefined;
  /** What is wrong with the form, to be said in place of a draft. */
  problem?: string | undefined;
  /** A sentence under the button, about what posting does. */
  intro?: string;
  /** The treasury as the page around this panel has already read it, so it is read once. */
  loaded?: ProposeLoad;
}) {
  const load = useAsync(
    `govern-target:${address}`,
    async () => loaded ?? loadPropose(app, address),
  );
  const names = app.signerNames();
  const [signerIndex, setSignerIndex] = useState("0");
  const [drafted, setDrafted] = useState<GovernDrafted | undefined>();
  const [typed, setTyped] = useState<Typed>({ id: "", tails: [], yes: false });
  const [pasting, setPasting] = useState(false);
  const [signature, setSignature] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState("");
  const [skipCheck, setSkipCheck] = useState(false);
  const [waitingFor, setWaitingFor] = useState("");
  const [failedDraft, setFailedDraft] = useState(false);
  /** The draft is being read from the chain and the pool: nothing is sent, so it may be asked again at once. */
  const [reading, setReading] = useState(false);
  const call = useRef(0);
  const [posted, setPosted] = useState<{ id: string; text: string } | undefined>();
  const changeKey = JSON.stringify(change, (_k, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );

  // Any change to the form makes a draft stale: it is forgotten, never signed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `changeKey` names the change; the setters are stable.
  useEffect(() => {
    setDrafted(undefined);
    setPosted(undefined);
    setPasting(false);
    setMessage("");
    setPhase("idle");
  }, [changeKey, signerIndex]);

  const target: ProposeTarget | undefined =
    load.phase === "ready" && load.value.kind === "ready" ? load.value.target : undefined;
  const drafted_ = drafted?.kind === "ready" ? drafted.draft : undefined;
  // The box for a check that could not run is ticked on this page; what is signed and posted sees the result with it.
  const ready =
    drafted_ !== undefined && skipCheck
      ? { ...drafted_, independent: goOnWithout(drafted_.independent) }
      : drafted_;
  // The reference treasury's signers were discarded: a change can be drafted and read here, never posted.
  const ok =
    ready !== undefined &&
    !isReferenceTreasury(address) &&
    confirmed(ready.plan, typed) &&
    phase !== "working";

  async function check(t: ProposeTarget, c: GovernChange): Promise<void> {
    const signer = t.signers[Number(signerIndex)];
    if (!signer) {
      setMessage("Choose who is proposing: a current signer of this treasury.");
      setPhase("error");
      return;
    }
    const mine = ++call.current;
    setPhase("working");
    setReading(true);
    setWaitingFor("the chain and the pool to check the change and draft the proposal");
    setFailedDraft(false);
    setSkipCheck(false);
    setMessage("");
    setDrafted(undefined);
    setTyped({ id: "", tails: [], yes: false });
    try {
      const made = await withDeadline("the chain or the pool", () =>
        draftGovernance(app, t, c, signer),
      );
      if (mine !== call.current) return;
      setDrafted(made);
      setPhase("idle");
    } catch (e) {
      if (mine !== call.current) return;
      setMessage(governFailure(e));
      setFailedDraft(true);
      setPhase("error");
    } finally {
      if (mine === call.current) setReading(false);
    }
  }

  async function sign(how: () => Promise<Proving>): Promise<void> {
    if (!ready || !confirmed(ready.plan, typed)) return;
    call.current++;
    setReading(false);
    setPhase("working");
    setWaitingFor("the signer's proof and the pool to post the proposal");
    setFailedDraft(false);
    setMessage("");
    try {
      const proof = await proveProposer(app, ready, await how());
      const done = await postProposal(app, ready, proof);
      setPosted(done);
      setMessage(done.text);
      setDrafted(undefined);
      setPasting(false);
      setPhase("done");
    } catch (e) {
      setMessage(failureLines(e));
      setPhase("error");
    }
  }

  return (
    <div data-testid="govern-panel" data-state={phase}>
      {load.phase === "loading" && <p>Loading...</p>}
      {load.phase === "loading" && (
        <StillWaiting active what="the treasury from the chain and the pool" onRetry={load.retry} />
      )}
      {load.phase === "error" && (
        <>
          <p role="alert">{load.error}</p>
          <p>
            <Retry onRetry={load.retry} />
          </p>
        </>
      )}
      {load.phase === "ready" && load.value.kind === "unavailable" && (
        <p data-testid="govern-unavailable">{load.value.why}</p>
      )}
      {target && (
        <>
          {intro && <p>{intro}</p>}
          <p>
            <label>
              Proposed by{" "}
              <select
                name="govern-signer"
                value={signerIndex}
                onChange={(e) => setSignerIndex(e.target.value)}
              >
                {target.signers.map((s, i) => (
                  <option key={creatorOf(s)} value={String(i)}>
                    {messageSignerLabel(s, names)}
                  </option>
                ))}
              </select>
            </label>
          </p>
          {isReferenceTreasury(address) && (
            <p data-testid="govern-example">{EXAMPLE_PREVIEW_REASON}</p>
          )}
          {problem !== undefined && <p data-testid="govern-problem">{problem}</p>}
          <p>
            <button
              type="button"
              data-testid="govern-check"
              disabled={phase === "working" || change === undefined}
              onClick={() => change && void check(target, change)}
            >
              Check the change and draft the proposal
            </button>
          </p>
          <StillWaiting
            active={phase === "working"}
            what={waitingFor}
            {...(reading && change ? { onRetry: () => void check(target, change) } : {})}
          />
          {phase === "error" && failedDraft && change && (
            <p>
              <Retry onRetry={() => void check(target, change)} />
            </p>
          )}
          {drafted?.kind === "refused" && (
            <p role="alert" data-testid="govern-refused">
              {drafted.why}
            </p>
          )}
          {ready && (
            <div data-testid="govern-draft" data-state="ready">
              {keyed(ready.notes).map(({ key, line }) => (
                <p key={key}>{line}</p>
              ))}
              <Screen testid="govern-preview" text={ready.preview} />
              <p>What you are about to propose, every call of it:</p>
              <ul data-testid="confirm-facts">
                {keyed(ready.facts).map((f) => (
                  <li key={f.key}>{f.line}</li>
                ))}
              </ul>
              <SecondCheckGate
                result={drafted_?.independent ?? ready.independent}
                skip={skipCheck}
                setSkip={setSkipCheck}
                verb="Posting"
              />
              <p data-testid="govern-change-id">
                Change id {ready.changeId}. It is a digest of the treasury and the {ready.callsText}{" "}
                above: type it to post.
              </p>
              <Confirmation
                plan={ready.plan}
                typed={typed}
                setTyped={setTyped}
                verb="post"
                yesText="I have read what this proposal does and post it to the pool"
                code={{
                  name: "change id",
                  shownAt: "the one printed above, not a proposal's short id",
                }}
              />
              <p>
                {ready.signer.kind === "passkey" && (
                  <button
                    type="button"
                    data-testid="govern-passkey"
                    disabled={!mayPost(ok, ready.independent)}
                    onClick={() =>
                      void sign(async () => ({
                        kind: "passkey",
                        kit: (await import("../signers/kits.js")).passkeyKit(app.network),
                      }))
                    }
                  >
                    Sign as proposer with the passkey and post
                  </button>
                )}
                {ready.signer.kind === "g-key" && (
                  <>
                    <button
                      type="button"
                      data-testid="govern-wallet"
                      disabled={!mayPost(ok, ready.independent)}
                      onClick={() =>
                        void sign(async () => ({
                          kind: "wallet",
                          kit: (await import("../signers/kits.js")).varialKit(app.network),
                        }))
                      }
                    >
                      Sign as proposer with a wallet and post
                    </button>{" "}
                    <button
                      type="button"
                      data-testid="govern-paste"
                      disabled={!mayPost(ok, ready.independent)}
                      onClick={() => setPasting(true)}
                    >
                      Sign elsewhere and paste the signature
                    </button>
                  </>
                )}
              </p>
              {phase !== "working" && !isReferenceTreasury(address) && (
                <StillNeeded
                  text={stillNeeded(ready.plan, typed, ready.independent.blocked, "change id")}
                />
              )}
              {ready.signer.kind === "g-key" && (
                <p>
                  <WalletCaveat />
                </p>
              )}
              {pasting && ready.signer.kind === "g-key" && (
                <PasteArea
                  exportLabel="Sign exactly this message as a SEP-53 message with the proposer's key"
                  exportText={ready.message}
                  signedLabel="Signature (128 hexadecimal characters, or base64)"
                  signed={signature}
                  setSigned={setSignature}
                  onSubmit={() => void sign(async () => ({ kind: "paste", signature }))}
                  disabled={!mayPost(ok, ready.independent)}
                />
              )}
            </div>
          )}
          <pre data-testid="govern-result" role={phase === "error" ? "alert" : undefined}>
            {message}
          </pre>
          {posted && (
            <p>
              <Link href={`/proposal/${posted.id}`} data-testid="govern-link">
                Open the proposal
              </Link>{" "}
              The change does nothing until the signers approve it there and it is executed.
            </p>
          )}
        </>
      )}
    </div>
  );
}
