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
import { Asks, Notice, Placeholder, Confirmation as Result, Steps } from "../design/kit/index.js";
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
  steps = false,
}: {
  app: AppEnv;
  address: string;
  /** Show where the person is (choose, check, post): the rules page does, the standing order form sits in a page with steps of its own. */
  steps?: boolean;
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
  /** What is happening now, in the person's words. */
  const [doing, setDoing] = useState("");
  /** The work in flight sends something to the pool: it may not say that nothing was sent. */
  const [posting, setPosting] = useState(false);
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
    setPosting(false);
    setDoing("Checking against Stellar...");
    setWaitingFor("the chain and the pool");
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

  async function sign(
    how: () => Promise<Proving>,
    via: "passkey" | "wallet" | "signature",
  ): Promise<void> {
    if (!ready || !confirmed(ready.plan, typed)) return;
    call.current++;
    setReading(false);
    setPhase("working");
    setPosting(true);
    setDoing(
      via === "passkey"
        ? "Waiting for your passkey..."
        : via === "wallet"
          ? "Waiting for your wallet..."
          : "Checking your signature...",
    );
    setWaitingFor("the pool");
    setFailedDraft(false);
    setMessage("");
    try {
      const proof = await proveProposer(app, ready, await how());
      setDoing("Posting to the pool...");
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

  const step = posted ? 3 : ready ? 2 : phase === "working" ? 1 : 0;
  return (
    <div data-testid="govern-panel" data-state={phase}>
      {steps && (
        <Steps
          label="Change the rules"
          steps={[{ label: "Choose" }, { label: "Check" }, { label: "Post" }]}
          current={step}
        />
      )}
      {load.phase === "loading" && (
        <Placeholder label="Reading the treasury's rules from Stellar and the pool" />
      )}
      {load.phase === "loading" && (
        <StillWaiting active what="the treasury from the chain and the pool" onRetry={load.retry} />
      )}
      {load.phase === "error" && (
        <Notice
          tone="error"
          title="The treasury could not be read"
          action={<Retry onRetry={load.retry} />}
        >
          {load.error.replace(/ Try again\.$/, "")}
        </Notice>
      )}
      {load.phase === "ready" && load.value.kind === "unavailable" && (
        <Notice tone="warning" title="A change cannot be proposed here" testId="govern-unavailable">
          {load.value.why}
        </Notice>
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
          <Asks asks={["read"]} />
          <p data-testid="govern-check-before">
            Drafts the change and checks it against Stellar. Nothing is sent.
          </p>
          {phase === "working" && <Notice tone="info" busy title={doing} testId="govern-doing" />}
          <StillWaiting
            active={phase === "working"}
            what={waitingFor}
            sends={posting}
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
              <Asks asks={["passkey"]} />
              <p data-testid="govern-post-before">
                {ready.signer.kind === "passkey"
                  ? "Asks your passkey to sign the change and posts it to the pool."
                  : "Asks the proposer's key to sign the change, through a wallet or a pasted signature, and posts it to the pool."}{" "}
                Nothing changes until the governance signers approve it and it is carried out.
              </p>
              <p>
                {ready.signer.kind === "passkey" && (
                  <button
                    type="button"
                    data-testid="govern-passkey"
                    disabled={!mayPost(ok, ready.independent)}
                    onClick={() =>
                      void sign(
                        async () => ({
                          kind: "passkey",
                          kit: (await import("../signers/kits.js")).passkeyKit(app.network),
                        }),
                        "passkey",
                      )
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
                        void sign(
                          async () => ({
                            kind: "wallet",
                            kit: (await import("../signers/kits.js")).varialKit(app.network),
                          }),
                          "wallet",
                        )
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
                  onSubmit={() =>
                    void sign(async () => ({ kind: "paste", signature }), "signature")
                  }
                  disabled={!mayPost(ok, ready.independent)}
                />
              )}
            </div>
          )}
          {phase === "error" && message !== "" && (
            <Notice tone="error" title="The change was not posted" testId="govern-result">
              <pre>{message}</pre>
            </Notice>
          )}
          {phase === "done" && message !== "" && (
            <Result
              tone="success"
              title="Change proposed"
              next="open it so the governance signers can approve it."
              testId="govern-result"
              action={
                posted && (
                  <Link href={`/proposal/${posted.id}`} data-testid="govern-link">
                    Open the proposal
                  </Link>
                )
              }
            >
              {message} The change does nothing until the signers approve it there and it is carried
              out.
            </Result>
          )}
        </>
      )}
    </div>
  );
}
