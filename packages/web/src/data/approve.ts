import {
  type ApprovalData,
  type ApprovalSession,
  approvalFromAssertion,
  approvedText,
  type ConfirmationPlan,
  type ConfirmScreen,
  checkTypedId,
  checkTypedTail,
  classicSigningText,
  confirmScreenFrom,
  type DecodedLine,
  delegatedPreimages,
  delegateIsSigner,
  IntakeRefused,
  type IntakeResult,
  intakeDelegatedSignatures,
  intakeSignedXdrs,
  loadClassicAccount,
  messageSignerLabelChecked,
  nextChunkStanding,
  type PasskeySigner,
  type PoolProposal,
  type Proposal,
  type ProposalPayeeCheck,
  passkeyCredentialsOf,
  passkeysToApprove,
  passkeysToAsk,
  plain,
  policiesInstalledBy,
  type RevalidationState,
  readTreasuryState,
  type SmartProposal,
  sessionOf,
  standingLine,
  statusWords,
  storedSignerLabel,
  whyText,
  withStoredCheck,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import type { IndependentResult } from "./independent.js";
import { type SharedRead, sharedOf } from "./proposal.js";
import type { PasskeyKit, WalletKit } from "./signers.js";
import {
  assertStillOpen,
  linesOf,
  passkeyHostSentence,
  passphraseLine,
  signingRefusal,
} from "./signing.js";
import { plainBlock } from "./text.js";

/** What the approve section needs to show before anything is signed, and to sign. */
export interface ApproveView {
  readonly proposal: Proposal;
  /** The facts a signer confirms on, one line each: payees in full with amounts, fingerprints, warnings, what was not checked. */
  readonly facts: readonly string[];
  /** What must be typed before the approve buttons work, and why. */
  readonly plan: ConfirmationPlan;
  /** The passkeys of the rules this proposal uses that have not approved yet; empty for a classic treasury. */
  readonly passkeys: readonly PasskeySigner[];
  /** What the page says about the passkeys: who can still approve, or that none can; empty when no passkey is a signer. */
  readonly passkeyNote: string;
  readonly state: RevalidationState | undefined;
  /** What the independent check found, run in this browser before anything is signed. */
  readonly independent: IndependentResult;
  /** When this browser registered more than one of the passkeys that can still approve: each one by its key and name, so the person says which to ask for. Empty otherwise. */
  readonly choices: readonly PasskeyChoice[];
}

/** One passkey this browser holds that can still approve: its identity (the whole key data) and how the page names it. */
export interface PasskeyChoice {
  readonly key: string;
  readonly label: string;
  /** This browser registered it. When no choice is held, the browser knows none of them and can be left to look. */
  readonly held: boolean;
}

/**
 * The passkeys to choose between. The browser is asked for one passkey at a time: a list of
 * several makes it probe the device first, so each probe is one more prompt for the same approval.
 * Two or more held here are offered by name; when none is held here, every one that can still
 * approve is offered, and leaving the choice alone lets the browser look for the right one.
 */
export function passkeyChoices(app: AppEnv, left: readonly PasskeySigner[]): PasskeyChoice[] {
  const names = app.signerNames();
  const held = new Set(names.byKeyData?.keys() ?? []);
  const mine = left.filter((k) => held.has(k.keyDataHex));
  const offered = mine.length >= 2 ? mine : mine.length === 0 && left.length >= 2 ? left : [];
  return offered.map((k) => ({
    key: k.keyDataHex,
    label: messageSignerLabelChecked({ kind: "passkey", passkey: k }, names),
    held: held.has(k.keyDataHex),
  }));
}

export type ApproveLoad =
  | { readonly kind: "unavailable"; readonly why: string }
  | { readonly kind: "ready"; readonly view: ApproveView };

/** Proposals that still take approvals: a payout executed, expired or invalidated does not. */
const OPEN = new Set(["draft", "collecting", "ready", "partially-executed"]);

/** The warning codes that point at a line of kind `other`: the line they name is read, not skipped. */
const POINTED_AT = new Set(["unknown-token-transfer", "unrecognized-call"]);

/**
 * The decode lines a signer confirms on: every payment line (a payee and an amount are never
 * dropped, whatever the token), every line that changes the treasury, and every other line a
 * warning of the same decode refers to. Only a bare line of kind `other` that nothing refers to is
 * left to the full decode above the buttons.
 */
export function confirmLines(decode: {
  readonly lines: readonly DecodedLine[];
  readonly warnings: readonly { readonly code: string }[];
}): readonly DecodedLine[] {
  const pointed = decode.warnings.some((w) => POINTED_AT.has(w.code));
  return decode.lines.filter(
    (l) =>
      l.kind !== "other" ||
      l.pays !== undefined ||
      l.change !== undefined ||
      l.orders !== undefined ||
      pointed,
  );
}

/**
 * A warning as one line: the severity word, then the message. A message that already begins with a
 * severity word (the linter's own sentences do) keeps that one, so the word is said once.
 */
export function severityLine(critical: boolean, message: string): string {
  const bare = message.replace(/^\s*(CRITICAL|Warning)\s*:\s*/i, "");
  return `${critical ? "CRITICAL" : "Warning"}: ${bare}`;
}

/**
 * The lines a signer confirms on, in the words of the command line's screen: every payee address in
 * full with its amount, the warnings, the fingerprint to compare on another device, what could not
 * be read, and what the independent check found, with what it does and does not guard against.
 */
export function confirmFacts(screen: ConfirmScreen, independent: IndependentResult): string[] {
  const facts: string[] = [];
  const many = screen.view.chunks.length > 1;
  for (const c of screen.view.chunks) {
    if (c.state === "executed") continue;
    const at = many ? `Chunk ${c.index + 1}: ` : "";
    for (const l of confirmLines(c.decode)) facts.push(`${at}${l.text}`);
    if ("actAlone" in c.decode && c.decode.actAlone !== undefined) {
      facts.push(`${at}${c.decode.actAlone}`);
    }
    for (const w of c.decode.warnings) {
      facts.push(`${at}${severityLine(w.severity === "critical", w.message)}`);
    }
    facts.push(
      `Fingerprint to compare on another device: ${c.decode.fingerprint}${many ? ` (chunk ${c.index + 1})` : ""}`,
    );
  }
  for (const f of screen.payeeCheck?.findings ?? []) {
    facts.push(severityLine(f.critical, f.message));
  }
  for (const u of screen.payeeCheck?.unavailable ?? []) facts.push(`Not checked: ${u}`);
  for (const n of [...(screen.payeeCheck?.notes ?? []), ...screen.notes]) facts.push(`Note: ${n}`);
  facts.push(independent.text, ...independent.coverage, independent.scope);
  return facts.map((f) => plainBlock(f));
}

/** What a person typed into the confirmation fields. */
export interface Typed {
  readonly id: string;
  /** The last characters typed for each first-time payee, in the plan's order. */
  readonly tails: readonly string[];
  readonly yes: boolean;
}

/**
 * What is still missing before a signing or posting button works, as one sentence beside the
 * disabled button, or undefined when nothing is missing: the typed id or the box, the end of each
 * first-time payee's address, and the second check (or the box that goes on without it).
 */
export function stillNeeded(
  plan: ConfirmationPlan,
  typed: Typed,
  independentBlocked?: string,
  /** What the code in the box is called where it is shown: "short id" on a proposal, "change id" on a change being drafted. */
  codeName = "short id",
): string | undefined {
  const parts: string[] = [];
  if (plan.kind === "type-id") {
    if (!checkTypedId(plan, typed.id)) parts.push(`the ${codeName} ${plan.token} typed in the box`);
  } else if (!typed.yes) {
    parts.push("the confirmation box ticked");
  }
  plan.firstPayees.forEach((a, i) => {
    if (!checkTypedTail(a, typed.tails[i] ?? "")) {
      parts.push(
        `the last ${plan.typedTail} characters of ${a.slice(0, 6)}...${a.slice(-6)} typed`,
      );
    }
  });
  if (independentBlocked !== undefined) {
    parts.push('the second check, or "Approve without the second check" ticked');
  }
  return neededLine(parts);
}

/** The one line that says what is missing before a button works, or undefined when nothing is. */
export function neededLine(parts: readonly string[]): string | undefined {
  return parts.length === 0 ? undefined : `Still needed: ${parts.join("; ")}.`;
}

/**
 * What the Cancel and Withdraw buttons of a proposal wait for: a signer chosen to act as, the id typed
 * or the box ticked, and the read of what this treasury has paid before when the id may have to be
 * typed. The sentence is the same one the Approve button gives.
 */
export function lifecycleStillNeeded(input: {
  readonly actorChosen: boolean;
  readonly plan: ConfirmationPlan;
  readonly typed: Typed;
  readonly checking: boolean;
}): string | undefined {
  const parts: string[] = [];
  if (input.checking)
    parts.push("the read of what this treasury has paid before, to finish (see above)");
  if (!input.actorChosen) parts.push('a signer chosen under "Act as"');
  if (input.plan.kind === "type-id") {
    if (!checkTypedId(input.plan, input.typed.id)) {
      parts.push(`the proposal's short id ${input.plan.token} typed in the box`);
    }
  } else if (!input.typed.yes) {
    parts.push("the confirmation box ticked");
  }
  return neededLine(parts);
}

/**
 * Whether the Approve section goes back to waiting for a signer: an approval was posted and the
 * proposal has been read again since (its revision is another one), so the signers that have not yet
 * approved can approve in turn on this device without a reload.
 */
export const approveRearms = (
  phase: string,
  postedAt: string | undefined,
  revision: string,
): boolean => phase === "done" && postedAt !== undefined && revision !== postedAt;

/** Whether the typed text satisfies the plan: the id (or a yes), and the end of every first-time payee's address. */
export function confirmed(plan: ConfirmationPlan, typed: Typed): boolean {
  const first = plan.kind === "type-id" ? checkTypedId(plan, typed.id) : typed.yes;
  return first && plan.firstPayees.every((a, i) => checkTypedTail(a, typed.tails[i] ?? ""));
}

const unavailable = (why: string): ApproveLoad => ({ kind: "unavailable", why: plain(why) });

/**
 * Why a proposal cannot be approved here, from what the page already holds (no read): the app
 * cannot sign, the proposal is of another network, or it takes no more approvals. Undefined when
 * it can be approved.
 */
export function approveVerdict(app: AppEnv, p: Proposal): string | undefined {
  const refusal = signingRefusal(app);
  if (refusal) return plain(refusal);
  if (p.network !== app.network.name) {
    return plain(
      `This app is built for the ${app.network.name} and the proposal is for the ${p.network}, so it is not signed here.`,
    );
  }
  if (!OPEN.has(p.status)) {
    return plain(`This proposal is ${statusWords(p)}; it takes no more approvals.`);
  }
  return undefined;
}

/**
 * The approve section from what the page has read: no read of its own. The payee guard is the one
 * thing it needs that the page does not hold; without its answer the plan is the one before it
 * (`payeeCheck` undefined) and the caller keeps the buttons off until it is given.
 */
export function approveFrom(
  app: AppEnv,
  shared: SharedRead,
  payeeCheck?: ProposalPayeeCheck,
): ApproveLoad {
  const p = shared.proposal;
  const why = approveVerdict(app, p);
  if (why !== undefined) return { kind: "unavailable", why };
  const state = shared.screen.state;
  const screen = confirmScreenFrom(shared.screen, {}, payeeCheck);
  const passkeys = passkeysToApprove(state, p);
  return {
    kind: "ready",
    view: {
      proposal: p,
      facts: confirmFacts(screen, shared.independent),
      plan: screen.plan,
      passkeys,
      passkeyNote: passkeyNoteOf(app, passkeyCredentialsOf(state, p).length, passkeys),
      state,
      independent: shared.independent,
      choices: passkeyChoices(app, passkeys),
    },
  };
}

/** The proposal, its confirm screen and its passkeys, or the sentence that says why it cannot be approved here. */
export async function loadApprove(app: AppEnv, id: string): Promise<ApproveLoad> {
  const refusal = signingRefusal(app);
  if (refusal) return unavailable(refusal);
  const verified = await app.client().fetch(id);
  const why = approveVerdict(app, verified.proposal);
  if (why !== undefined) return { kind: "unavailable", why };
  const shared = await sharedOf(app, verified.proposal);
  return approveFrom(app, shared, await shared.payees());
}

/** What the page says about the passkeys of a proposal's rules: who can still approve and whether this browser holds any of them. */
export function passkeyNoteOf(app: AppEnv, all: number, left: readonly PasskeySigner[]): string {
  if (all === 0) return "";
  if (left.length === 0) {
    return "Every passkey signer of the rules this proposal uses has already approved it, so there is no passkey left to ask. A wallet or a pasted signature can still approve for a delegated signer.";
  }
  const names = app.signerNames();
  const held = passkeysToAsk(left, new Set(names.byKeyData?.keys() ?? []));
  const here = held.length < left.length || ((names.byKeyData?.size ?? 0) > 0 && held.length > 0);
  const labels = left.map((k) => messageSignerLabelChecked({ kind: "passkey", passkey: k }, names));
  return plain(
    `Passkeys that can still approve: ${labels.join("; ")}.${
      here
        ? ""
        : " None of them was registered in this browser, so the browser will ask the device for any of them (a phone or a security key will do)."
    }`,
  );
}

/** A check that ran and disagreed stops every way of signing, whatever page asked: the same sentence the command line gives. */
function assertIndependent(view: ApproveView): void {
  if (view.independent.blocked !== undefined) throw new Error(view.independent.blocked);
}

// ---------------------------------------------------------------- passkey

/** One approval of every chunk by a passkey: one browser prompt per chunk, each answer checked here before anything is posted. */
export async function approveWithPasskey(
  app: AppEnv,
  view: ApproveView,
  kit: PasskeyKit,
  /** The key data of the held passkey to ask for, when this browser holds several that can approve; the first when none is named. */
  chosen?: string,
): Promise<ApprovalSession> {
  assertIndependent(view);
  const p = view.proposal;
  await assertStillOpen(app, p.id, (q) => approveVerdict(app, q));
  const first = view.passkeys[0];
  if (p.kind !== "smart" || !first) {
    throw new Error(
      view.passkeyNote !== ""
        ? view.passkeyNote
        : "No passkey is a signer of the rules this proposal uses, as the treasury has them now, so there is nothing to ask the browser for.",
    );
  }
  const held = new Set(app.signerNames().byKeyData?.keys() ?? []);
  const approvals: ApprovalData[] = [];
  let answered: Uint8Array | undefined;
  for (const c of p.chunks) {
    const chunk = c.signable as SmartProposal;
    // Only a signer of this chunk's rules who has not approved it is offered, and of those the ones
    // this browser registered when it holds any: nothing else could answer, and a longer list makes
    // the browser probe the device before the real prompt.
    const signers =
      c.state === "executed" ? view.passkeys : passkeysToApprove(view.state, p, c.index);
    let only: readonly PasskeySigner[] = passkeysToAsk(signers, held);
    // One passkey is asked for when the person named it, and when this browser registered several
    // of them, the first: a list of several makes the browser probe the device, a second prompt.
    // Left unnamed on a browser that registered none, the whole list goes and the browser looks.
    if (only.length > 1) {
      const named = chosen === undefined ? undefined : only.find((k) => k.keyDataHex === chosen);
      if (named) only = [named];
      else if (only.every((k) => held.has(k.keyDataHex))) only = [only[0] as PasskeySigner];
    }
    // The passkey that answered signs the other chunks too: the same person is not asked to pick again.
    if (answered) {
      const id = answered;
      only = signers.filter(
        (k) => k.credentialId.length === id.length && k.credentialId.every((b, i) => b === id[i]),
      );
    }
    if (only.length === 0) {
      throw new Error(
        "No passkey is left that can approve this chunk, so nothing was asked of the browser.",
      );
    }
    let response: Awaited<ReturnType<PasskeyKit["forProposal"]>>;
    try {
      response = await kit.forProposal(chunk, only);
    } catch (e) {
      throw new Error(passkeyHostSentence(app, kit.rpId, whyText(e), only));
    }
    answered = response.credentialId;
    approvals.push({
      scheme: "smart",
      approval: await approvalFromAssertion(chunk, signers, first.verifier, response, {
        rpId: kit.rpId,
        origin: kit.origin,
      }),
    });
  }
  return sessionOf(approvals);
}

// ---------------------------------------------------------------- a wallet, or text signed anywhere

/** What a signer outside the page is asked to sign, as the lines the paste area shows. */
export function signingExport(app: AppEnv, view: ApproveView, address?: string): string[] {
  const p = view.proposal;
  const lines = [passphraseLine(app.network.passphrase)];
  if (p.kind === "classic") {
    return [...lines, ...classicSigningText(p).map((t) => t.txXdr)];
  }
  if (address === undefined) {
    throw new Error(
      "Give the G address of the delegated signer that will sign: its signature depends on the address.",
    );
  }
  return [...lines, ...delegatedPreimages(p, address).map((x) => x.preimageXdr)];
}

/** The approvals taken in from a signer, ready to post, and what was set aside on the way. */
export interface Taken {
  readonly sessions: readonly ApprovalSession[];
  readonly notes: readonly string[];
}

/** Signed transactions of a classic treasury (from a wallet or pasted), taken in by the one intake the command line uses. */
async function classicSessions(app: AppEnv, p: Proposal, texts: readonly string[]): Promise<Taken> {
  const horizon = app.readers.horizon;
  if (!horizon)
    throw new Error("No Horizon reader is configured, so the signatures cannot be checked.");
  let found: IntakeResult;
  try {
    found = intakeSignedXdrs(p, texts, await loadClassicAccount(horizon, p.treasury));
  } catch (e) {
    if (e instanceof IntakeRefused) throw new Error(e.message);
    throw e;
  }
  const partial = found.partial.map(
    (x) =>
      `${withStoredCheck(x.signer, storedSignerLabel(x.signer, app.signerNames()))} signed chunk${x.chunks.length === 1 ? "" : "s"} ${x.chunks.join(", ")} of ${x.of}: a signer's approval covers every chunk, so nothing was posted for this signer.`,
  );
  if (found.sessions.length === 0) {
    throw new Error(
      `No complete approval was found in what was given; nothing was posted. ${[...found.notes, ...partial].join(" ")}`.trim(),
    );
  }
  return { sessions: found.sessions, notes: [...found.notes, ...partial] };
}

/** Whether a delegated G address is a signer of the rules, said in words before anything is signed. */
function assertDelegate(view: ApproveView, address: string): void {
  if (!delegateIsSigner(view.proposal, view.state, address)) {
    throw new Error(
      `${address} is not a delegated signer of the rules this proposal uses, as the treasury has them now. Nothing was signed.`,
    );
  }
}

/** The signatures a connected wallet makes for `address`, for every chunk, as sessions ready to post. */
export async function approveWithWallet(
  app: AppEnv,
  view: ApproveView,
  wallet: WalletKit,
  address: string,
): Promise<Taken> {
  const refusal = signingRefusal(app);
  if (refusal) throw new Error(refusal);
  assertIndependent(view);
  const p = view.proposal;
  await assertStillOpen(app, p.id, (q) => approveVerdict(app, q));
  if (p.kind === "classic") {
    const signed: string[] = [];
    for (const t of classicSigningText(p)) {
      signed.push(await wallet.signTransaction(t.txXdr, address));
    }
    return classicSessions(app, p, signed);
  }
  assertDelegate(view, address);
  const signatures: string[] = [];
  for (const x of delegatedPreimages(p, address)) {
    signatures.push(await wallet.signAuthEntry(x.preimageXdr, address));
  }
  return { sessions: [await intakeDelegatedSignatures(p, address, signatures)], notes: [] };
}

/** The result pasted back from any wallet or tool, verified here before it is accepted. */
export async function approveWithPaste(
  app: AppEnv,
  view: ApproveView,
  pasted: string,
  address?: string,
): Promise<Taken> {
  assertIndependent(view);
  const p = view.proposal;
  const lines = linesOf(pasted);
  if (lines.length === 0) throw new Error("Paste the signed result first: one line per chunk.");
  if (p.kind === "classic") return classicSessions(app, p, lines);
  if (address === undefined)
    throw new Error("Give the G address of the delegated signer that signed.");
  assertDelegate(view, address);
  return { sessions: [await intakeDelegatedSignatures(p, address, lines)], notes: [] };
}

// ---------------------------------------------------------------- posting

/** What the page says after approvals were posted, with the sentence about the next chunk kept apart so it can be replaced once it is no longer true. */
export interface PostedApprovals {
  readonly text: string;
  /** The sentence inside `text` that says whether the next chunk can run. */
  readonly standing: string;
  /** The proposal's status as the pool answered the post, in the words the proposal page's status line uses. */
  readonly status: string;
}

/** The result as it reads now: once every chunk has run, "Chunk 1 can run now" is replaced by what is true. */
export function approvalResultNow(posted: PostedApprovals, everyChunkRun: boolean): string {
  return everyChunkRun
    ? posted.text.replace(posted.standing, "Every chunk of this proposal has run.")
    : posted.text;
}

/** Post the approvals to the pool (which checks each again) and say what stands now, in the command line's words. */
export async function postApprovals(
  app: AppEnv,
  view: ApproveView,
  taken: Taken,
): Promise<PostedApprovals> {
  const client = app.client();
  let after: PoolProposal | undefined;
  for (const session of taken.sessions)
    after = await client.postApprovals(view.proposal.id, session);
  if (!after) throw new Error("There was nothing to post.");
  const q = after.proposal;
  const standing = nextChunkStanding(
    q,
    (await readTreasuryState(app.readers, app.network, q, policiesInstalledBy(q))).state,
    "the Execute section below",
  );
  const took =
    view.proposal.kind === "classic"
      ? [
          `Took in ${taken.sessions.length} approval${taken.sessions.length === 1 ? "" : "s"} from signed transactions.`,
        ]
      : [];
  return {
    text: plain(
      [approvedText(q, standing, "the Execute section below"), ...took, ...taken.notes].join(" "),
    ),
    standing: plain(standingLine(standing, "the Execute section below")),
    status: plain(statusWords(q)),
  };
}
