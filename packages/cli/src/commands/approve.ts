import { readFileSync, writeFileSync } from "node:fs";
import {
  type ApprovalData,
  type ApprovalSession,
  approvalSignerId,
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
  PROPOSAL_ID_PATTERN,
  type Proposal,
  parseSignatureFile,
  type RevalidationState,
  type SmartProposal,
  signAction,
  signClassic,
  signDelegated,
  signEd25519,
  signerId,
  toHex,
} from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import type { Ctx } from "../context.js";
import { digestBinaryPath, independentCheck } from "../independent.js";
import { renderIndependent } from "../render.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { loadProposal } from "./load.js";
import { emit, showAndConfirm, stateOf } from "./shared.js";

type Scheme = "ed25519" | "delegated";

const SCHEME_OPTION = {
  scheme: {
    type: "string",
    value: "ed25519|delegated",
    help: "smart treasuries: how this key is a signer (default: found from the treasury's rules, else ed25519)",
  },
} as const;

/** Which way a key is a signer of the rules a smart proposal uses. Undefined when it is neither. */
export function detectScheme(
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
export async function signSession(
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
    "Fetches the proposal from the pool and verifies it locally, reads the treasury's rules from the chain, shows the full decode and asks you to confirm, then signs every chunk with your key and posts them as one approval. With --signature-file it posts signatures made earlier offline (carried sign) after checking them against the proposal.",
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
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried approve 3f9a...e1c0 --signed-xdr signed.xdr",
    "carried approve 3f9a...e1c0 --key alice",
    "carried approve 3f9a...e1c0 --signature-file alice.sig.json",
  ],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id))
      throw new UsageError("Give the proposal id (64 hex characters).");
    const client = ctx.client(true);
    const view = await client.fetch(id);
    const p = view.proposal;
    let session: ApprovalSession;
    const file = args.options["signature-file"] as string | undefined;
    const signedXdr = args.options["signed-xdr"] as string[] | undefined;
    if (signedXdr && signedXdr.length > 0) {
      if (file) throw new UsageError("Give --signed-xdr or --signature-file, not both.");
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
        throw new UsageError(
          "No complete approval was found in what was given; nothing was posted.",
        );
      let after = view;
      for (const s of found.sessions) after = await client.postApprovals(p.id, s);
      const q = after.proposal;
      const approvers = new Set(q.approvals.map((a) => a.signer)).size;
      emit(
        ctx,
        `Took in ${found.sessions.length} approval${found.sessions.length === 1 ? "" : "s"} from signed transactions. The proposal is ${q.status}; ${approvers} signer${approvers === 1 ? " has" : "s have"} approved.`,
        {
          id: q.id,
          signers: found.sessions.map((x) => x.signer),
          partial: found.partial,
          status: q.status,
          approvers,
        },
      );
      return 0;
    }
    if (file) {
      session = await parseSignatureFile(readFileSync(file, "utf8"), p);
      ctx.io.err(`Signatures from ${session.signer} check out against this proposal.\n`);
    } else {
      const signer = await loadSigner(args.options, ctx.network, ctx.io);
      const state = await stateOf(ctx, p);
      const scheme =
        p.kind === "smart"
          ? (schemeOption(args.options.scheme) ?? detectScheme(p, signer.keypair, state))
          : undefined;
      if (p.kind === "smart" && scheme === undefined) {
        throw new UsageError(
          `${signer.keypair.publicKey()} is not a signer of the rules this proposal uses, as the treasury has them now. Nothing was signed.`,
        );
      }
      await showAndConfirm(
        ctx,
        p,
        {
          verb: "approve",
          question: `Sign every chunk of this proposal as ${signer.keypair.publicKey()}?`,
        },
        args.options,
      );
      session = await signSession(p, signer.keypair, scheme);
    }
    const after = await client.postApprovals(p.id, session);
    const q = after.proposal;
    const approvers = new Set(q.approvals.map((a) => a.signer)).size;
    emit(
      ctx,
      `Approved. The proposal is ${q.status}; ${approvers} signer${approvers === 1 ? " has" : "s have"} approved.`,
      {
        id: q.id,
        signer: session.signer,
        status: q.status,
        approvers,
      },
    );
    return 0;
  },
};

/** The same flow with no network at all: a proposal file in, a signature file out. */
export const sign: Command = {
  name: "sign",
  summary: "Sign a proposal file offline: file in, signature file out, no network",
  usage: "carried sign <proposal-file> --key NAME --out FILE",
  description:
    "For a key that never touches a networked machine. Reads a proposal file (carried export), recomputes and verifies everything it holds, shows the decode, asks you to confirm, and writes a signature file that can be carried back on any medium and posted with carried approve --signature-file. This command opens no network connection: what depends on the live chain (the treasury's current rules, the spending headroom) is not shown, and it says so. On a smart treasury it signs as an ed25519 signer unless you pass --scheme delegated.",
  positionals: [{ name: "proposal-file", help: "a proposal file made with carried export" }],
  options: {
    out: { type: "string", value: "FILE", help: "where to write the signature file" },
    ...SCHEME_OPTION,
    "digest-bin": {
      type: "string",
      value: "PATH",
      help: "the independent digest checker, if built",
    },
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
    const file = args.positionals[0];
    if (!file) throw new UsageError("Give a proposal file.");
    const { view } = await loadProposal(ctx, file);
    const p = view.proposal;
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    const independent = await independentCheck(
      p,
      digestBinaryPath(args.options["digest-bin"] as string | undefined),
    );
    ctx.io.err(`${renderIndependent(independent).join("\n")}\n`);
    ctx.io.err(
      "Offline: the treasury's current rules and spending limits are not known here and are not shown. The pool and the chain check them when the signatures arrive.\n",
    );
    await showAndConfirm(
      ctx,
      p,
      {
        verb: "sign",
        question: `Sign every chunk of this proposal as ${signer.keypair.publicKey()}?`,
      },
      args.options,
    );
    const session = await signSession(
      p,
      signer.keypair,
      p.kind === "smart" ? (schemeOption(args.options.scheme) ?? "ed25519") : undefined,
    );
    writeFileSync(out, exportSignatureFile(p, session, ctx.now()));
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

const withReason = {
  reason: { type: "string", value: "TEXT", help: "why, shown to the other signers" },
} as const;

export const cancel: Command = {
  name: "cancel",
  summary: "Cancel a proposal in the pool (its creator or a current signer)",
  usage: "carried cancel <proposal-id> --key NAME",
  description:
    "Marks the proposal cancelled in the pool. It does not unsign anything: an approval that was shared stays valid until its expiry, and on a classic treasury the real revocation is carried revoke.",
  positionals: [{ name: "proposal", help: "proposal id" }],
  options: { ...withReason, ...KEY_OPTIONS, ...CONFIRM_OPTIONS },
  examples: ["carried cancel 3f9a...e1c0 --key alice --reason 'wrong amount'"],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id)) throw new UsageError("Give the proposal id.");
    const client = ctx.client(true);
    const p = (await client.fetch(id)).proposal;
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    await showAndConfirm(
      ctx,
      p,
      { verb: "cancel", question: `Cancel this proposal as ${signer.keypair.publicKey()}?` },
      args.options,
    );
    const after = await client.cancel(
      p.id,
      signAction("cancel", { id: p.id, network: p.network, treasury: p.treasury }, signer.keypair),
      args.options.reason as string | undefined,
    );
    emit(
      ctx,
      `The proposal is ${after.proposal.status}. Approvals already shared stay valid until they expire.`,
      { id: p.id, status: after.proposal.status },
    );
    return 0;
  },
};

export const withdraw: Command = {
  name: "withdraw",
  summary: "Withdraw your own approval from the pool",
  usage: "carried withdraw <proposal-id> --key NAME",
  description:
    "Removes your approval from the pool's record. A copy someone already took can still be used until the proposal's expiry; this is housekeeping, not revocation.",
  positionals: [{ name: "proposal", help: "proposal id" }],
  options: { ...KEY_OPTIONS, ...CONFIRM_OPTIONS },
  examples: ["carried withdraw 3f9a...e1c0 --key alice"],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id)) throw new UsageError("Give the proposal id.");
    const client = ctx.client(true);
    const p = (await client.fetch(id)).proposal;
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    const g = signer.keypair.publicKey();
    const raw = toHex(signer.keypair.rawPublicKey());
    const mine = [
      ...new Set(
        p.approvals
          .filter((a) =>
            a.data.scheme === "classic"
              ? a.signer === g
              : a.data.approval.kind === "ed25519"
                ? a.data.approval.publicKey === raw
                : a.data.approval.kind === "delegated" && a.data.approval.address === g,
          )
          .map((a) => a.signer),
      ),
    ];
    const target = mine[0];
    if (!target) throw new UsageError("This key has no approval on the proposal.");
    await showAndConfirm(
      ctx,
      p,
      { verb: "withdraw", question: `Withdraw your approval (${g}) from the pool?` },
      args.options,
    );
    const after = await client.withdraw(
      p.id,
      target,
      signAction(
        "withdraw",
        { id: p.id, network: p.network, treasury: p.treasury },
        signer.keypair,
      ),
    );
    emit(ctx, `Your approval is withdrawn. The proposal is ${after.proposal.status}.`, {
      id: p.id,
      status: after.proposal.status,
    });
    return 0;
  },
};
