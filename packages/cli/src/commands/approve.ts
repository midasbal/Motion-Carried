import { readFileSync } from "node:fs";
import {
  type ApprovalData,
  type ApprovalSession,
  approvalSignerId,
  assertSigningAllowed,
  TESTNET_CONTRACTS as C,
  type ClassicProposal,
  delegatedSigner,
  ed25519Signer,
  exportSignatureFile,
  IntakeRefused,
  type IntakeResult,
  intakeSignedXdrs,
  isSmartChunk,
  loadClassicAccount,
  memberKeysToSign,
  memberWeight,
  nextChunk,
  PROPOSAL_ID_PATTERN,
  type Proposal,
  parseSignatureFile,
  planClassicMember,
  type RevalidationState,
  revalidateProposal,
  type SmartProposal,
  signClassic,
  signDelegated,
  signDelegatedAsClassic,
  signEd25519,
  signerId,
} from "@motion-carried/core";
import { type Keypair, StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import type { Ctx } from "../context.js";
import { assertFree, writeOutput } from "../files.js";
import { digestBinaryPath, independentCheck, refuseOnIndependent } from "../independent.js";
import { describeKey, keysDirectory, openKey, validName } from "../keystore.js";
import { checkProposalPayees } from "../payout.js";
import { fetchProposal } from "../private-hint.js";
import { renderIndependent } from "../render.js";
import { askPassphrase, KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { loadProposal } from "./load.js";
import { emit, showAndConfirm, stateOf } from "./shared.js";

type Scheme = "ed25519" | "delegated";

const INDEPENDENT_OPTIONS = {
  "digest-bin": {
    type: "string",
    value: "PATH",
    help: "the independent digest checker, if built (default contracts/target/release/digest-check)",
  },
  "require-independent": {
    type: "boolean",
    help: "refuse to sign when the independent check could not run (a check that ran and disagreed always refuses)",
  },
} as const;

const MEMBER_OPTIONS = {
  "as-member": {
    type: "string",
    value: "G...",
    help: "smart treasuries: approve as this classic multisig account, a Delegated signer of the rules; its own keys (--member-key) sign together",
  },
  "member-key": {
    type: "list",
    value: "NAME",
    help: "with --as-member: a keystore key that is a signer of that classic account, repeatable; together they must reach the account's medium threshold",
  },
  "same-passphrase": {
    type: "boolean",
    help: "with --as-member: read or ask the passphrase once and use it for every member key (otherwise each key asks, or with --passphrase-stdin takes the next line)",
  },
} as const;

const SCHEME_OPTION = {
  scheme: {
    type: "string",
    value: "ed25519|delegated",
    help: "smart treasuries: how this key is a signer (default: found from the treasury's rules, else ed25519)",
  },
} as const;

/** Which way a key is a signer of the rules a smart proposal uses. Undefined when it is neither. */
function detectScheme(
  p: Proposal,
  kp: Keypair,
  state: RevalidationState | undefined,
): Scheme | undefined {
  if (!state || !("rules" in state)) return "ed25519";
  const ed = signerId(ed25519Signer(C.ed25519Verifier, kp.rawPublicKey()));
  const del = signerId(delegatedSigner(kp.publicKey()));
  const used = new Set(
    p.chunks.flatMap((c) => (isSmartChunk(c.signable) ? c.signable.ruleIds : [])),
  );
  const rules = state.rules.filter((r) => used.has(r.id));
  const has = (id: string): boolean => rules.some((r) => r.signers.some((s) => signerId(s) === id));
  if (has(ed)) return "ed25519";
  if (has(del)) return "delegated";
  return undefined;
}

/** One signer's approval of every chunk. Signing recomputes each digest first; none is taken from outside. */
async function signSession(
  p: Proposal,
  kp: Keypair,
  scheme: Scheme | undefined,
): Promise<ApprovalSession> {
  const approvals: ApprovalData[] = [];
  for (const c of p.chunks) {
    if (p.kind === "classic") {
      approvals.push({
        scheme: "classic",
        signature: signClassic(c.signable as ClassicProposal, kp),
      });
    } else if (scheme === "delegated") {
      approvals.push({
        scheme: "smart",
        approval: await signDelegated(c.signable as SmartProposal, kp),
      });
    } else {
      approvals.push({
        scheme: "smart",
        approval: signEd25519(c.signable as SmartProposal, kp, C.ed25519Verifier),
      });
    }
  }
  const first = approvals[0];
  if (!first) throw new Error("The proposal has no chunks");
  return { signer: approvalSignerId(first), approvals };
}

/**
 * The independent Rust check, run before any signature: its report is shown, a check that ran
 * and disagreed stops the command, and with --require-independent so does a check that could not
 * run (no binary, or one built from other source than this repository has).
 */
async function checkIndependent(
  ctx: Ctx,
  p: Proposal,
  options: Record<string, string | number | boolean | string[] | undefined>,
): Promise<void> {
  const report = await independentCheck(
    p,
    digestBinaryPath(options["digest-bin"] as string | undefined),
  );
  ctx.io.err(`${renderIndependent(report).join("\n")}\n`);
  refuseOnIndependent(report, options["require-independent"] === true);
}

/**
 * What the creator's payee guard would have said, asked again by the one who signs: a payee this
 * treasury has never paid must have its last 8 characters typed, and a look-alike of one it has
 * paid, or an address that only ever sent it dust, needs the proposal's id typed and refuses
 * --yes. Every signer runs this; the creator's screen is not the only one.
 */
async function payeeGate(
  ctx: Ctx,
  p: Proposal,
): Promise<{ firstPayees?: readonly string[]; reasons?: string[]; alwaysGovernance?: boolean }> {
  if (p.kind === "smart") {
    ctx.io.err(
      "NOTE  Balance check: not run at approval (the simulation needs every approval). It runs when the payout is executed, and for a token that is not a Stellar Asset Contract it checks the transfer events only.\n",
    );
  }
  const check = await checkProposalPayees(ctx, p);
  for (const f of check.critical) ctx.io.err(`CRITICAL: ${f.message}\n`);
  for (const u of check.unavailable) ctx.io.err(`NOTE: ${u}\n`);
  return {
    ...(check.firstPayees.length > 0 ? { firstPayees: check.firstPayees } : {}),
    ...(check.critical.length > 0
      ? {
          alwaysGovernance: true,
          reasons: check.critical.map((f) => `critical payee finding: ${f.code}`),
        }
      : {}),
  };
}

function schemeOption(value: unknown): Scheme | undefined {
  if (value === undefined) return undefined;
  if (value === "ed25519" || value === "delegated") return value;
  throw new UsageError('--scheme is "ed25519" or "delegated".');
}

export const approve: Command = {
  name: "approve",
  summary: "Approve a proposal: verify it, show it, confirm, sign every chunk, post the signatures",
  usage:
    "carried approve <proposal-id> --key NAME   |   carried approve <proposal-id> --signature-file FILE",
  description:
    "Fetches the proposal from the pool and verifies it locally, reads the treasury's rules from the chain, shows the full decode (every address whole) and runs the independent digest check when it is built, refusing to sign if it disagrees (and, with --require-independent, if it could not run); a payee the treasury never paid needs its last 8 characters typed. Then it signs every chunk with your key and posts them as one approval. With --signature-file it posts signatures made earlier offline (carried sign) after checking them against the proposal. A classic multisig account that is a Delegated signer of the treasury approves with --as-member G... and --member-key NAME for each of its keys: before anything is signed, the account's signers and its medium threshold are read from the chain and the keys must reach it, else nothing is signed (this is not available offline in carried sign, which cannot read the chain).",
  positionals: [{ name: "proposal", help: "proposal id" }],
  options: {
    "signature-file": {
      type: "string",
      value: "FILE",
      help: "post signatures made offline with carried sign, instead of signing now",
    },
    "signed-xdr": {
      type: "list",
      value: "FILE",
      help: "classic: post the signatures found in transactions signed in a wallet or Lab, one file per chunk",
    },
    ...SCHEME_OPTION,
    ...MEMBER_OPTIONS,
    ...INDEPENDENT_OPTIONS,
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried approve 3f9a...e1c0 --signed-xdr signed.xdr",
    "carried approve 3f9a...e1c0 --key alice",
    "carried approve 3f9a...e1c0 --as-member GCLASSIC... --member-key ops1 --member-key ops2   # a classic account that is a member signer",
    "carried approve 3f9a...e1c0 --signature-file alice.sig.json",
  ],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id))
      throw new UsageError("Give the proposal id (64 hex characters).");
    const client = ctx.client(true);
    const view = await fetchProposal(ctx, client, id);
    const p = view.proposal;
    const file = args.options["signature-file"] as string | undefined;
    const signedXdr = args.options["signed-xdr"] as string[] | undefined;
    if (signedXdr && signedXdr.length > 0) {
      if (file) throw new UsageError("Give --signed-xdr or --signature-file, not both.");
      return postSignedXdrs(ctx, view, signedXdr);
    }
    const asMember = args.options["as-member"] as string | undefined;
    const memberKeys = (args.options["member-key"] as string[] | undefined) ?? [];
    if (asMember === undefined && memberKeys.length > 0)
      throw new UsageError(
        "--member-key names keys of a classic member account: give --as-member G... too.",
      );
    if (asMember !== undefined && (file || args.options.key || args.options["key-stdin"]))
      throw new UsageError(
        "--as-member signs with the member keys given by --member-key; do not combine it with --key, --key-stdin or --signature-file.",
      );
    const session = file
      ? await readSignatureFile(ctx, p, file)
      : asMember !== undefined
        ? await signAsMember(ctx, p, asMember, memberKeys, args.options)
        : await signWithKey(ctx, p, args.options);
    const after = await client.postApprovals(p.id, session);
    const q = after.proposal;
    const approvers = new Set(q.approvals.map((a) => a.signer)).size;
    const standing = await standingAfter(ctx, q);
    emit(
      ctx,
      `Approved. The proposal is ${q.status}; ${approvers} signer${approvers === 1 ? " has" : "s have"} approved. ${standingLine(standing)}`,
      {
        id: q.id,
        signer: session.signer,
        status: q.status,
        approvers,
        ...standing,
      },
    );
    return 0;
  },
};

/** Whether the next chunk to run can run now, from the same revalidation `carried inspect` shows. */
export interface NextChunkStanding {
  readonly nextChunkReady: boolean;
  /** 1-based number of the next chunk to run, or null when every chunk has run. */
  readonly next: number | null;
  /** Why not, in a sentence; absent when it can run. */
  readonly why?: string;
}

export function nextChunkStanding(
  p: Proposal,
  state: RevalidationState | undefined,
): NextChunkStanding {
  const open = p.chunks.find((c) => c.state !== "executed");
  if (!open) return { nextChunkReady: false, next: null, why: "every chunk has already run" };
  const next = open.index + 1;
  if (!nextChunk(p)) {
    return {
      nextChunkReady: false,
      next,
      why: `chunk ${next} was sent and is not settled yet: carried execute settles it from the chain`,
    };
  }
  if (!state) {
    return {
      nextChunkReady: false,
      next,
      why: "the treasury could not be read from the chain, so this is not known",
    };
  }
  const rv = revalidateProposal(p, state);
  const c = rv.chunks[open.index];
  const blocks = [...(c?.findings ?? []), ...rv.findings].filter((f) => f.severity === "block");
  if (blocks.length > 0) {
    return {
      nextChunkReady: false,
      next,
      why: [...new Set(blocks.map((f) => f.message))].join(" "),
    };
  }
  const unmet = (c?.rules ?? []).filter((r) => !r.met);
  if (unmet.length > 0) {
    return {
      nextChunkReady: false,
      next,
      why: unmet
        .map((r) => `${r.label} has ${r.counted} of ${r.required ?? "?"} approvals that count`)
        .join("; "),
    };
  }
  if (!c || c.waitingForEarlier) {
    return { nextChunkReady: false, next, why: "an earlier chunk has to run first" };
  }
  return { nextChunkReady: true, next };
}

/** The standing after an approval, read from the chain now; a failed read is a "not known", never an error. */
async function standingAfter(ctx: Ctx, q: Proposal): Promise<NextChunkStanding> {
  return nextChunkStanding(q, await stateOf(ctx, q));
}

const standingLine = (n: NextChunkStanding): string =>
  n.next === null
    ? "Every chunk has run."
    : n.nextChunkReady
      ? `Chunk ${n.next} can run now: carried execute runs it.`
      : `Chunk ${n.next} cannot run yet: ${n.why}.`;

/** Signatures made in a wallet or Lab on the proposal's classic transactions, taken in and posted. */
async function postSignedXdrs(
  ctx: Ctx,
  view: Awaited<ReturnType<ReturnType<Ctx["client"]>["fetch"]>>,
  signedXdr: readonly string[],
): Promise<number> {
  const p = view.proposal;
  if (p.kind !== "classic")
    throw new UsageError(
      "--signed-xdr reads signatures from classic transactions. A smart treasury's approvals are made with a key (carried approve --key) or in the web app.",
    );
  const texts = signedXdr.map((f) => {
    try {
      return readFileSync(f, "utf8");
    } catch {
      return f; // the XDR itself, pasted as an argument
    }
  });
  let found: IntakeResult;
  try {
    found = intakeSignedXdrs(p, texts, await loadClassicAccount(ctx.horizon(), p.treasury));
  } catch (e) {
    if (e instanceof IntakeRefused) throw new UsageError(e.message);
    throw e;
  }
  for (const n of found.notes) ctx.io.err(`${n}\n`);
  for (const x of found.partial) {
    ctx.io.err(
      `${x.signer} signed chunk${x.chunks.length === 1 ? "" : "s"} ${x.chunks.join(", ")} of ${x.of}: a signer's approval covers every chunk, so nothing was posted for this signer. Give the signed transaction for each chunk.\n`,
    );
  }
  if (found.sessions.length === 0)
    throw new UsageError("No complete approval was found in what was given; nothing was posted.");
  const client = ctx.client(true);
  let after = view;
  for (const s of found.sessions) after = await client.postApprovals(p.id, s);
  const q = after.proposal;
  const approvers = new Set(q.approvals.map((a) => a.signer)).size;
  const standing = await standingAfter(ctx, q);
  emit(
    ctx,
    `Took in ${found.sessions.length} approval${found.sessions.length === 1 ? "" : "s"} from signed transactions. The proposal is ${q.status}; ${approvers} signer${approvers === 1 ? " has" : "s have"} approved. ${standingLine(standing)}`,
    {
      id: q.id,
      signers: found.sessions.map((x) => x.signer),
      partial: found.partial,
      status: q.status,
      approvers,
      ...standing,
    },
  );
  return 0;
}

/** Signatures made earlier offline, checked against this proposal before anything is posted. */
async function readSignatureFile(ctx: Ctx, p: Proposal, file: string): Promise<ApprovalSession> {
  const session = await parseSignatureFile(readFileSync(file, "utf8"), p);
  ctx.io.err(`Signatures from ${session.signer} check out against this proposal.\n`);
  return session;
}

/** Everything that stands between a key and a signature, in order: the key, the checks, the person. */
async function signWithKey(
  ctx: Ctx,
  p: Proposal,
  options: Record<string, string | number | boolean | string[] | undefined>,
): Promise<ApprovalSession> {
  const signer = await loadSigner(options, ctx.network, ctx.io);
  const state = await stateOf(ctx, p);
  const scheme =
    p.kind === "smart"
      ? (schemeOption(options.scheme) ?? detectScheme(p, signer.keypair, state))
      : undefined;
  if (p.kind === "smart" && scheme === undefined) {
    throw new UsageError(
      `${signer.keypair.publicKey()} is not a signer of the rules this proposal uses, as the treasury has them now. Nothing was signed.`,
    );
  }
  await checkIndependent(ctx, p, options);
  await showAndConfirm(
    ctx,
    p,
    {
      verb: "approve",
      question: `Sign every chunk of this proposal as ${signer.keypair.publicKey()}?`,
      ...(await payeeGate(ctx, p)),
    },
    options,
  );
  return signSession(p, signer.keypair, scheme);
}

/** Whether the classic account is a Delegated signer of a rule the proposal uses, as the treasury has the rules now. */
function memberIsSigner(p: Proposal, state: RevalidationState | undefined, g: string): boolean {
  if (!state || !("rules" in state)) return true; // not readable here: the pool and the chain check it
  const del = signerId(delegatedSigner(g));
  const used = new Set(
    p.chunks.flatMap((c) => (isSmartChunk(c.signable) ? c.signable.ruleIds : [])),
  );
  return state.rules
    .filter((r) => used.has(r.id))
    .some((r) => r.signers.some((s) => signerId(s) === del));
}

/**
 * Approve as a classic multisig account that is a Delegated signer. The account is read from the
 * chain first: its keys and the medium threshold the host applies. Keys that cannot reach it are
 * refused before any passphrase is asked or anything is signed.
 */
async function signAsMember(
  ctx: Ctx,
  p: Proposal,
  member: string,
  names: readonly string[],
  options: Record<string, string | number | boolean | string[] | undefined>,
): Promise<ApprovalSession> {
  assertSigningAllowed(ctx.network);
  if (p.kind !== "smart")
    throw new UsageError(
      "--as-member is for a smart treasury, where a classic account can be one Delegated signer. A classic treasury's signers approve with their own keys (--key).",
    );
  if (!StrKey.isValidEd25519PublicKey(member))
    throw new UsageError(`"${member}" is not a G address: --as-member takes the classic account.`);
  if (names.length === 0)
    throw new UsageError(
      `Name the keys of ${member} that sign, from your keystore: --member-key NAME for each (carried key list shows them).`,
    );
  const dir = keysDirectory(options["keys-dir"] as string | undefined);
  const keyed = [...new Set(names.map(validName))].map((name) => {
    try {
      return { name, address: describeKey(dir, name).publicKey };
    } catch {
      throw new UsageError(`There is no key named "${name}" in the keystore (--member-key).`);
    }
  });
  const state = await stateOf(ctx, p);
  if (!memberIsSigner(p, state, member)) {
    throw new UsageError(
      `${member} is not a Delegated signer of the rules this proposal uses, as the treasury has them now. Nothing was signed.`,
    );
  }
  let plan: Awaited<ReturnType<typeof planClassicMember>>;
  try {
    plan = await planClassicMember(ctx.horizon(), member);
  } catch (e) {
    throw new UsageError(
      `The classic account ${member} could not be read (${e instanceof Error ? e.message : String(e)}). Nothing was signed.`,
    );
  }
  const addresses = keyed.map((k) => k.address);
  const chosen = memberKeysToSign(plan, addresses);
  if (chosen.length === 0) {
    const notSigners = keyed.filter(
      (k) => !plan.signers.some((s) => s.key === k.address && s.weight > 0) && k.address !== member,
    );
    throw new UsageError(
      `The keys given carry a weight of ${memberWeight(plan, addresses)} on ${member}, below the medium threshold of ${plan.appliedThreshold} that the treasury needs from it (read from the chain now).${
        notSigners.length > 0
          ? ` Not signers of ${member}: ${notSigners.map((k) => k.name).join(", ")}.`
          : ""
      } Nothing was signed.`,
    );
  }
  const signing = keyed.filter((k) => chosen.includes(k.address));
  const keypairs: Keypair[] = [];
  let shared: string | undefined;
  for (const k of signing) {
    const passphrase =
      options["same-passphrase"] === true && shared !== undefined
        ? shared
        : await askPassphrase(options, ctx.io, `Passphrase for key "${k.name}": `);
    if (options["same-passphrase"] === true) shared = passphrase;
    keypairs.push(await openKey(dir, k.name, passphrase));
  }
  await checkIndependent(ctx, p, options);
  await showAndConfirm(
    ctx,
    p,
    {
      verb: "approve",
      question: `Sign every chunk of this proposal as the member ${member}, with ${signing.length} of its keys (${signing.map((k) => k.name).join(", ")})?`,
      ...(await payeeGate(ctx, p)),
    },
    options,
  );
  const approvals: ApprovalData[] = [];
  for (const c of p.chunks) {
    approvals.push({
      scheme: "smart",
      approval: await signDelegatedAsClassic(c.signable as SmartProposal, member, keypairs),
    });
  }
  const first = approvals[0];
  if (!first) throw new Error("The proposal has no chunks");
  return { signer: approvalSignerId(first), approvals };
}

/** The same flow with no network at all: a proposal file in, a signature file out. */
export const sign: Command = {
  name: "sign",
  summary: "Sign a proposal file offline: file in, signature file out, no network",
  usage: "carried sign <proposal-file> --key NAME --out FILE",
  description:
    "For a key that never touches a networked machine. Reads a proposal file (carried export), recomputes and verifies everything it holds, shows the decode, asks you to confirm, and, unless the independent digest check disagrees, writes a signature file that can be carried back on any medium and posted with carried approve --signature-file. This command opens no network connection: what depends on the live chain (the treasury's current rules, the spending headroom) is not shown, and it says so. On a smart treasury it signs as an ed25519 signer unless you pass --scheme delegated.",
  positionals: [{ name: "proposal-file", help: "a proposal file made with carried export" }],
  options: {
    out: { type: "string", value: "FILE", help: "where to write the signature file" },
    ...SCHEME_OPTION,
    ...INDEPENDENT_OPTIONS,
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: ["carried sign payout.json --key cold-1 --out payout.cold-1.sig.json"],
  async run(args, ctx0) {
    const never = (what: string) => (): never => {
      throw new Error(`carried sign opens no network connection (${what} was asked for).`);
    };
    const ctx: Ctx = {
      ...ctx0,
      offline: true,
      rpc: never("the chain"),
      horizon: never("the chain"),
      poolUrl: never("a pool"),
      client: never("a pool"),
    };
    const out = args.options.out as string | undefined;
    if (!out) throw new UsageError("--out FILE is required: where the signature file goes.");
    assertFree(out);
    const file = args.positionals[0];
    if (!file) throw new UsageError("Give a proposal file.");
    const { view } = await loadProposal(ctx, file);
    const p = view.proposal;
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    await checkIndependent(ctx, p, args.options);
    ctx.io.err(
      "Offline: the treasury's current rules and spending limits are not known here and are not shown. The pool and the chain check them when the signatures arrive. Every payee not in this machine's payee book counts as new.\n",
    );
    await showAndConfirm(
      ctx,
      p,
      {
        verb: "sign",
        question: `Sign every chunk of this proposal as ${signer.keypair.publicKey()}?`,
        ...(await payeeGate(ctx, p)),
      },
      args.options,
    );
    const session = await signSession(
      p,
      signer.keypair,
      p.kind === "smart" ? (schemeOption(args.options.scheme) ?? "ed25519") : undefined,
    );
    writeOutput(out, exportSignatureFile(p, session, ctx.now()));
    emit(
      ctx,
      `Wrote ${out}: ${p.chunks.length} signature${p.chunks.length === 1 ? "" : "s"} by ${session.signer} for proposal ${p.id.slice(0, 12)}. Post them with: carried approve ${p.id} --signature-file ${out}`,
      {
        id: p.id,
        signer: session.signer,
        out,
        chunks: p.chunks.length,
      },
    );
    return 0;
  },
};
