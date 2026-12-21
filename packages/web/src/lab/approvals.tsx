import {
  type Approval,
  approvalFromAssertion,
  type PasskeyCredential,
  plain,
  type SmartProposal,
  toHex,
} from "@motion-carried/core";
import { useCallback, useRef, useState } from "react";
import { network } from "../lib/network.js";
import { askPasskey, relyingPartyId } from "../signers/passkeys.js";
import { Decode } from "./shared.js";

/** DEVELOPER LAB: collects passkey approvals one browser prompt at a time. */

interface Pending {
  readonly proposal: SmartProposal;
  readonly purpose: string;
  readonly needed: number;
  readonly approvals: readonly Approval[];
  readonly error: string;
  readonly resolve: (a: Approval[]) => void;
  readonly reject: (e: Error) => void;
}

/**
 * Passkey prompts need a click each (browsers require a user gesture), so a flow that
 * needs several approvals asks through this host: it shows what is being approved and
 * one button per approval, and resolves when enough different passkeys have answered.
 */
export function useApprovalHost(
  signers: readonly (PasskeyCredential & { readonly name?: string })[],
  verifier: string,
) {
  const [pending, setPending] = useState<Pending | null>(null);
  const signersRef = useRef(signers);
  signersRef.current = signers;
  const pendingRef = useRef<Pending | null>(null);
  pendingRef.current = pending;

  const request = useCallback(
    (proposal: SmartProposal, purpose: string, needed: number): Promise<Approval[]> =>
      new Promise((resolve, reject) => {
        setPending({ proposal, purpose, needed, approvals: [], error: "", resolve, reject });
      }),
    [],
  );

  /** `index` picks one registered passkey; without it the browser shows its own picker. */
  const approve = useCallback(
    async (index?: number) => {
      const p = pendingRef.current;
      if (!p) return;
      try {
        const only =
          index === undefined ? undefined : [signersRef.current[index] as PasskeyCredential];
        const response = await askPasskey(network, p.proposal, only);
        const approval = await approvalFromAssertion(
          p.proposal,
          signersRef.current,
          verifier,
          response,
          { rpId: relyingPartyId(), origin: window.location.origin },
        );
        if (p.approvals.some((a) => a.kind === "webauthn" && a.keyData === approval.keyData)) {
          setPending({
            ...p,
            error:
              "That passkey already approved this. Pick a different one in the browser's list.",
          });
          return;
        }
        const approvals = [...p.approvals, approval];
        if (approvals.length >= p.needed) {
          setPending(null);
          p.resolve(approvals);
        } else {
          setPending({ ...p, approvals, error: "" });
        }
      } catch (e) {
        setPending({ ...p, error: e instanceof Error ? e.message : String(e) });
      }
    },
    [verifier],
  );

  const cancel = useCallback(() => {
    const p = pendingRef.current;
    if (!p) return;
    setPending(null);
    p.reject(new Error("The approval was cancelled"));
  }, []);

  const ui = pending ? (
    <div className="prompt" id="prompt">
      <strong>{pending.purpose}</strong>
      <Decode proposal={pending.proposal} />
      <div>
        Approvals: <span id="approval-count">{pending.approvals.length}</span> of {pending.needed}
      </div>
      {pending.error && <div className="warn">{plain(pending.error)}</div>}
      <button type="button" id="btn-approve" onClick={() => approve()}>
        Approve with a passkey (pick from the browser's list)
      </button>
      <div className="note">Or approve with a specific passkey:</div>
      {signers.map((s, i) => (
        <button
          type="button"
          key={toHex(s.credentialId)}
          id={`btn-approve-${i}`}
          onClick={() => approve(i)}
        >
          {s.name ?? `passkey ${i + 1}`}
        </button>
      ))}
      <button type="button" onClick={cancel}>
        Cancel
      </button>
    </div>
  ) : null;

  return { request, ui };
}
