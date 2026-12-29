import { hasLimit } from "../accounts/rules.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { readBaseReserve } from "../classic/reserve.js";
import type { NetworkConfig } from "../network.js";
import type { PoolClient } from "../pool/client.js";
import type { ChainReaders } from "../proposals/inflight.js";
import type { Proposal } from "../proposals/model.js";
import { NATIVE_UNITS } from "../proposals/screen.js";
import { readSmartState } from "../proposals/state.js";
import { ReadRefused } from "../refused.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import type { LookalikeWindow } from "./book.js";
import { type ChainFacts, gatherFacts } from "./facts.js";
import { NATIVE, tokenContractOf } from "./list.js";
import {
  evaluatePreflight,
  type PreflightInput,
  type PreflightReport,
  renderPreflight,
} from "./preflight.js";
import {
  askBookStatus,
  createdLedgerOf,
  dustCheck,
  knownPayeesRead,
  openPayments,
  type PayeeBook,
} from "./proposal-check.js";

/** What the check of a proposal's payments against the chain found. */
export interface ProposalPreflight {
  readonly report: PreflightReport;
  readonly facts: ChainFacts;
  /** Notes before the report: the reach of the known-payee list, an unavailable dust guard. Already part of `text`. */
  readonly notes: readonly string[];
  readonly text: string;
}

/**
 * Would the payments a proposal still has to make succeed if they ran now? The same check the
 * payout composer runs, on the payments the proposal's own transactions make, read from the chain
 * as it is at this moment (it runs again before a proposal is executed, as accounts change).
 * `treasuryFee` is the fee a classic treasury itself pays when the transactions are sent as
 * signed, without a fee-bump. Without payments left it finds nothing to check and says so.
 */
export async function preflightProposal(
  readers: ChainReaders,
  client: () => PoolClient,
  network: NetworkConfig,
  p: Proposal,
  opts: {
    readonly treasuryFee?: bigint;
    readonly book?: PayeeBook;
    readonly surface?: "command-line" | "web";
    readonly lookalike?: LookalikeWindow;
    /** The rule of a smart treasury whose spending limit the payments count against. */
    readonly rule?: number;
  } = {},
): Promise<ProposalPreflight | undefined> {
  const open = openPayments(p);
  if (open.lines.length === 0) return undefined;
  if (!readers.rpc)
    throw new ReadRefused("No Soroban RPC is configured, so the payments were not checked.");
  // The reads of the lines, of what the treasury has paid, and of the pool's dust record do not
  // depend on one another: they go at once, and the pool is asked once about the books.
  const status = askBookStatus(client, p.treasury);
  const [facts, known, dust] = await Promise.all([
    gatherFacts(readers.rpc, {
      lines: open.lines,
      treasury: p.treasury,
      kind: p.kind,
      network,
      source: TESTNET_READ_SOURCE,
    }),
    createdLedgerOf(client, p.treasury, status).then((created) =>
      knownPayeesRead(readers, network, p.treasury, p.kind, opts.book, created),
    ),
    dustCheck(client, p.treasury, status),
  ]);
  const notes = [...known.notes];
  for (const u of known.unavailable) {
    notes.push(
      `known payees: ${u} could not be read, so the first-payment and look-alike checks run on less.`,
    );
  }
  if (dust.unavailable) notes.push(`dust guard unavailable: ${dust.unavailable}`);
  let smart: PreflightInput["smart"];
  if (p.kind === "smart") {
    const token = tokenContractOf(open.lines[0]?.asset ?? NATIVE, network.passphrase);
    const state = await readSmartState(
      readers.rpc,
      network,
      p.treasury,
      TESTNET_READ_SOURCE,
      TESTNET_POLICIES,
      { units: NATIVE_UNITS },
    );
    const rule = state.rules.find((r) => r.id === (opts.rule ?? 0));
    const room = rule && hasLimit(rule) ? state.headroom?.[rule.id] : undefined;
    smart = {
      batchContracts: [],
      ...(room
        ? {
            headroom: { headroom: room, token },
          }
        : {}),
    };
  }
  const baseReserve =
    p.kind === "classic" && readers.horizon ? await readBaseReserve(readers.horizon) : undefined;
  const report = evaluatePreflight(
    {
      kind: p.kind,
      treasury: p.treasury,
      lines: open.lines,
      networkPassphrase: network.passphrase,
      createsAccounts: open.creates,
      known: known.known,
      ...(dust.suspects.length > 0 ? { dustSenders: dust.suspects } : {}),
      ...(opts.lookalike ? { lookalike: opts.lookalike } : {}),
      label: "Payment",
      ...(opts.treasuryFee !== undefined ? { treasuryFee: opts.treasuryFee } : {}),
      ...(baseReserve !== undefined ? { baseReserve } : {}),
      ...(smart ? { smart } : {}),
    },
    facts,
  );
  return {
    report,
    facts,
    notes,
    text: [
      ...notes.map((n) => `NOTE  ${n}`),
      renderPreflight(report, {
        label: "Payment",
        ...(opts.surface ? { surface: opts.surface } : {}),
      }),
    ].join("\n"),
  };
}
