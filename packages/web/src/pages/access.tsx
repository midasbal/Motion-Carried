import { type ReadAccessRequest, recognise } from "@motion-carried/core";
import { useEffect, useState } from "react";
import {
  type AccessAction,
  type AccessTarget,
  accessConfirmLabel,
  accessOffLabel,
  accessRequest,
  accessSentence,
  DEFAULT_DAYS,
  loadAccess,
  type Proof,
  proveAccess,
  sendAccess,
} from "../data/access.js";
import { neededLine } from "../data/approve.js";
import type { AppEnv } from "../data/env.js";
import { signingRefusal } from "../data/signing.js";
import { failureText } from "../data/text.js";
import { Asks, Notice, Placeholder } from "../design/kit/index.js";
import { StillNeeded, WalletCaveat } from "./parts.js";
import { PasteArea } from "./paste.js";
import { useAsync } from "./use-async.js";

type Phase = "idle" | "working" | "done" | "error";
type ProofKind = "passkey" | "wallet" | "paste";

/** The signer's proof as the chosen kind asks for it; the browser signers are loaded only when one is used. */
async function proofFor(
  app: AppEnv,
  kind: ProofKind,
  pasted: { address: string; signature: string },
): Promise<Proof> {
  if (kind === "paste") return { kind, ...pasted };
  const kits = await import("../signers/kits.js");
  return kind === "passkey"
    ? { kind, kit: kits.passkeyKit(app.network) }
    : { kind, kit: kits.varialKit(app.network) };
}

/** The message waiting for a signature made elsewhere. */
interface Waiting {
  readonly request: ReadAccessRequest;
  readonly treasury: string;
}

/**
 * Read access from the tokens page: turn private reads on or off, issue a read token, revoke one.
 * Each is signed by a current signer of the treasury (a passkey, a wallet, or a signature pasted back).
 */
export function AccessSection({ app, onChanged }: { app: AppEnv; onChanged: () => void }) {
  const refusal = signingRefusal(app);
  const [typedTreasury, setTypedTreasury] = useState("");
  const named = recognise(typedTreasury);
  const treasury = named.kind === "treasury" ? named.address : "";
  const [round, setRound] = useState(0);
  const load = useAsync(`access:${treasury}:${round}`, async () =>
    treasury === "" ? undefined : loadAccess(app, treasury),
  );
  const [proof, setProof] = useState<ProofKind>("passkey");
  const [days, setDays] = useState(String(DEFAULT_DAYS));
  const [tabOnly, setTabOnly] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [confirmedOff, setConfirmedOff] = useState(false);
  const [address, setAddress] = useState("");
  const [signature, setSignature] = useState("");
  const [waiting, setWaiting] = useState<Waiting | undefined>();
  const [phase, setPhase] = useState<Phase>("idle");
  const [result, setResult] = useState("");
  const [issued, setIssued] = useState("");

  const target: AccessTarget | undefined =
    load.phase === "ready" && load.value?.kind === "ready" ? load.value.target : undefined;
  const state = refusal
    ? "unavailable"
    : load.phase === "loading"
      ? "working"
      : load.phase === "error"
        ? "error"
        : load.value?.kind === "unavailable"
          ? "unavailable"
          : phase;

  // The tick confirms one action on one treasury for these days: it ends with that action, and
  // when the treasury or the days change it no longer says what it was ticked for.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the treasury and the days are what resets it
  useEffect(() => {
    setConfirmed(false);
    setConfirmedOff(false);
    setWaiting(undefined);
  }, [treasury, days]);

  async function act(action: AccessAction): Promise<void> {
    if (!target) return;
    // Turning private reads off has its own tick; the shared one never covers it.
    const tick = action.kind === "off" ? confirmedOff : confirmed;
    setConfirmed(false);
    setConfirmedOff(false);
    setPhase("working");
    setResult("");
    setIssued("");
    try {
      const request = accessRequest(app, target.treasury, action, tick);
      if (proof === "paste") {
        // The signature is made elsewhere: the message is shown, and the send waits for it.
        setWaiting({ request, treasury: target.treasury });
        setSignature("");
        setPhase("idle");
        return;
      }
      await complete(target, request);
    } catch (e) {
      setResult(failureText(e));
      setPhase("error");
    }
  }

  async function complete(into: AccessTarget, request: ReadAccessRequest): Promise<void> {
    try {
      const how = await proofFor(app, proof, { address, signature });
      const body = await proveAccess(app, into, request, how);
      const done = await sendAccess(app, into.treasury, request, body, tabOnly);
      setResult(done.text);
      setIssued(done.issued ?? "");
      setWaiting(undefined);
      setSignature("");
      setPhase("done");
      setRound((r) => r + 1);
      onChanged();
    } catch (e) {
      setResult(failureText(e));
      setPhase("error");
    }
  }

  const busy = phase === "working" || load.phase === "loading";
  const blocked = busy || !target || !confirmed;
  const blockedOff = busy || !target || !confirmedOff;
  return (
    <section className="pg-sec" data-testid="access" data-state={state} id="manage">
      <div className="pg-sec-head">
        <h2 className="pg-sec-title">Manage private reads</h2>
        <p className="pg-sec-lead">
          For a current signer of a treasury: turn private reads on or off, issue a read token or
          revoke one.
        </p>
      </div>
      {refusal && (
        <Notice tone="info" title="Not available here">
          {refusal}
        </Notice>
      )}
      {!refusal && (
        <div>
          <p>
            Each change is signed by a current signer of the treasury: with a passkey, a wallet, or
            a signature made elsewhere and pasted back. A token is shown once, when it is issued,
            and kept in this browser.
          </p>
          <p>
            <label>
              Treasury address{" "}
              <input
                name="access-treasury"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={typedTreasury}
                onChange={(e) => {
                  setTypedTreasury(e.target.value);
                  setWaiting(undefined);
                }}
              />
            </label>
          </p>
          {typedTreasury.trim() !== "" && !treasury && (
            <p role="alert">Give the treasury address (a G or a C address).</p>
          )}
          {load.phase === "loading" && treasury !== "" && (
            <Placeholder
              label="Reading the treasury's signers from Stellar and the pool"
              lines={2}
            />
          )}
          {load.phase === "error" && (
            <Notice
              tone="error"
              title="The treasury could not be read"
              action={
                <button type="button" onClick={() => setRound((r) => r + 1)}>
                  Try again
                </button>
              }
            >
              {load.error.replace(/ Try again\.$/, "")}
            </Notice>
          )}
          {load.phase === "ready" && load.value?.kind === "unavailable" && (
            <Notice tone="warning" title="Private reads cannot be changed here">
              {load.value.why}
            </Notice>
          )}
          <fieldset>
            <legend>Signature by</legend>
            {(["passkey", "wallet", "paste"] as const).map((kind) => (
              <label key={kind}>
                <input
                  type="radio"
                  name="proof"
                  value={kind}
                  checked={proof === kind}
                  onChange={() => {
                    setProof(kind);
                    setWaiting(undefined);
                  }}
                />{" "}
                {kind === "passkey"
                  ? "a passkey"
                  : kind === "wallet"
                    ? "a wallet (Varial)"
                    : "a signature pasted back"}{" "}
              </label>
            ))}
          </fieldset>
          {proof === "wallet" && (
            <p>
              <WalletCaveat />
            </p>
          )}
          {proof === "paste" && (
            <p>
              <label>
                G address of the signer{" "}
                <input
                  name="proof-address"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                />
              </label>
            </p>
          )}
          <p>
            <label>
              Days a new token lives{" "}
              <input
                name="token-days"
                type="number"
                min={1}
                max={90}
                value={days}
                onChange={(e) => setDays(e.target.value)}
              />
            </label>{" "}
            <label>
              <input
                name="access-tab"
                type="checkbox"
                checked={tabOnly}
                onChange={(e) => setTabOnly(e.target.checked)}
              />{" "}
              Keep an issued token for this tab only
            </label>
          </p>
          {target && (
            <p>
              <label>
                <input
                  name="access-confirm"
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />{" "}
                {accessConfirmLabel(target.treasury, Number(days))}
              </label>
            </p>
          )}
          {!busy && (
            <StillNeeded
              text={neededLine([
                ...(target ? [] : ["the treasury loaded above"]),
                ...(target && !confirmed ? ["the confirmation box above ticked"] : []),
              ])}
            />
          )}
          <Asks asks={[proof === "paste" ? "read" : "passkey"]} />
          <p data-testid="access-before">
            {proof === "passkey"
              ? "Asks your passkey to sign the change, then the pool applies it."
              : proof === "wallet"
                ? "Asks your wallet to sign the change, then the pool applies it."
                : "Shows the message to sign elsewhere; nothing is sent until you paste the signature back."}{" "}
            Turning private reads on or issuing a token can be undone by turning them off or
            revoking the token.
          </p>
          <p>
            <button
              type="button"
              data-testid="private-on"
              disabled={blocked}
              onClick={() => void act({ kind: "on" })}
            >
              Turn private reads on
            </button>{" "}
            <button
              type="button"
              data-testid="token-issue"
              disabled={blocked}
              onClick={() => void act({ kind: "issue", days: Number(days) })}
            >
              Issue a read token
            </button>
          </p>
          <div data-testid="access-off">
            <h3>Turn private reads off</h3>
            <p>
              This makes the treasury public again and revokes every read token. Anyone can then
              read its payouts and books. It cannot be undone by a button: private reads would have
              to be turned on again and new tokens issued.
            </p>
            {target && (
              <p>
                <label>
                  <input
                    name="access-confirm-off"
                    type="checkbox"
                    checked={confirmedOff}
                    onChange={(e) => setConfirmedOff(e.target.checked)}
                  />{" "}
                  {accessOffLabel(target.treasury)}
                </label>
              </p>
            )}
            <p>
              <button
                type="button"
                data-testid="private-off"
                disabled={blockedOff}
                onClick={() => void act({ kind: "off" })}
              >
                Turn private reads off
              </button>
            </p>
          </div>
          {waiting && (
            <div>
              <p>{accessSentence(waiting.request, waiting.treasury)}</p>
              <PasteArea
                exportLabel="Sign this message (SEP-53) exactly as it is"
                exportText={waiting.request.message}
                signedLabel="The signature (128 hexadecimal characters, or base64)"
                signed={signature}
                setSigned={setSignature}
                submitLabel="Check and send"
                disabled={busy}
                onSubmit={() => target && void complete(target, waiting.request)}
              />
            </div>
          )}
          <h3>Tokens of this treasury</h3>
          {target?.tokensNote && <p>{target.tokensNote}</p>}
          <ul data-testid="issued">
            {target?.tokens?.map((t) => (
              <li key={t.id}>
                {t.id}, {t.kind}, issued by {t.issuer}, {t.status}{" "}
                <button
                  type="button"
                  data-testid="token-revoke"
                  disabled={blocked}
                  onClick={() => void act({ kind: "revoke", tokenId: t.id })}
                >
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {phase === "working" && (
        <Notice
          tone="info"
          busy
          title={proof === "passkey" ? "Waiting for your passkey..." : "Sending to the pool..."}
        />
      )}
      <div data-testid="access-result" role={phase === "error" ? "alert" : "status"}>
        {result !== "" && (
          <Notice
            tone={phase === "error" ? "error" : phase === "done" ? "success" : "info"}
            title={phase === "error" ? "That did not go through" : "Done"}
          >
            {result}
          </Notice>
        )}
      </div>
      {issued && (
        <Notice tone="warning" title="Copy the token now: it is shown only once">
          <code data-testid="issued-token">{issued}</code>
        </Notice>
      )}
    </section>
  );
}
