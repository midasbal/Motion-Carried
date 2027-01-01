import {
  MAX_LIST_BYTES,
  messageSignerLabel,
  recognise,
  short,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import { useRef, useState } from "react";
import { confirmed, neededLine, stillNeeded, type Typed } from "../data/approve.js";
import { browserListStore } from "../data/creation-record.js";
import { withDeadline } from "../data/deadline.js";
import type { AppEnv } from "../data/env.js";
import { announceGuide, noteGuide } from "../data/guide.js";
import { goOnWithout, mayPost } from "../data/independent.js";
import {
  creatorOf,
  type Drafted,
  draftPayout,
  loadPropose,
  noRuleSentence,
  PAYEE_EXAMPLE_LINE,
  type ProposeTarget,
  type Proving,
  postProposal,
  proveProposer,
  type ReadyDraft,
  ruleForAsset,
} from "../data/propose.js";
import {
  exampleReasonFor,
  isExampleTreasury,
  REFERENCE_PAYEE,
  SUGGESTED_AMOUNT,
  SUGGESTED_LABEL,
} from "../data/reference.js";
import { failureLines } from "../data/text.js";
import {
  Asks,
  BackLink,
  Disclosure,
  Notice,
  Page,
  PageHead,
  Placeholder,
  Confirmation as Result,
  ShortId,
  Steps,
} from "../design/kit/index.js";
import { Link } from "../router.js";
import {
  CommandNote,
  Confirmation,
  ExampleBanner,
  keyed,
  Screen,
  SecondCheckGate,
  StillNeeded,
  WalletCaveat,
} from "./parts.js";
import { PasteArea } from "./paste.js";
import type { PageProps } from "./props.js";
import { useAsync } from "./use-async.js";
import { Retry, StillWaiting } from "./waiting.js";

type Phase = "idle" | "working" | "done" | "error";

export function ProposePage({ app, params }: PageProps) {
  const named = recognise(params.address ?? "");
  if (named.kind !== "treasury") {
    return (
      <Page
        state="error"
        head={
          <PageHead
            label="Propose a payout"
            title="Propose a payout"
            lead="Pick a treasury first: a payout is always proposed from one."
          />
        }
      >
        <Notice tone="error" title="That is not a treasury address">
          A treasury address starts with C (a smart treasury) or G (a classic one) and is 56
          characters long. Open your treasury's page and press Propose a payout there.
        </Notice>
      </Page>
    );
  }
  return <Propose app={app} address={named.address} />;
}

function Propose({ app, address }: { app: AppEnv; address: string }) {
  const load = useAsync(`propose:${address}`, () => loadPropose(app, address));
  const [list, setList] = useState("");
  const [asset, setAsset] = useState("");
  const [label, setLabel] = useState("");
  const [chosenRule, setRule] = useState("");
  const names = app.signerNames();
  const [signerIndex, setSignerIndex] = useState("0");
  const [drafted, setDrafted] = useState<Drafted | undefined>();
  const [typed, setTyped] = useState<Typed>({ id: "", tails: [], yes: false });
  const [pasting, setPasting] = useState(false);
  const [signature, setSignature] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState("");
  const [skipCheck, setSkipCheck] = useState(false);
  const [waitingFor, setWaitingFor] = useState("");
  /** What is happening now, in the person's words: shown while the work runs. */
  const [doing, setDoing] = useState("");
  /** The work in flight sends something to the pool: it may not say that nothing was sent. */
  const [posting, setPosting] = useState(false);
  const [failedDraft, setFailedDraft] = useState(false);
  /** The draft is being read from the chain and the pool: nothing is sent, so it may be asked again at once. */
  const [reading, setReading] = useState(false);
  const call = useRef(0);
  const [posted, setPosted] = useState<{ id: string; text: string } | undefined>();

  const target: ProposeTarget | undefined =
    load.phase === "ready" && load.value.kind === "ready" ? load.value.target : undefined;
  const pageState =
    load.phase === "loading"
      ? "loading"
      : load.phase === "error"
        ? "error"
        : load.value.kind === "unavailable"
          ? "unavailable"
          : "ready";
  const ready = drafted?.kind === "ready" ? drafted.draft : undefined;
  // Until a person picks one, the rule a payout is most likely under: the one named for payouts.
  const rule = chosenRule !== "" ? chosenRule : target ? ruleForAsset(target, asset) : "0";
  const missing =
    target && chosenRule === "" && rule === "" ? noRuleSentence(target, asset) : undefined;

  /** Any change to the list or the signer makes the draft stale: it is forgotten, never signed. */
  function edit<T>(set: (v: T) => void): (v: T) => void {
    return (v) => {
      set(v);
      setDrafted(undefined);
      setPosted(undefined);
      setPasting(false);
      setMessage("");
      setPhase("idle");
    };
  }

  async function onFile(file: File | undefined): Promise<void> {
    if (!file) return;
    if (file.size > MAX_LIST_BYTES) {
      setMessage(
        `${file.name} is larger than ${MAX_LIST_BYTES} bytes. Split the payout into several lists.`,
      );
      setPhase("error");
      return;
    }
    edit(setList)(await file.text());
  }

  async function check(t: ProposeTarget): Promise<void> {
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
      const made = await withDeadline("the chain or the pool", (alive) =>
        draftPayout(app, t, { list, asset, label, rule: Number(rule), signer }, alive),
      );
      if (mine !== call.current) return;
      setDrafted(made);
      setPhase("idle");
    } catch (e) {
      if (mine !== call.current) return;
      setMessage(failureLines(e));
      setFailedDraft(true);
      setPhase("error");
    } finally {
      if (mine === call.current) setReading(false);
    }
  }

  async function sign(
    draft: ReadyDraft,
    how: () => Promise<Proving>,
    via: "passkey" | "wallet" | "signature",
  ): Promise<void> {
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
      const proof = await proveProposer(app, draft, await how());
      setDoing("Posting to the pool...");
      const done = await postProposal(app, draft, proof);
      setPosted(done);
      noteGuide(browserListStore(), app.network.name, { proposal: done.id }, app.now());
      announceGuide();
      setMessage(done.text);
      setDrafted(undefined);
      setPasting(false);
      setPhase("done");
    } catch (e) {
      setMessage(failureLines(e));
      setPhase("error");
    }
  }

  const gated =
    ready !== undefined && skipCheck
      ? { ...ready, independent: goOnWithout(ready.independent) }
      : ready;
  const ok = ready !== undefined && confirmed(ready.plan, typed) && phase !== "working";
  const may = mayPost(ok, { blocked: gated?.independent.blocked });
  const step = posted ? 3 : ready ? 2 : phase === "working" ? 1 : 0;
  return (
    <Page
      state={pageState}
      head={
        <PageHead
          back={<BackLink address={address} />}
          label="Propose a payout"
          title="Propose a payout"
          lead={
            <>
              From treasury <ShortId value={address} label="treasury address" copy={false} />.
              Nothing moves until the signers approve it.
            </>
          }
          status={
            posted
              ? "Proposed"
              : isExampleTreasury(address)
                ? "Read only example"
                : ready
                  ? "Checked: ready to post"
                  : "Not posted yet"
          }
          tone={posted ? "success" : isExampleTreasury(address) ? "info" : "neutral"}
        />
      }
    >
      <Steps
        label="Propose a payout"
        steps={[{ label: "Fill in" }, { label: "Check" }, { label: "Post" }]}
        current={step}
      />
      {isExampleTreasury(address) && <ExampleBanner address={address} />}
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
        <Notice tone="warning" title="A payout cannot be proposed here">
          {load.value.why}
        </Notice>
      )}
      {target && (
        <section data-testid="propose" data-state={phase}>
          <p>
            Each line you write is checked against Stellar and the pool, and the proposal is drafted
            from it. This page keeps no payee book, so the first-payment and look-alike checks run
            on what the pool and Stellar know. Nothing is posted until a current signer proves they
            made it.
          </p>
          <Disclosure summary="Also on the command line">
            <CommandNote>
              a payout drafted from an earlier one (<code>carried rerun</code>), an unsigned classic
              transaction made elsewhere (<code>carried adopt</code>), revoking a classic proposal (
              <code>carried revoke</code>), the sequence slots of a classic treasury (
              <code>carried slots</code>) and payee names kept on this machine (
              <code>carried payee add</code>).
            </CommandNote>
          </Disclosure>
          <p>
            <label>
              Payees, one per line: address,amount[,asset[,memo]]
              <br />
              <small data-testid="propose-list-example">
                For example: <code>{PAYEE_EXAMPLE_LINE}</code> (a made-up line: replace it with a
                real address)
              </small>
              <br />
              <textarea
                name="payees"
                data-testid="propose-list"
                rows={8}
                cols={100}
                spellCheck={false}
                value={list}
                onChange={(e) => edit(setList)(e.target.value)}
              />
            </label>
          </p>
          <p>
            <button
              type="button"
              data-testid="propose-suggest"
              onClick={() => {
                edit(setList)(`${REFERENCE_PAYEE},${SUGGESTED_AMOUNT},XLM`);
                edit(setLabel)(SUGGESTED_LABEL);
              }}
            >
              Suggest a first payout
            </button>{" "}
            <small>
              {short(REFERENCE_PAYEE)}: {SUGGESTED_AMOUNT} XLM, labelled "{SUGGESTED_LABEL}", the
              payee of the example payout (an existing test network account). Replace any part of
              it.
            </small>
          </p>
          <p>
            <label>
              or load a CSV file{" "}
              <input
                name="payees-file"
                data-testid="propose-file"
                type="file"
                accept=".csv,text/csv,text/plain"
                onChange={(e) => void onFile(e.target.files?.[0])}
              />
            </label>
          </p>
          <p>
            <label>
              Asset of lines that name none (XLM, CODE:ISSUER or a token contract){" "}
              <input
                name="asset"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="XLM"
                value={asset}
                onChange={(e) => {
                  edit(setAsset)(e.target.value);
                  edit(setRule)("");
                }}
              />
            </label>
          </p>
          {!target.classic && target.tokens.length > 1 && (
            <p>
              <label>
                Pay in{" "}
                <select
                  name="pay-in"
                  data-testid="propose-token"
                  value={
                    target.tokens.find((t) => t.contract === asset.trim())?.contract ??
                    (asset.trim() === ""
                      ? (target.tokens.find((t) => t.contract === TESTNET_CONTRACTS.nativeAsset)
                          ?.contract ?? "")
                      : "")
                  }
                  onChange={(e) => {
                    const t = target.tokens.find((x) => x.contract === e.target.value);
                    edit(setAsset)(
                      t ? (t.contract === TESTNET_CONTRACTS.nativeAsset ? "" : t.contract) : "",
                    );
                    edit(setRule)("");
                  }}
                >
                  {target.tokens.map((t) => (
                    <option key={t.contract} value={t.contract}>
                      {t.label} ({short(t.contract)})
                    </option>
                  ))}
                </select>
              </label>{" "}
              (this treasury has a payout rule for each of these tokens; the rule below is the one
              that approves the token chosen. A name beside a token is the name its payout rule was
              given, taken from the token's own name for itself: it is unverified, and the contract
              in brackets is what identifies the token.)
            </p>
          )}
          {missing !== undefined && (
            <p role="alert" data-testid="no-payout-rule">
              {missing}
            </p>
          )}
          {!target.classic && target.rules.length > 0 && (
            <p>
              <label>
                Rule that approves the payout{" "}
                <select name="rule" value={rule} onChange={(e) => edit(setRule)(e.target.value)}>
                  {rule === "" && (
                    <option value="" disabled>
                      No payout rule for this asset
                    </option>
                  )}
                  {target.rules.map((r) => (
                    <option key={r.id} value={String(r.id)}>
                      {r.id}: {r.name}
                    </option>
                  ))}
                </select>
              </label>
            </p>
          )}
          <p>
            <label>
              Label shown to signers (optional){" "}
              <input
                name="label"
                type="text"
                autoComplete="off"
                value={label}
                onChange={(e) => edit(setLabel)(e.target.value)}
              />
            </label>
          </p>
          <p>
            <label>
              Proposed by{" "}
              <select
                name="signer"
                value={signerIndex}
                onChange={(e) => edit(setSignerIndex)(e.target.value)}
              >
                {target.signers.map((s, i) => (
                  <option key={creatorOf(s)} value={String(i)}>
                    {messageSignerLabel(s, names)}
                  </option>
                ))}
              </select>
            </label>
          </p>
          <p>
            <button
              type="button"
              data-testid="propose-check"
              disabled={
                phase === "working" ||
                list.trim() === "" ||
                isExampleTreasury(address) ||
                (!target.classic && rule === "")
              }
              onClick={() => void check(target)}
            >
              Check the list and draft the proposal
            </button>
          </p>
          {isExampleTreasury(address) && (
            <p data-testid="propose-check-reason">{exampleReasonFor(address)}</p>
          )}
          <Asks asks={["read"]} />
          <p data-testid="propose-check-before">
            Builds the payout from your list and checks it against Stellar's rules for this
            treasury. Nothing is sent.
          </p>
          {phase === "working" && <Notice tone="info" busy title={doing} testId="propose-doing" />}
          {phase !== "working" && !isExampleTreasury(address) && (
            <StillNeeded
              text={neededLine([
                ...(list.trim() === ""
                  ? ["the payee list filled in above (one payee per line)"]
                  : []),
                ...(!target.classic && rule === "" ? ["a payout rule chosen above"] : []),
              ])}
            />
          )}
          <StillWaiting
            active={phase === "working"}
            what={waitingFor}
            sends={posting}
            {...(reading ? { onRetry: () => void check(target) } : {})}
          />
          {phase === "error" && failedDraft && (
            <p>
              <Retry onRetry={() => void check(target)} />
            </p>
          )}
          {drafted?.kind === "blocked" && (
            <div data-testid="propose-draft" data-state="blocked">
              <Screen testid="propose-preflight" text={drafted.preflight} />
              <p role="alert">{drafted.why}</p>
            </div>
          )}
          {ready && (
            <div data-testid="propose-draft" data-state="ready">
              <Screen testid="propose-preflight" text={ready.preflight} />
              {ready.balanceLines.length > 0 && (
                <Screen testid="propose-balance" text={ready.balanceLines.join("\n")} />
              )}
              <p data-testid="propose-totals">{ready.totals}</p>
              <ul data-testid="propose-ends">
                {keyed(ready.ends).map(({ key, line }) => (
                  <li key={key}>{line}</li>
                ))}
              </ul>
              <p>What you are about to propose, every chunk of it:</p>
              <ul data-testid="confirm-facts">
                {keyed(ready.facts).map((f) => (
                  <li key={f.key}>{f.line}</li>
                ))}
              </ul>
              <SecondCheckGate
                result={ready.independent}
                skip={skipCheck}
                setSkip={setSkipCheck}
                verb="Posting"
              />
              <Confirmation
                plan={ready.plan}
                typed={typed}
                setTyped={setTyped}
                verb="post"
                yesText="I have read what this proposal does and post it to the pool"
              />
              <Asks asks={["passkey"]} />
              <p data-testid="propose-post-before">
                {ready.signer.kind === "passkey"
                  ? "Asks your passkey to sign this proposal and posts it to the pool."
                  : "Asks the proposer's key to sign this proposal, through a wallet or a pasted signature, and posts it to the pool."}{" "}
                It pays nothing until the signers approve it and someone carries it out. You can
                cancel it until then.
              </p>
              <p>
                {ready.signer.kind === "passkey" && (
                  <button
                    type="button"
                    data-testid="propose-passkey"
                    disabled={!may}
                    onClick={() =>
                      void sign(
                        gated ?? ready,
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
                      data-testid="propose-wallet"
                      disabled={!may}
                      onClick={() =>
                        void sign(
                          gated ?? ready,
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
                      data-testid="propose-paste"
                      disabled={!may}
                      onClick={() => setPasting(true)}
                    >
                      Sign elsewhere and paste the signature
                    </button>
                  </>
                )}
              </p>
              {phase !== "working" && (
                <StillNeeded text={stillNeeded(ready.plan, typed, gated?.independent.blocked)} />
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
                    void sign(
                      gated ?? ready,
                      async () => ({ kind: "paste", signature }),
                      "signature",
                    )
                  }
                  disabled={!may}
                />
              )}
            </div>
          )}
          {phase === "error" && message !== "" && (
            <Notice tone="error" title="The payout was not posted" testId="propose-result">
              <pre>{message}</pre>
            </Notice>
          )}
          {phase === "done" && message !== "" && (
            <Result
              tone="success"
              title="Proposed"
              next="open it and approve it, or ask another signer to."
              testId="propose-result"
              action={
                posted && (
                  <Link href={`/proposal/${posted.id}`} data-testid="propose-link">
                    Open the proposal
                  </Link>
                )
              }
            >
              {message}
            </Result>
          )}
        </section>
      )}
    </Page>
  );
}
