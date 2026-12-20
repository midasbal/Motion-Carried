import { PROPOSAL_ID_PATTERN, signAction, toHex } from "@motion-carried/core";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { fetchProposal } from "../private-hint.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { emit, showAndConfirm } from "./shared.js";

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
    const p = (await fetchProposal(ctx, client, id)).proposal;
    const signer = await loadSigner(args.options, ctx.network, ctx.io);
    await showAndConfirm(
      ctx,
      p,
      { verb: "cancel", question: `Cancel this proposal as ${signer.keypair.publicKey()}?` },
      args.options,
    );
    // The proof carries the time it is made and works once, so a copy of it cannot be replayed.
    const at = ctx.now();
    const after = await client.cancel(
      p.id,
      signAction(
        "cancel",
        { id: p.id, network: p.network, treasury: p.treasury, at },
        signer.keypair,
      ),
      at,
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
    const p = (await fetchProposal(ctx, client, id)).proposal;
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
    const at = ctx.now();
    const after = await client.withdraw(
      p.id,
      target,
      signAction(
        "withdraw",
        { id: p.id, network: p.network, treasury: p.treasury, at },
        signer.keypair,
      ),
      at,
    );
    emit(ctx, `Your approval is withdrawn. The proposal is ${after.proposal.status}.`, {
      id: p.id,
      status: after.proposal.status,
    });
    return 0;
  },
};
