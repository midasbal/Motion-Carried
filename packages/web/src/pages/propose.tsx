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
  isExampleTreasury,
  REFERENCE_PAYEE,
  SUGGESTED_AMOUNT,
  SUGGESTED_LABEL,
} from "../data/reference.js";
import { failureLines } from "../data/text.js";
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
      <main data-state="error">
        <h1>Propose a payout</h1>
        <p role="alert">That is not a treasury address (a G or a C address).</p>
      </main>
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
    setWaitingFor("the chain and the pool to check the list and draft the proposal");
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

  async function sign(draft: ReadyDraft, how: () => Promise<Proving>): Promise<void> {
    call.current++;
    setReading(false);
    setPhase("working");
    setWaitingFor("the signer's proof and the pool to post the proposal");
    setFailedDraft(false);
    setMessage("");
    try {
      const proof = await proveProposer(app, draft, await how());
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
  return (
    <main data-state={pageState}>
      <h1>Propose a payout from {address}</h1>
      {isExampleTreasury(address) && <ExampleBanner address={address} />}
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
      {load.phase === "ready" && load.value.kind === "unavailable" && <p>{load.value.why}</p>}
      {target && (
        <section data-testid="propose" data-state={phase}>
          <p>
            The list is checked against the chain and the pool by the same code the command line
            uses, and the proposal is drafted by it. This page keeps no payee book, so the
            first-payment and look-alike checks run on what the pool and the chain know. Nothing is
            posted until a current signer proves they made it.
          </p>
          <CommandNote>
            a payout drafted from an earlier one (<code>carried rerun</code>), an unsigned classic
            transaction made elsewhere (<code>carried adopt</code>), revoking a classic proposal (
            <code>carried revoke</code>), the sequence slots of a classic treasury (
            <code>carried slots</code>) and payee names kept on this machine (
            <code>carried payee add</code>).
          </CommandNote>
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
              payee of the reference payout (an existing test network account). Replace any part of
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
              <p>
                {ready.signer.kind === "passkey" && (
                  <button
                    type="button"
                    data-testid="propose-passkey"
                    disabled={!may}
                    onClick={() =>
                      void sign(gated ?? ready, async () => ({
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
                      data-testid="propose-wallet"
                      disabled={!may}
                      onClick={() =>
                        void sign(gated ?? ready, async () => ({
                          kind: "wallet",
                          kit: (await import("../signers/kits.js")).varialKit(app.network),
                        }))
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
                    void sign(gated ?? ready, async () => ({ kind: "paste", signature }))
                  }
                  disabled={!may}
                />
              )}
            </div>
          )}
          <pre data-testid="propose-result" role={phase === "error" ? "alert" : undefined}>
            {message}
          </pre>
          {posted && (
            <p>
              <Link href={`/proposal/${posted.id}`} data-testid="propose-link">
                Open the proposal
              </Link>
            </p>
          )}
        </section>
      )}
    </main>
  );
}
