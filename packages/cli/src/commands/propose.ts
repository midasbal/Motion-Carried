import { readFileSync } from "node:fs";
import {
  TESTNET_CONTRACTS as C,
  createClassicPayout,
  createClassicRevocation,
  createSmartPayout,
  draftOf,
  isClassicChunk,
  loadClassicAccount,
  type PoolProposal,
  PROPOSAL_ID_PATTERN,
  type Proposal,
  signProposer,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { NATIVE_UNITS } from "../context.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { emit, parseAmount, parsePayees, showAndConfirm } from "./shared.js";

export const propose: Command = {
  name: "propose",
  summary: "Draft a payout for a treasury, show it, and post it to the pool",
  usage: "carried propose <smart|classic> --treasury ADDRESS --payee ADDRESS:AMOUNT ... --key NAME",
  description:
    "Builds the payout locally (a smart treasury's call tree is recorded against the chain; a classic one is a transaction on the next sequence numbers), decodes it, asks you to confirm, then signs a creator proof with your key and posts it. Amounts are in whole units (12.5 means twelve and a half). A smart treasury needs --rule, the id of the context rule that approves payouts.",
  positionals: [
    { name: "kind", help: "smart (a C address treasury) or classic (a G address multisig)" },
  ],
  options: {
    treasury: {
      type: "string",
      value: "ADDRESS",
      help: "the treasury: a C address (smart) or a G address (classic)",
    },
    payee: { type: "list", value: "ADDRESS:AMOUNT", help: "one payment; repeat for more" },
    "payees-file": { type: "string", value: "FILE", help: 'a file of "address,amount" lines' },
    rule: {
      type: "number",
      value: "ID",
      help: "smart: the context rule id that approves payouts (default 0)",
    },
    asset: { type: "string", value: "CODE:ISSUER", help: "classic: pay this asset instead of XLM" },
    token: {
      type: "string",
      value: "CONTRACT",
      help: "smart: pay this token contract instead of XLM",
    },
    decimals: { type: "number", value: "N", help: "smart: decimals of --token (default 7)" },
    "batch-contract": {
      type: "string",
      value: "CONTRACT",
      help: "smart: the treasury's batch payout contract",
    },
    "batch-rule": {
      type: "number",
      value: "ID",
      help: "smart: rule id for the batch contract call (default 0)",
    },
    label: { type: "string", value: "TEXT", help: "a label shown to signers" },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried propose classic --treasury GABC... --payee GXYZ...:10.5 --payee GDEF...:3 --key ops",
    "carried propose smart --treasury CABC... --rule 1 --payees-file payees.csv --key ops",
  ],
  async run(args, ctx) {
    const kind = args.positionals[0];
    if (kind !== "smart" && kind !== "classic")
      throw new UsageError(
        "Say which kind: carried propose smart ... or carried propose classic ...",
      );
    const o = args.options;
    const treasury = o.treasury as string | undefined;
    if (!treasury) throw new UsageError("--treasury is required.");
    const file = o["payees-file"] ? readFileSync(o["payees-file"] as string, "utf8") : undefined;
    const payees = parsePayees((o.payee as string[] | undefined) ?? [], file);
    const signer = await loadSigner(o, ctx.network, ctx.io);
    const kp = signer.keypair;
    const now = ctx.now();
    let p: Proposal;
    if (kind === "smart") {
      const token = (o.token as string | undefined) ?? C.nativeAsset;
      const decimals = (o.decimals as number | undefined) ?? 7;
      p = await createSmartPayout(ctx.rpc(), ctx.network, {
        account: treasury,
        creator: kp.publicKey(),
        sourceAccount: TESTNET_READ_SOURCE,
        token,
        lines: payees.map((x) => ({ to: x.to, amount: parseAmount(x.amount, decimals) })),
        payoutRuleId: (o.rule as number | undefined) ?? 0,
        ...(o["batch-contract"]
          ? {
              batch: {
                contract: o["batch-contract"] as string,
                ruleId: (o["batch-rule"] as number | undefined) ?? 0,
              },
            }
          : {}),
        now,
        directory: TESTNET_POLICIES,
        units: NATIVE_UNITS,
        ...(o.label ? { label: o.label as string } : {}),
      });
    } else {
      const acct = await loadClassicAccount(ctx.horizon(), treasury);
      const [code, issuer] = ((o.asset as string | undefined) ?? "").split(":");
      p = createClassicPayout({
        account: treasury,
        creator: kp.publicKey(),
        accountSequence: acct.sequence,
        lines: payees.map((x) => ({ to: x.to, amount: x.amount })),
        ...(code && issuer ? { asset: { code, issuer } } : {}),
        networkPassphrase: ctx.network.passphrase,
        network: ctx.network.name,
        now,
        ...(o.label ? { label: o.label as string } : {}),
      });
    }
    const view = await showAndConfirm(
      ctx,
      p,
      { verb: "propose", question: `Post this proposal to the pool as ${kp.publicKey()}?` },
      o,
    );
    const posted = await ctx.client(false).create(draftOf(p), signProposer(p, kp));
    emit(
      ctx,
      `Posted proposal ${posted.proposal.id} (${posted.proposal.status}, ${p.chunks.length} chunk${p.chunks.length === 1 ? "" : "s"}).\nShort id ${view.shortId}. Share the id: signers run carried approve ${posted.proposal.id}`,
      {
        id: posted.proposal.id,
        shortId: view.shortId,
        chunkCount: p.chunks.length,
        status: posted.proposal.status,
      },
    );
    return 0;
  },
};

export const revoke: Command = {
  name: "revoke",
  summary: "Propose a revocation of a pending classic proposal (consumes its sequence number)",
  usage: "carried revoke <proposal-id> --key NAME",
  description:
    "A classic proposal stays valid, with its signatures, until its time bound passes. This builds a second proposal whose only operation moves the account's sequence number past the first one's, so it can never be submitted. It needs the account's LOW threshold, usually fewer signers than the payment. The same property means any one low-threshold signer can invalidate a pending proposal of the account. It is a governance action: --yes is refused.",
  positionals: [{ name: "proposal", help: "id of the classic proposal to revoke" }],
  options: {
    label: { type: "string", value: "TEXT", help: "a label shown to signers" },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: ["carried revoke 3f9a...e1c0 --key ops"],
  async run(args, ctx) {
    const id = args.positionals[0];
    if (!id || !PROPOSAL_ID_PATTERN.test(id))
      throw new UsageError("Give the id of the classic proposal to revoke.");
    const target: PoolProposal = await ctx.client(true).fetch(id);
    const t = target.proposal;
    if (t.kind !== "classic") {
      throw new UsageError(
        "Only a classic proposal can be revoked by consuming a sequence number. A smart treasury's approvals end by changing its rules or by their expiry.",
      );
    }
    const pending = t.chunks.filter((c) => c.state !== "executed" && isClassicChunk(c.signable));
    if (pending.length === 0)
      throw new UsageError(
        "Every chunk of this proposal has already run; there is nothing to revoke.",
      );
    const seqs = pending.map((c) =>
      isClassicChunk(c.signable) ? BigInt(c.signable.sequence) : 0n,
    );
    const ordered = [...seqs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const first = ordered[0] as bigint;
    const last = ordered[ordered.length - 1] as bigint;
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    const p = createClassicRevocation({
      account: t.treasury,
      creator: signer.keypair.publicKey(),
      sequenceToConsume: first.toString(),
      ...(last > first ? { bumpTo: last.toString() } : {}),
      networkPassphrase: ctx.network.passphrase,
      network: ctx.network.name,
      now: ctx.now(),
      label: (args.options.label as string | undefined) ?? `Revoke proposal ${t.id.slice(0, 12)}`,
    });
    const view = await showAndConfirm(
      ctx,
      p,
      {
        verb: "revoke",
        question: `Post this revocation of ${t.id.slice(0, 12)} to the pool?`,
        alwaysGovernance: true,
        // The person names the proposal they mean to cancel; the revocation's own id does not exist yet.
        token: t.id.slice(0, 12),
        reasons: ["it consumes sequence numbers of the account"],
      },
      args.options,
    );
    const posted = await ctx.client(false).create(draftOf(p), signProposer(p, signer.keypair));
    emit(
      ctx,
      `Posted revocation ${posted.proposal.id}. When it has the account's low threshold of approvals and runs, proposal ${t.id.slice(0, 12)} can no longer be submitted.`,
      {
        id: posted.proposal.id,
        shortId: view.shortId,
        revokes: t.id,
        status: posted.proposal.status,
      },
    );
    return 0;
  },
};
