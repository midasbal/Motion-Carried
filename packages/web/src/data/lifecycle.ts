import {
  type ActingSigner,
  type ActionProof,
  actionProofFromAssertion,
  type ConfirmationPlan,
  cancelMessage,
  checkActionProof,
  confirmScreenFrom,
  type MessageSigner,
  messageSignerLabel,
  messageSignersOf,
  OPEN_STATUSES,
  ownApprovalOf,
  type Proposal,
  type ProposalPayeeCheck,
  plain,
  recognise,
  statusWords,
  type TreasuryState,
  toHex,
  whyText,
  withdrawMessage,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { parseSignature, readTreasury } from "./access.js";
import type { AppEnv } from "./env.js";
import { type SharedRead, sharedOf } from "./proposal.js";
import type { PasskeyKit, WalletKit } from "./signers.js";
import { assertStillOpen, passkeyHostSentence, signingRefusal } from "./signing.js";

export type LifecycleKind = "cancel" | "withdraw";

/** A signer who can act on this proposal, as the page lists them. */
export interface Actor {
  readonly signer: MessageSigner;
  /** The one label of the signer, with the name this browser holds for it. */
  readonly label: string;
  /** The approval this signer gave the proposal as the pool stores it; absent when they gave none. */
  readonly approval?: string;
  /** Why this signer is offered: a current signer of the treasury, or the proposal's creator. */
  readonly why: "signer" | "creator";
  /**
   * This browser holds the signer: a passkey it registered. A page never holds a key, so a G key is
   * never held here; it can only sign through a wallet or elsewhere.
   */
  readonly heldHere: boolean;
}

/** The signer the section starts on: the first one this browser holds, and none when it holds none. */
export const defaultActor = (actors: readonly Actor[]): number =>
  actors.findIndex((a) => a.heldHere);

/** What this browser can do for a signer, and when it cannot, why in one sentence. */
export function offersFor(actor: Actor): {
  readonly passkey: boolean;
  readonly elsewhere: boolean;
  readonly why: string;
} {
  if (actor.signer.kind === "passkey") {
    return actor.heldHere
      ? { passkey: true, elsewhere: false, why: "" }
      : {
          passkey: false,
          elsewhere: false,
          why: `This browser does not hold ${actor.label}, so it cannot sign for it. Open this page on the device that registered that passkey.`,
        };
  }
  return {
    passkey: false,
    elsewhere: true,
    why: "This is a key held outside this page: it signs with a wallet, or elsewhere with the signature pasted back.",
  };
}

/** Said when the browser holds no signer of the treasury at all. */
export const NO_SIGNER_HERE =
  "This browser holds no signer of this treasury: none of the passkeys registered here is one of its signers. Cancelling or withdrawing is done from a browser that holds one, or by a signer's key held outside this page.";

/** What the cancel and withdraw section shows before anything is signed. */
export interface LifecycleView {
  readonly proposal: Proposal;
  readonly actors: readonly Actor[];
  /** What must be typed to cancel: the proposal's short id when the decode carries a warning or the change is governance. */
  readonly plan: ConfirmationPlan;
  /** The facts the confirmation names, one line each. */
  readonly facts: readonly string[];
}

export type LifecycleLoad =
  | { readonly kind: "unavailable"; readonly why: string }
  | { readonly kind: "ready"; readonly view: LifecycleView };

const unavailable = (why: string): LifecycleLoad => ({ kind: "unavailable", why: plain(why) });

/** A passkey this browser registered, by its fingerprint. */
function heldHere(
  signer: Extract<MessageSigner, { kind: "passkey" }>,
  names: ReturnType<AppEnv["signerNames"]>,
): boolean {
  return names.byKeyData?.has(signer.passkey.keyDataHex) ?? false;
}

const actingOf = (s: MessageSigner): ActingSigner =>
  s.kind === "g-key"
    ? { kind: "g-key", address: s.address }
    : {
        kind: "passkey",
        passkey: { verifier: s.passkey.verifier, keyDataHex: s.passkey.keyDataHex },
      };

/**
 * The proposal and who can cancel or withdraw on it: the current signers of the treasury that can
 * sign a message for the pool, and the creator when the creator is a G key that is no longer one.
 * The pool decides in the end; this only offers the signers it would accept.
 */
export async function loadLifecycle(app: AppEnv, id: string): Promise<LifecycleLoad> {
  const refusal = signingRefusal(app);
  if (refusal) return unavailable(refusal);
  const { proposal: p } = await app.client().fetch(id);
  const why = lifecycleVerdict(app, p);
  if (why !== undefined) return unavailable(why);
  const shared = await sharedOf(app, p);
  return lifecycleFrom(app, shared, await readSignersState(app, p), await shared.payees());
}

/**
 * Why a proposal can be neither cancelled nor withdrawn from, from what the page already holds
 * (no read): the app cannot sign, it is of another network, or it is no longer open. Undefined when it is open.
 */
export function lifecycleVerdict(app: AppEnv, p: Proposal): string | undefined {
  const refusal = signingRefusal(app);
  if (refusal) return plain(refusal);
  if (p.network !== app.network.name) {
    return plain(
      `This app is built for the ${app.network.name} and the proposal is for the ${p.network}, so it is not changed here.`,
    );
  }
  if (!OPEN_STATUSES.includes(p.status)) {
    return plain(
      `This proposal is ${statusWords(p)}: there is nothing left to cancel or withdraw.`,
    );
  }
  return undefined;
}

/** The treasury's state as the signers are read from it: read from the chain, for a page that does not hold it. */
export function readSignersState(app: AppEnv, p: Proposal): Promise<TreasuryState> {
  const named = recognise(p.treasury);
  return readTreasury(app, p.treasury, named.kind === "treasury" && named.classic);
}

/**
 * The lifecycle section from what the page has read and the treasury's state (the page's own, or
 * one read for it when the page's read failed). The payee guard's answer, when not yet given, leaves
 * the plan as it was before it: the caller keeps the buttons off until it is.
 */
export function lifecycleFrom(
  app: AppEnv,
  shared: SharedRead,
  state: TreasuryState,
  payeeCheck?: ProposalPayeeCheck,
): LifecycleLoad {
  const p = shared.proposal;
  const why = lifecycleVerdict(app, p);
  if (why !== undefined) return unavailable(why);
  const names = app.signerNames();
  const signers = messageSignersOf(state);
  const actors: Actor[] = signers.map((signer) => {
    const approval = ownApprovalOf(p, actingOf(signer));
    return {
      heldHere: signer.kind === "passkey" && heldHere(signer, names),
      signer,
      label: plain(messageSignerLabel(signer, names)),
      ...(approval === undefined ? {} : { approval }),
      why: "signer" as const,
    };
  });
  if (
    StrKey.isValidEd25519PublicKey(p.creator) &&
    !signers.some((s) => s.kind === "g-key" && s.address === p.creator)
  ) {
    const signer: MessageSigner = { kind: "g-key", address: p.creator };
    actors.push({
      signer,
      label: plain(`${messageSignerLabel(signer, names)} (the creator)`),
      ...(ownApprovalOf(p, actingOf(signer)) === undefined
        ? {}
        : { approval: ownApprovalOf(p, actingOf(signer)) as string }),
      why: "creator",
      heldHere: false,
    });
  }
  const screen = confirmScreenFrom(shared.screen, {}, payeeCheck);
  return {
    kind: "ready",
    view: {
      proposal: p,
      actors,
      plan: screen.plan,
      facts: [
        `Proposal ${screen.view.shortId}${p.label ? `: ${plain(p.label)}` : ""} on ${p.treasury}, ${statusWords(p)}, ${p.approvals.length} approval${p.approvals.length === 1 ? "" : "s"} in the pool.`,
      ],
    },
  };
}

export const CANCEL_SENTENCE =
  "Cancelling marks the proposal cancelled in the pool: nobody can approve or run it through the pool again. It does not unsign anything: approvals already shared stay valid until the proposal expires, and a classic treasury's sequence number is only freed by revoking (carried revoke).";

export const WITHDRAW_SENTENCE =
  "Withdrawing removes this signer's approval from the pool's record. A copy someone already took can still be used until the proposal expires: this is housekeeping, not revocation.";

/** The action as it will be signed: the message carries the proposal, the network, the treasury and the time. */
export interface PreparedAction {
  readonly kind: LifecycleKind;
  readonly proposal: Proposal;
  readonly actor: Actor;
  readonly at: number;
  readonly message: string;
  readonly reason?: string;
}

/** Fix the time and the message the signer will sign. A withdrawal needs an approval of this signer on the proposal. */
export function prepareAction(
  app: AppEnv,
  view: LifecycleView,
  kind: LifecycleKind,
  actor: Actor,
  reason?: string,
): PreparedAction {
  if (kind === "withdraw" && actor.approval === undefined) {
    throw new Error(
      `${actor.label} has no approval on this proposal, so there is nothing to withdraw.`,
    );
  }
  const p = view.proposal;
  const target = { id: p.id, network: p.network, treasury: p.treasury, at: app.now() };
  const trimmed = reason?.trim();
  return {
    kind,
    proposal: p,
    actor,
    at: target.at,
    message: kind === "cancel" ? cancelMessage(target) : withdrawMessage(target),
    ...(trimmed ? { reason: trimmed } : {}),
  };
}

export type Proving =
  | { readonly kind: "passkey"; readonly kit: PasskeyKit }
  | { readonly kind: "wallet"; readonly kit: WalletKit }
  | { readonly kind: "paste"; readonly signature: string };

/** The signer's proof of the action, checked here before the pool is asked. */
export async function proveAction(
  app: AppEnv,
  action: PreparedAction,
  how: Proving,
): Promise<ActionProof> {
  const p = action.proposal;
  const target = { id: p.id, network: p.network, treasury: p.treasury, at: action.at };
  const who = action.actor.signer;
  let proof: ActionProof;
  if (how.kind === "passkey") {
    if (who.kind !== "passkey") {
      throw new Error(
        "The signer chosen is a G key, not a passkey. Choose a wallet or a pasted signature, or choose a passkey.",
      );
    }
    // A passkey is not asked about a proposal that was cancelled, run or expired since the page was read.
    await assertStillOpen(app, p.id, (q) => lifecycleVerdict(app, q));
    let response: Awaited<ReturnType<PasskeyKit["forMessage"]>>;
    try {
      response = await how.kit.forMessage(action.message, [who.passkey]);
    } catch (e) {
      throw new Error(passkeyHostSentence(app, how.kit.rpId, whyText(e), [who.passkey]));
    }
    const same =
      who.passkey.credentialId.length === response.credentialId.length &&
      who.passkey.credentialId.every((b, i) => b === response.credentialId[i]);
    if (!same) {
      throw new Error("The passkey that answered is not the signer chosen. Nothing was sent.");
    }
    proof = await actionProofFromAssertion(
      action.kind,
      target,
      who.passkey,
      who.passkey.verifier,
      response,
      { rpId: how.kit.rpId, origin: how.kit.origin },
    );
  } else {
    if (who.kind !== "g-key") {
      throw new Error("The signer chosen is a passkey. Sign with that passkey, or choose a G key.");
    }
    let signature: Uint8Array;
    if (how.kind === "wallet") {
      await assertStillOpen(app, p.id, (q) => lifecycleVerdict(app, q));
      const address = await how.kit.connect();
      if (address !== who.address) {
        throw new Error(
          `The wallet is connected to ${address}, but the signer chosen is ${who.address}. Nothing was signed.`,
        );
      }
      signature = await how.kit.signMessage(action.message, address);
    } else {
      signature = parseSignature(how.signature);
    }
    proof = { publicKey: who.address, signature: toHex(signature) };
  }
  const check = await checkActionProof(action.kind, target, proof, app.passkey);
  if (!check.ok) throw new Error(`The proof does not hold: ${check.reason}.`);
  return proof;
}

/** What the pool says after the action: the proposal's state in the pool, said in words. */
export interface Acted {
  readonly text: string;
  readonly status: string;
  readonly approvals: number;
}

/** Send the proof to the pool, as the command line does, and say what the pool holds afterwards. */
export async function sendAction(
  app: AppEnv,
  action: PreparedAction,
  proof: ActionProof,
): Promise<Acted> {
  const client = app.client();
  const p = action.proposal;
  const after =
    action.kind === "cancel"
      ? await client.cancel(p.id, proof, action.at, action.reason)
      : await client.withdraw(p.id, action.actor.approval as string, proof, action.at);
  const now = after.proposal;
  return {
    status: now.status,
    approvals: now.approvals.length,
    text: plain(
      action.kind === "cancel"
        ? `The proposal is ${statusWords(now)}. Approvals already shared stay valid until they expire.`
        : `The approval of ${action.actor.label} is withdrawn. The proposal is ${statusWords(now)} with ${now.approvals.length} approval${now.approvals.length === 1 ? "" : "s"} in the pool.`,
    ),
  };
}
