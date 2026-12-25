import { isClassicChunk, type Proposal, recomputedSummary, renderView } from "@motion-carried/core";
import type { OptionSpec } from "../args.js";
import { digestBinaryPath, independentCheck } from "../independent.js";
import type { Command } from "./command.js";
import { loadProposal } from "./load.js";
import { emit, keyNames, viewOf } from "./shared.js";

const VERIFY_OPTIONS = {
  full: {
    type: "boolean",
    help: "print the complete address, key or hash behind every abbreviation",
  },
  "digest-bin": {
    type: "string",
    value: "PATH",
    help: "the independent digest checker (default contracts/target/release/digest-check)",
  },
  "require-independent": {
    type: "boolean",
    help: "fail when the independent Rust check is not available or not run",
  },
  xdr: {
    type: "boolean",
    help: "also print the raw material to paste into Lab or a wallet: the transaction envelope (classic) or the authorization entry (smart), for every chunk",
  },
} as const satisfies Record<string, OptionSpec>;

/** What a person can paste into Lab or a wallet to see the same thing the decode shows. */
function rawMaterial(p: Proposal): { chunk: number; what: string; xdr: string }[] {
  return p.chunks.map((c, i) =>
    isClassicChunk(c.signable)
      ? { chunk: i + 1, what: "transaction envelope (base64 XDR, unsigned)", xdr: c.signable.txXdr }
      : {
          chunk: i + 1,
          what: "account authorization entry (base64 XDR, unsigned)",
          xdr: (c.signable as { accountEntry: string }).accountEntry,
        },
  );
}

export const verify: Command = {
  name: "verify",
  summary: "Recompute a proposal from its raw data and show everything a signer approves",
  usage: "carried verify <proposal-id | proposal-file> [options]",
  description:
    "Takes a proposal id (fetched from a pool) or a proposal file (a bundle: no pool and no network are needed). Nothing the pool or the file says is trusted: the id, every chunk digest, authorization payload, transaction hash and every approval signature are recomputed here. With the Rust checker built, the payloads, digests and hashes are recomputed a second time by an independent implementation. Prints the full decode, the fingerprints to compare on another device, and the values your wallet will show.",
  positionals: [{ name: "proposal", help: "proposal id or file" }],
  options: VERIFY_OPTIONS,
  examples: [
    "carried verify 3f9a...e1c0",
    "carried verify payout.json --offline --require-independent",
  ],
  async run(args, ctx) {
    const { view, source } = await loadProposal(ctx, args.positionals[0]);
    const p: Proposal = view.proposal;
    const bin = digestBinaryPath(args.options["digest-bin"] as string | undefined);
    const independent = await independentCheck(p, bin);
    const shown = await viewOf(ctx, p);
    if (!ctx.json) {
      ctx.io.out(`Source: ${source}\n`);
      ctx.io.out(
        `Recomputed here from the raw data: ${recomputedSummary(p)}. All equal what the proposal states.\n`,
      );
      ctx.io.out(
        renderView(shown, { full: args.options.full === true, independent, names: keyNames() }),
      );
    }
    const raw = args.options.xdr === true ? rawMaterial(p) : [];
    if (!ctx.json && raw.length > 0) {
      ctx.io.out(
        `\nRaw material to paste into Lab or a wallet (read it there against the decode above):\n${raw.map((r) => `  chunk ${r.chunk} ${r.what}:\n  ${r.xdr}`).join("\n")}\n`,
      );
    }
    const missing =
      args.options["require-independent"] === true &&
      (!independent.available || (independent.unread ?? 0) > 0);
    const ok = independent.failed === 0 && !missing;
    if (!ctx.json && missing)
      ctx.io.err(
        "The independent check was required and did not run, or did not read all of this proposal.\n",
      );
    if (!ctx.json && independent.available && independent.failed > 0) {
      ctx.io.err("The second implementation disagrees with this proposal. Do not sign it.\n");
    }
    if (ctx.json) {
      emit(ctx, "", {
        ok,
        id: p.id,
        shortId: shown.shortId,
        source,
        status: p.status,
        kind: p.kind,
        network: p.network,
        treasury: p.treasury,
        chunks: shown.chunks.map((c) => ({
          index: c.index,
          state: c.state,
          fingerprint: c.decode.fingerprint,
          lines: c.decode.lines.map((l) => l.text),
          warnings: c.decode.warnings.map((w) => ({ severity: w.severity, code: w.code })),
        })),
        independent: {
          available: independent.available,
          failed: independent.failed,
          ...(independent.unread ? { unread: independent.unread } : {}),
          ...(independent.reason ? { reason: independent.reason } : {}),
          checks: independent.checks,
        },
        recomputed: recomputedSummary(p),
        ...(raw.length > 0 ? { xdr: raw } : {}),
      });
    }
    return ok ? 0 : 1;
  },
};

export const inspect: Command = {
  name: "inspect",
  summary: "Show a proposal's status, decode and approvals (verified, no independent check)",
  usage: "carried inspect <proposal-id | proposal-file> [options]",
  description:
    "A shorter view than verify: the same verified data, without the second implementation.",
  positionals: [{ name: "proposal", help: "proposal id or file" }],
  options: {
    full: VERIFY_OPTIONS.full,
  },
  examples: ["carried inspect 3f9a...e1c0 --json"],
  async run(args, ctx) {
    const { view } = await loadProposal(ctx, args.positionals[0]);
    const p = view.proposal;
    const shown = await viewOf(ctx, p);
    if (ctx.json) {
      emit(ctx, "", {
        id: p.id,
        shortId: shown.shortId,
        status: p.status,
        ready: shown.revalidation?.ready,
        approvers: shown.signers.length,
        lines: shown.chunks.map(
          (c) => `chunk ${c.index + 1}: ${c.decode.lines.map((l) => l.text).join(" ")}`,
        ),
        chunks: p.chunks.map((c) => ({ state: c.state, txHash: c.txHash, ledger: c.ledger })),
      });
    } else {
      ctx.io.out(renderView(shown, { full: args.options.full === true, names: keyNames() }));
    }
    return 0;
  },
};
