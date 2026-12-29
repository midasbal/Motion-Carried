import {
  blockedSentence,
  type ConfirmationPlan,
  type ConfirmScreen,
  checkProposerProof,
  checkProposerProofAny,
  confirmationPlan,
  decodesOf,
  draftOf,
  MAX_LIST_BYTES,
  type MessageSigner,
  messageSignersOf,
  NATIVE,
  type PayeeAsset,
  type PayeeLine,
  type PayoutEnv,
  type PoolProposal,
  type Proposal,
  type ProposerProof,
  parseAsset,
  parsePayeeCsv,
  passkeyProofId,
  payeeListProblemsText,
  plain,
  postedSummary,
  preparePayout,
  proofSigner,
  proposerMessage,
  proposerProofFromAssertion,
  recognise,
  screenOfProposal,
  TESTNET_CONTRACTS,
  type TreasuryState,
  toHex,
  tokenContractOf,
  whyText,
} from "@motion-carried/core";
import { parseSignature, readTreasury } from "./access.js";
import { confirmFacts } from "./approve.js";
import { type AppEnv, forOneDraft } from "./env.js";
import { type IndependentResult, withCoverage } from "./independent.js";
import type { PasskeyKit, WalletKit } from "./signers.js";
import { passkeyHostSentence, signingRefusal } from "./signing.js";
import { plainBlock } from "./text.js";

/** The treasury a proposer is for: who can sign a message for it, and the rules a payout can be approved under. */
export interface ProposeTarget {
  readonly treasury: string;
  readonly classic: boolean;
  /** The network's passphrase: it turns CODE:ISSUER into the contract of that asset. */
  readonly passphrase: string;
  readonly state: TreasuryState;
  readonly signers: readonly MessageSigner[];
  /** Smart: the rules of the treasury, to choose the one that approves payouts. Empty for classic. */
  readonly rules: readonly { readonly id: number; readonly name: string }[];
  /** Smart: the tokens the treasury has a payout rule for, each with the rule that approves its payouts. Empty for classic. */
  readonly tokens: readonly PayoutToken[];
}

/** A token a smart treasury has a payout rule for. */
export interface PayoutToken {
  readonly contract: string;
  /** The label in the rule's name ("XLM" for payout XLM). */
  readonly label: string;
  readonly rule: number;
}

/** The tokens of the payout rules a treasury holds: a rule named "payout LABEL" and scoped on one contract. */
export function payoutTokensOf(
  rules: readonly {
    readonly id: number;
    readonly name: string;
    readonly scope: { readonly kind: string; readonly contract?: string };
  }[],
  treasury: string,
): PayoutToken[] {
  const out: PayoutToken[] = [];
  for (const r of rules) {
    if (r.scope.kind !== "call" || r.scope.contract === undefined) continue;
    if (r.scope.contract === treasury || !r.name.startsWith("payout ")) continue;
    if (out.some((t) => t.contract === r.scope.contract)) continue;
    out.push({
      contract: r.scope.contract,
      label: plain(r.name.slice("payout ".length)),
      rule: r.id,
    });
  }
  return out;
}

/**
 * The rule that approves a payout of what was typed in "asset": the payout rule of that token
 * (nothing typed or XLM is the network's own asset; CODE:ISSUER is read as the create page reads
 * it). Empty when a smart treasury has no payout rule for it: no other rule is offered in its
 * place, because the Default rule or another token's rule would not approve this payout, and a
 * proposal built under it would only fail when someone signed. A classic treasury has no rules: "0".
 */
export function ruleForAsset(
  target: Pick<ProposeTarget, "classic" | "tokens" | "passphrase">,
  asset: string,
): string {
  if (target.classic) return "0";
  // The asset is read as the list is: XLM, a token contract, or CODE:ISSUER, which is the contract of
  // that issued asset. Text that is none of these has no rule of its own.
  let contract: string | undefined;
  try {
    contract = tokenContractOf(parseAsset(asset), target.passphrase);
  } catch {
    contract = undefined;
  }
  const token =
    contract === undefined ? undefined : target.tokens.find((t) => t.contract === contract);
  return token ? String(token.rule) : "";
}

/**
 * What to tell a proposer who typed an asset the treasury has no payout rule for: that there is
 * none, which tokens it can pay, and how a treasury gets one. Undefined when there is a rule.
 */
export function noRuleSentence(
  target: Pick<ProposeTarget, "classic" | "tokens" | "passphrase">,
  asset: string,
): string | undefined {
  if (ruleForAsset(target, asset) !== "") return undefined;
  const typed = asset.trim() === "" ? "XLM" : asset.trim();
  const can =
    target.tokens.length === 0
      ? "This treasury has no payout rule for any token."
      : `It can pay ${target.tokens.map((t) => t.label).join(", ")}.`;
  return `This treasury has no payout rule for ${typed}, so a payout of it cannot be approved. ${can} A payout rule is made for each token when a treasury is created and cannot be added to an existing treasury from here, so paying ${typed} takes a treasury created with it (the Create page asks for the tokens), or one of the tokens above.`;
}

export type ProposeLoad =
  | { readonly kind: "unavailable"; readonly why: string }
  | { readonly kind: "ready"; readonly target: ProposeTarget };

/** The treasury's signers and rules, or the sentence that says why nothing can be proposed here. */
export async function loadPropose(app: AppEnv, address: string): Promise<ProposeLoad> {
  const refusal = signingRefusal(app);
  if (refusal) return { kind: "unavailable", why: refusal };
  if (app.poolUrl === undefined) {
    return {
      kind: "unavailable",
      why: `This app has no pool configured for the ${app.network.name}, so a payout cannot be posted from here.`,
    };
  }
  const named = recognise(address);
  if (named.kind !== "treasury") {
    return { kind: "unavailable", why: "Give the treasury address (a G or a C address)." };
  }
  const state = await readTreasury(app, named.address, named.classic);
  return {
    kind: "ready",
    target: {
      treasury: named.address,
      classic: named.classic,
      passphrase: app.network.passphrase,
      state,
      signers: messageSignersOf(state),
      rules: "rules" in state ? state.rules.map((r) => ({ id: r.id, name: plain(r.name) })) : [],
      tokens: "rules" in state ? payoutTokensOf(state.rules, named.address) : [],
    },
  };
}

// ---------------------------------------------------------------- the list

/** The asset of lines that name none: XLM, a CODE:ISSUER, or a token contract. */
export function defaultAssetOf(text: string): PayeeAsset {
  const t = text.trim();
  if (t === "") return NATIVE;
  try {
    return parseAsset(t);
  } catch (e) {
    throw new Error(whyText(e));
  }
}

/** The list a person pasted or loaded, read by core's reader. Every problem is reported at once, each with its line. */
export function readList(
  text: string,
  kind: "classic" | "smart",
  assetText: string,
): { readonly lines: readonly PayeeLine[]; readonly warnings: readonly string[] } {
  if (text.trim() === "") {
    throw new Error(
      "Give the payees: one per line, as address,amount[,asset[,memo]], or load a CSV file.",
    );
  }
  if (text.length > MAX_LIST_BYTES) {
    throw new Error(
      `The list is larger than ${MAX_LIST_BYTES} characters. Split the payout into several lists.`,
    );
  }
  const parsed = parsePayeeCsv(text, { kind, defaultAsset: defaultAssetOf(assetText) });
  if (parsed.errors.length > 0) {
    throw new Error(payeeListProblemsText(parsed.errors.map((e) => e.message)));
  }
  return { lines: parsed.lines, warnings: parsed.warnings.map((w) => w.message) };
}

/** One plain example line of the payee list: the all-zero key, a made-up amount and the asset (a memo is only for a classic treasury). It reads as a line; it pays nobody real. */
export const PAYEE_EXAMPLE_LINE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF,12.5,XLM";

/** What core's payout functions need from this page: the chain readers, the pool, the clock. A browser keeps no payee book. */
export function payoutEnvOf(app: AppEnv, progress?: () => void): PayoutEnv {
  return {
    network: app.network,
    readers: app.readers,
    client: () => app.client(false),
    now: app.now,
    surface: "web",
    ...(progress ? { progress } : {}),
  };
}

// ---------------------------------------------------------------- the draft

export interface DraftInput {
  /** The payee list as text (a pasted list, or a loaded file's text). */
  readonly list: string;
  readonly asset: string;
  readonly label: string;
  /** Smart: the rule that approves payouts. */
  readonly rule: number;
  readonly signer: MessageSigner;
}

/** What a proposer proves and posts, whatever the proposal is: a payout or a governance change. */
export interface Proposable {
  readonly proposal: Proposal;
  readonly signer: MessageSigner;
  /** The text a proposer signs, for the paste path. */
  readonly message: string;
  readonly independent: IndependentResult;
  readonly plan: ConfirmationPlan;
  /** The proposal's own short id, when the plan's token is something else (a governance change types its change id). */
  readonly shortId?: string;
}

export interface ReadyDraft extends Proposable {
  readonly creator: string;
  /** The preflight report, with the notes that came before it. */
  readonly preflight: string;
  readonly notes: readonly string[];
  readonly balanceLines: readonly string[];
  readonly totals: string;
  /** The first and the last payee, in full, with their amounts. */
  readonly ends: readonly string[];
  /** The decode and the checks, one line each, as a signer confirms on them. */
  readonly facts: readonly string[];
}

export type Drafted =
  | { readonly kind: "blocked"; readonly preflight: string; readonly why: string }
  | { readonly kind: "ready"; readonly draft: ReadyDraft };

/** The id a proposal records for this signer: a G address, or a passkey's signer id. */
export const creatorOf = (s: MessageSigner): string =>
  s.kind === "g-key"
    ? s.address
    : passkeyProofId({ verifier: s.passkey.verifier, keyData: s.passkey.keyDataHex });

export const placeholderProof = (s: MessageSigner): ProposerProof =>
  s.kind === "g-key"
    ? { kind: "ed25519", publicKey: s.address, signature: "" }
    : {
        kind: "webauthn",
        verifier: s.passkey.verifier,
        keyData: s.passkey.keyDataHex,
        signature: "",
      };

/**
 * Check the payout against the chain and draft it, by the same core function the command line uses,
 * and say what a signer confirms on. A blocked list comes back as its report; nothing is signed here.
 */
export async function draftPayout(
  page: AppEnv,
  target: ProposeTarget,
  input: DraftInput,
  /** Called as the reads go on, so a long list is not cut off by the page's time limit while it is moving. */
  progress?: () => void,
): Promise<Drafted> {
  const app = forOneDraft(page);
  const kind = target.classic ? "classic" : "smart";
  const { lines, warnings } = readList(input.list, kind, input.asset);
  const label = input.label.trim();
  const prepared = await preparePayout(payoutEnvOf(app, progress), {
    kind,
    treasury: target.treasury,
    lines,
    creator: creatorOf(input.signer),
    ...(kind === "smart" ? { rule: input.rule } : {}),
    ...(label === "" ? {} : { label }),
  });
  const preflight = [
    ...(prepared.feeNote ? [`NOTE  ${prepared.feeNote}`] : []),
    ...warnings.map((w) => `NOTE  ${w}`),
    prepared.run.text,
  ].join("\n");
  const proposal = prepared.proposal;
  if (!proposal) {
    return { kind: "blocked", preflight, why: blockedSentence(prepared.run) };
  }
  // A proposer who is not a signer of the rules this payout uses is refused here, before a prompt.
  const chunks = proposal.chunks.map((c) => c.signable);
  const allowed = proofSigner(
    target.state,
    chunks,
    placeholderProof(input.signer),
    [TESTNET_CONTRACTS.ed25519Verifier],
    [TESTNET_CONTRACTS.webauthnVerifier],
  );
  if (allowed === undefined) {
    throw new Error(
      `${creatorOf(input.signer)} is not a current signer of ${kind === "smart" ? `rule ${input.rule}, the rule this payout is approved under` : "this treasury"}, so it cannot propose this payout. Nothing was signed.`,
    );
  }
  // The screen of the drafted proposal and the browser's independent check need only the proposal: they go at once.
  const [screen, independent] = await Promise.all([
    screenOfProposal(app.readers, app.network, proposal, {}),
    app.independent(proposal).then((found) => withCoverage(found, proposal)),
  ]);
  const plan = confirmationPlan({
    token: screen.view.shortId,
    decodes: decodesOf(screen.view),
    stateFailed: screen.stateFailed,
    reasons: prepared.reasons,
    alwaysTyped: false,
    firstPayees: prepared.firstPayees,
  });
  const confirm: ConfirmScreen = {
    view: screen.view,
    stateFailed: screen.stateFailed,
    notes: screen.notes,
    plan,
  };
  const first = lines[0];
  const last = lines[lines.length - 1];
  const show = (l: PayeeLine): string => `${l.to}  ${l.amount}`;
  return {
    kind: "ready",
    draft: {
      proposal,
      creator: creatorOf(input.signer),
      signer: input.signer,
      preflight,
      notes: prepared.notes.map((n) => plainBlock(n)),
      balanceLines: prepared.balanceLines.map((l) => plain(l)),
      totals: prepared.totals,
      ends: first && last ? [`First payee: ${show(first)}`, `Last payee: ${show(last)}`] : [],
      facts: confirmFacts(confirm, independent),
      plan,
      independent,
      message: proposerMessage(proposal),
    },
  };
}

// ---------------------------------------------------------------- the proof

export type Proving =
  | { readonly kind: "passkey"; readonly kit: PasskeyKit }
  | { readonly kind: "wallet"; readonly kit: WalletKit }
  | { readonly kind: "paste"; readonly signature: string };

/** The proposer proof for the draft, made by the chosen signer and checked here before anything is posted. */
export async function proveProposer(
  app: AppEnv,
  draft: Proposable,
  how: Proving,
): Promise<ProposerProof> {
  if (draft.independent.blocked !== undefined) throw new Error(draft.independent.blocked);
  const p = draft.proposal;
  const signer = draft.signer;
  let proof: ProposerProof;
  if (how.kind === "passkey") {
    if (signer.kind !== "passkey") {
      throw new Error(
        "The proposer chosen is a G key, not a passkey. Choose a wallet or a pasted signature, or choose a passkey as the proposer.",
      );
    }
    let response: Awaited<ReturnType<PasskeyKit["forMessage"]>>;
    try {
      response = await how.kit.forMessage(draft.message, [signer.passkey]);
    } catch (e) {
      throw new Error(passkeyHostSentence(app, how.kit.rpId, whyText(e), [signer.passkey]));
    }
    const same =
      signer.passkey.credentialId.length === response.credentialId.length &&
      signer.passkey.credentialId.every((b, i) => b === response.credentialId[i]);
    if (!same) {
      throw new Error("The passkey that answered is not the proposer chosen. Nothing was posted.");
    }
    proof = await proposerProofFromAssertion(p, signer.passkey, signer.passkey.verifier, response, {
      rpId: how.kit.rpId,
      origin: how.kit.origin,
    });
  } else {
    if (signer.kind !== "g-key") {
      throw new Error(
        "The proposer chosen is a passkey. Sign with that passkey, or choose a G key as the proposer.",
      );
    }
    let signature: Uint8Array;
    if (how.kind === "wallet") {
      const address = await how.kit.connect();
      if (address !== signer.address) {
        throw new Error(
          `The wallet is connected to ${address}, but the proposer chosen is ${signer.address}. Nothing was signed.`,
        );
      }
      signature = await how.kit.signMessage(draft.message, address);
    } else {
      signature = parseSignature(how.signature);
    }
    proof = { kind: "ed25519", publicKey: signer.address, signature: toHex(signature) };
    const check = checkProposerProof(p, proof);
    if (!check.ok) throw new Error(`That signature is not the proposer's: ${check.reason}.`);
  }
  const check = await checkProposerProofAny(p, proof, app.passkey);
  if (!check.ok) throw new Error(`The proof does not hold: ${check.reason}.`);
  return proof;
}

// ---------------------------------------------------------------- the pool

export interface Posted {
  readonly id: string;
  readonly text: string;
}

/** Post the draft with its proof. The pool checks both again, and so does the client on the way back. */
export async function postProposal(
  app: AppEnv,
  draft: Proposable,
  proof: ProposerProof,
): Promise<Posted> {
  const posted: PoolProposal = await app.client().create(draftOf(draft.proposal), proof);
  return {
    id: posted.proposal.id,
    text: plain(
      `${postedSummary(posted, draft.proposal.chunks.length)} Short id ${draft.shortId ?? draft.plan.token}. Signers approve it on its page.`,
    ),
  };
}
