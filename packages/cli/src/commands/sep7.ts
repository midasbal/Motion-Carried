import {
  assertSigningAllowed,
  type ClassicState,
  describeClassic,
  isClassicChunk,
  type ProposalStatus,
  renderView,
  sep7Refusal,
  sep7SignUri,
  statusWords,
} from "@motion-carried/core";
import { UsageError } from "../args.js";
import type { Command } from "./command.js";
import { loadProposal } from "./load.js";
import { emit, keyNames, stateOf, viewOf } from "./shared.js";

/** Statuses with nothing left to sign. */
const ENDED: readonly ProposalStatus[] = ["executed", "expired", "invalidated"];

export const sep7: Command = {
  name: "sep7",
  summary: "Print a SEP-7 link a wallet can open to sign a classic proposal",
  usage: "carried sep7 <proposal-id | proposal-file> [--chunk N] [--signer G...]",
  description:
    "Prints one web+stellar:tx link for each chunk of a classic proposal that has not run. Nothing is hosted and the link has no callback. A wallet shows its own view of the transaction: the decode this command prints, from carried verify, is the one to compare against. SEP-7 has a wallet send what it signs when there is no callback, so a link is made only where one signature cannot reach the threshold (the network then refuses it and nothing moves); where one signer's weight is enough, no link is made. If your wallet shows the signed transaction, save it to a file and run carried approve <id> --signed-xdr FILE, which checks the signature before it posts it. Whether a wallet shows it after a refused submission is up to the wallet; if yours does not, sign with carried approve --key. Smart treasuries are not signed this way: their signers approve an authorization entry, not a transaction.",
  positionals: [{ name: "proposal", help: "proposal id or file" }],
  options: {
    chunk: { type: "number", value: "N", help: "one chunk only (the first is 1)" },
    signer: {
      type: "string",
      value: "G...",
      help: "the key the wallet is asked to sign with; only this key's weight is then judged",
    },
  },
  examples: ["carried sep7 3f9a...e1c0 --signer GDQ..."],
  async run(args, ctx) {
    // The link is handed to a wallet to sign: on the main network this product only reads.
    assertSigningAllowed(ctx.network);
    const { view } = await loadProposal(ctx, args.positionals[0]);
    const p = view.proposal;
    if (p.kind !== "classic") {
      throw new UsageError(
        "A SEP-7 link signs a transaction. A smart treasury's signers approve an authorization entry, which no SEP-7 wallet can sign: use carried approve or the web app.",
      );
    }
    if (ENDED.includes(p.status)) {
      throw new UsageError(`This proposal is ${statusWords(p)}: there is nothing left to sign.`);
    }
    const wanted = args.options.chunk as number | undefined;
    if (wanted !== undefined && (!Number.isInteger(wanted) || !p.chunks[wanted - 1])) {
      throw new UsageError(`--chunk is a whole number from 1 to ${p.chunks.length}.`);
    }
    const state = (await stateOf(ctx, p)) as ClassicState | undefined;
    if (!state) {
      throw new UsageError(
        "The account's signers could not be read from the chain, so whether one signature would be enough to send the transaction cannot be told. No link was made.",
      );
    }
    const only = args.options.signer as string | undefined;
    const links = p.chunks.flatMap((c, i) => {
      const s = c.signable;
      if (
        !isClassicChunk(s) ||
        c.state === "executed" ||
        (wanted !== undefined && i !== wanted - 1)
      )
        return [];
      const decode = describeClassic(s, { account: state.account });
      const refusal = sep7Refusal(decode.requirement.required, state.account.signers, only);
      if (refusal) throw new UsageError(`No link was made: ${refusal}.`);
      const uri = sep7SignUri({
        xdr: s.txXdr,
        networkPassphrase: s.networkPassphrase,
        message: `Motion Carried proposal ${p.id.slice(0, 8)}, chunk ${i + 1} of ${p.chunks.length}. Compare with carried verify before signing: fingerprint ${decode.fingerprint}`,
        ...(only === undefined ? {} : { publicKey: only }),
      });
      return [{ chunk: i + 1, uri, needs: decode.requirement.required }];
    });
    if (links.length === 0) throw new UsageError("Every chunk asked for has already run.");
    const shown = await viewOf(ctx, p);
    ctx.io.err(renderView(shown, { full: true, names: keyNames() }));
    ctx.io.err(
      `\nA wallet shows its own view of the transaction. Compare it with the decode above: every payee, amount and the fingerprint.\nThe link has no callback, so a wallet may try to send what it signed. The network refuses it, because one signature is below what this needs: nothing moves and no fee is charged.\nWhen your wallet shows the signed transaction, save it to a file and run: carried approve ${p.id} --signed-xdr FILE\n\n`,
    );
    emit(
      ctx,
      links.map((l) => `Chunk ${l.chunk} (needs weight ${l.needs}):\n${l.uri}`).join("\n\n"),
      { proposal: p.id, links },
    );
    return 0;
  },
};
