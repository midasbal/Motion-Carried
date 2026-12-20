import {
  assertPlainText,
  type ClassicGovernPlan,
  ClassicGovernRefused,
  classicGovernImpact,
  classicPlanToken,
  createClassicProposal,
  DEFAULT_CLASSIC_LIFETIME_SECONDS,
  describeClassicAccount,
  draftOf,
  type GovernFinding,
  type GovernSlotPlan,
  type ImpactReport,
  loadClassicAccount,
  parseKeyWeight,
  plain,
  planClassicGovern,
  planGovernSlot,
  readBaseReserve,
  readClassicSpendable,
  signerReserveFinding,
  signProposer,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { CONFIRM_OPTIONS } from "../confirm.js";
import { readOpenProposals } from "../open-proposals.js";
import { openSlots } from "../payout.js";
import { KEY_OPTIONS, loadSigner } from "../secrets.js";
import type { Command } from "./command.js";
import { proposalFee } from "./propose.js";
import { emit, showAndConfirm } from "./shared.js";

/** Characters of the change id: a hash of the whole transaction the change will become. */
const CHANGE_ID_LENGTH = 12;

const MARK: Record<GovernFinding["severity"], string> = {
  critical: "CRITICAL",
  warning: "WARNING ",
  info: "NOTE    ",
};

/** The effect of a change on each open proposal, one line each, in plain words. Shared by every govern command. */
export function renderImpactLines(report: ImpactReport): string[] {
  if (report.unavailable) {
    return [
      `The open proposals could not be read (${report.unavailable}); their fate is not shown.`,
    ];
  }
  if (report.items.length === 0)
    return ["No proposal of this treasury is open, so the change touches none."];
  return [
    ...report.items.map(
      (i) =>
        `  ${i.proposalId.slice(0, 12)}${i.label ? ` "${plain(i.label)}"` : ""}  ${i.effect}: ${i.detail}`,
    ),
    ...report.caveats.map((c) => `  Note: ${c}`),
  ];
}

function previewLines(
  account: string,
  plan: ClassicGovernPlan,
  slot: GovernSlotPlan,
  impact: ImpactReport,
  findings: readonly GovernFinding[],
  changeId: string,
): string[] {
  return [
    `Change of signers and thresholds of the classic treasury ${account}   (change id ${changeId})`,
    "",
    "Now:",
    ...describeClassicAccount(plan.before),
    "",
    "After the change:",
    ...describeClassicAccount(plan.after),
    "",
    `Operations (${plan.operations.length}, in one transaction; ${plan.operations.length === 1 ? "it takes effect or it does not" : "every change or none"}):`,
    ...plan.steps.map((s, i) => `  ${i + 1}. ${s}`),
    ...(plan.orderNote ? [`  ${plan.orderNote}`] : []),
    "",
    `Who must approve: ${plan.authorization.text}`,
    ...(findings.length > 0
      ? ["", "Findings:", ...findings.map((f) => `  ${MARK[f.severity]}  ${f.message}`)]
      : []),
    "",
    "Sequence number:",
    ...slot.lines.map((l) => `  ${l}`),
    "",
    "What it does to the proposals that are open:",
    ...renderImpactLines(impact),
    "",
  ];
}

const weightList = (o: unknown): string[] => (Array.isArray(o) ? (o as string[]) : []);

function parseWeights(texts: string[]): { key: string; weight: number }[] {
  return texts.map((t) => {
    try {
      return parseKeyWeight(t);
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
  });
}

export const governClassic: Command = {
  name: "govern classic",
  summary: "Change the signers or thresholds of a classic treasury, with a preview of what it does",
  usage:
    "carried govern classic ADDRESS [--add-signer G...:WEIGHT] [--remove-signer G...] [--set-weight G...:WEIGHT] [--low N] [--medium N] [--high N] [--master-weight N] --key NAME",
  description:
    "Builds ONE setOptions transaction (every change or none) as a proposal on the account's next free sequence number and posts it to the pool; the signers then approve and execute it like any other proposal. A change of signers or thresholds needs the account's HIGH threshold, from the signers it has now. Before anything is created it shows the signers and thresholds now and after, who must approve, the lockout check (a change that leaves payments or the signer list out of reach is refused outright; one that leaves the account one key from loss is critical), the sequence number it takes and which open proposals it kills (a governance transaction uses a sequence number, and a proposal on that number or below can never be submitted; a cancelled proposal whose signed copy is still valid is counted, and named as such). It reads every open proposal from the pool, not the first page, and says so when the pool's list was cut; if the pool cannot be read at all the change is refused, because the open proposals decide the sequence number, and what it does to each open proposal's approvals: a removed signer's approval stops counting. A new signer's approvals on a proposal cannot be predicted. Governance: --yes is refused and the proposal's short id must be typed on a terminal; a script names the change instead with --expect CHANGEID (the id the preview prints, which --dry-run --json also returns; it is a hash of the whole transaction the change becomes: account, sequence number, fee, how long it stays valid and every operation, so it moves when the fee does and confirms no other change); for a critical finding --expect is refused too. --dry-run shows all of this and creates nothing (no key needed). --after-open builds the change after the open proposals (it waits for them: nothing is killed, but it cannot run if one is abandoned: see carried slots).",
  positionals: [{ name: "address", help: "the classic treasury (a G address)" }],
  options: {
    "add-signer": {
      type: "list",
      value: "G...:WEIGHT",
      help: "add a signer with this weight (1 to 255); repeat for more",
    },
    "remove-signer": {
      type: "list",
      value: "G...",
      help: "remove a signer; repeat for more",
    },
    "set-weight": {
      type: "list",
      value: "G...:WEIGHT",
      help: "change a signer's weight (1 to 255); repeat for more",
    },
    low: { type: "number", value: "N", help: "set the low threshold" },
    medium: { type: "number", value: "N", help: "set the medium threshold (payments)" },
    high: { type: "number", value: "N", help: "set the high threshold (signers and thresholds)" },
    "master-weight": {
      type: "number",
      value: "N",
      help: "set the weight of the account's own key (0 turns it off)",
    },
    "after-open": {
      type: "boolean",
      help: "build on the sequence numbers after the open proposals' (it waits for them, and kills none) instead of the next number",
    },
    "dry-run": {
      type: "boolean",
      help: "show the whole preview and create nothing; no key is needed",
    },
    label: { type: "string", value: "TEXT", help: "a label shown to signers" },
    fee: {
      type: "string",
      value: "STROOPS",
      help: "the fee per operation to put on the transaction, in stroops (default: the network's recent median, at least 100); execute wraps it in a fee-bump at the market rate",
    },
    ...KEY_OPTIONS,
    ...CONFIRM_OPTIONS,
  },
  examples: [
    "carried govern classic GABC... --high 2 --dry-run",
    "carried govern classic GABC... --add-signer GDEF...:1 --remove-signer GXYZ... --key ops",
    "carried govern classic GABC... --medium 2 --high 3 --key ops",
  ],
  async run(args, ctx) {
    const o = args.options;
    const address = args.positionals[0];
    if (!address || !StrKey.isValidEd25519PublicKey(address)) {
      throw new UsageError(
        "Give the classic treasury as a G address, for example: carried govern classic GABC... --high 2 --dry-run",
      );
    }
    if (o.label !== undefined) {
      try {
        assertPlainText(o.label as string, "The label");
      } catch (e) {
        throw new UsageError((e as Error).message);
      }
    }
    const threshold = (name: string): number | undefined => {
      const v = o[name];
      if (v === undefined) return undefined;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 255) {
        throw new UsageError(`--${name} is a whole number from 0 to 255.`);
      }
      return v;
    };
    const low = threshold("low");
    const medium = threshold("medium");
    const high = threshold("high");
    const masterWeight = threshold("master-weight");
    const change = {
      addSigners: parseWeights(weightList(o["add-signer"])),
      removeSigners: weightList(o["remove-signer"]),
      setWeights: parseWeights(weightList(o["set-weight"])),
      thresholds: {
        ...(low === undefined ? {} : { low }),
        ...(medium === undefined ? {} : { medium }),
        ...(high === undefined ? {} : { high }),
      },
      ...(masterWeight === undefined ? {} : { masterWeight }),
    };
    if (
      change.addSigners.length +
        change.removeSigners.length +
        change.setWeights.length +
        Object.keys(change.thresholds).length ===
        0 &&
      masterWeight === undefined
    ) {
      throw new UsageError(
        "Say what to change. For example: carried govern classic GABC... --add-signer GDEF...:1 --high 2 --dry-run (add a signer and set the high threshold, change nothing yet), or --remove-signer G..., --set-weight G...:2, --low/--medium/--high N, --master-weight N.",
      );
    }

    let acct: Awaited<ReturnType<typeof loadClassicAccount>>;
    try {
      acct = await loadClassicAccount(ctx.horizon(), address);
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status === 404) {
        throw new UsageError(`${address} does not exist on the ${ctx.network.name}.`);
      }
      throw e;
    }
    let plan: ClassicGovernPlan;
    try {
      plan = planClassicGovern(acct, change);
    } catch (e) {
      if (e instanceof ClassicGovernRefused) {
        throw new Error(
          `Refused, nothing was created:\n${e.reasons.map((r) => `  - ${r}`).join("\n")}`,
        );
      }
      throw e;
    }
    const now = ctx.now();
    let open: Awaited<ReturnType<typeof openSlots>>;
    let proposals: Awaited<ReturnType<typeof readOpenProposals>>;
    try {
      open = await openSlots(ctx, address, { withClosed: true });
      proposals = await readOpenProposals(ctx, address, "classic");
    } catch (e) {
      throw new UsageError(
        `The pool could not be read (${(e instanceof Error ? e.message : String(e)).split("\n")[0]}). A change of signers takes a sequence number that open proposals may hold, so it is not previewed or posted without the list. Nothing was created.`,
      );
    }
    const slot = planGovernSlot(open.chunks, open.accountSequence, now, o["after-open"] === true);
    const impact = classicGovernImpact(
      proposals.proposals,
      { now, account: acct },
      plan,
      slot,
      proposals.cut || open.truncated,
    );

    const baseFee = await proposalFee(ctx, o.fee as string | undefined, plan.operations.length);
    const findings: GovernFinding[] = [...plan.findings];
    if (plan.addedSigners > 0) {
      try {
        const baseReserve = await readBaseReserve(ctx.horizon());
        const f = signerReserveFinding(
          await readClassicSpendable(ctx.horizon(), address, baseReserve),
          plan.addedSigners,
          BigInt(baseFee) * BigInt(plan.operations.length),
          baseReserve,
        );
        if (f) findings.push(f);
      } catch {
        findings.push({
          code: "classic-reserve-unread",
          severity: "info",
          message:
            "The account's balance could not be read, so the reserve for added signers was not checked.",
        });
      }
    }
    const critical = findings.some((f) => f.severity === "critical");
    const changeId = classicPlanToken(
      {
        source: address,
        sequence: slot.sequence,
        fee: baseFee,
        lifetimeSeconds: DEFAULT_CLASSIC_LIFETIME_SECONDS,
        operations: plan.operations,
      },
      CHANGE_ID_LENGTH,
    );
    ctx.io.err(previewLines(address, plan, slot, impact, findings, changeId).join("\n"));
    ctx.io.err(
      `The change id covers a fee of ${baseFee} stroops per operation: to use this id in a later run, pin the fee with --fee ${baseFee}.\n`,
    );

    const summary = {
      account: address,
      changeId,
      fee: baseFee,
      operations: plan.steps,
      before: { signers: plan.before.signers, thresholds: plan.before.thresholds },
      after: { signers: plan.after.signers, thresholds: plan.after.thresholds },
      authorization: plan.authorization,
      findings,
      critical,
      sequence: slot.sequence.toString(),
      kills: slot.kills.map((k) => ({ proposal: k.proposal, chunk: k.chunk })),
      impact: impact.items,
    };
    if (o["dry-run"] === true) {
      emit(ctx, "Dry run: nothing was created.\n", { dryRun: true, ...summary });
      return 0;
    }
    if (critical && (o.yes === true || o.expect !== undefined)) {
      throw new UsageError(
        `This change leaves the account one key from loss (${findings
          .filter((f) => f.severity === "critical")
          .map((f) => f.code)
          .join(
            ", ",
          )}), so neither --yes nor --expect is accepted: run it on a terminal and type the id yourself. Nothing was created.`,
      );
    }

    if (o.expect !== undefined && o.expect !== changeId) {
      throw new UsageError(
        `--expect ${o.expect} does not match: this change is ${changeId}, at a fee of ${baseFee} stroops per operation. Nothing was created. --expect names the change id the preview prints (carried govern classic ... --dry-run), not a proposal id, and the id covers the fee: pin --fee N, the fee the dry run printed, to use the dry run's id.`,
      );
    }
    const signer = await loadSigner(o, ctx.network, ctx.io);
    const kp = signer.keypair;
    const p = createClassicProposal({
      account: address,
      creator: kp.publicKey(),
      accountSequence: slot.baseSequence.toString(),
      baseFee,
      groups: [[...plan.operations]],
      networkPassphrase: ctx.network.passphrase,
      network: ctx.network.name,
      now,
      label: (o.label as string | undefined) ?? "Change signers or thresholds",
    });
    const view = await showAndConfirm(
      ctx,
      p,
      {
        verb: "propose",
        question: `Post this change of signers to the pool as ${kp.publicKey()}?`,
        alwaysGovernance: true,
        reasons: [
          "it changes the signers or thresholds of the account",
          ...(slot.kills.length > 0 ? ["it ends open proposals that use its sequence number"] : []),
          ...(critical ? ["critical finding: the account would be one key from loss"] : []),
        ],
      },
      // The change id was checked above; the confirmation compares the proposal's own short id.
      o.expect === undefined ? o : { ...o, expect: p.id.slice(0, 12) },
    );
    const posted = await ctx.client(false).create(draftOf(p), signProposer(p, kp));
    emit(
      ctx,
      `Posted proposal ${posted.proposal.id}${posted.number === undefined ? "" : ` (#${posted.number} in this pool)`}.\nShort id ${view.shortId}. It needs weight ${plan.authorization.required} of the current signers: each runs carried approve ${posted.proposal.id}, then anyone runs carried execute ${posted.proposal.id}.`,
      {
        id: posted.proposal.id,
        shortId: view.shortId,
        ...(posted.number === undefined ? {} : { number: posted.number }),
        status: posted.proposal.status,
        ...summary,
      },
    );
    return 0;
  },
};
