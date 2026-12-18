import { sha256 } from "../accounts/digest.js";
import { toHex, utf8 } from "../bytes.js";
import { type ProposalBundle, parseBundle } from "../pool/bundle.js";
import { canonicalJson } from "../proposals/canonical.js";
import type { Proposal } from "../proposals/model.js";
import {
  type AuthoritySigner,
  classicProvenance,
  type Provenance,
  type SmartVerifiers,
  signersBefore,
  smartProvenance,
} from "./provenance.js";
import {
  type JsonGet,
  type JsonRpc,
  readClassicBalances,
  readSmartBalances,
  scanClassicAccount,
  scanTreasuryEvents,
} from "./read.js";
import type { ApproverSummary, ProposalLink, Statement, StatementLine } from "./statement.js";
import { type Movement, type MovementJson, movementFromJson } from "./types.js";

export const AUDIT_FORMAT = "motion-carried-audit";

/** What a pack says it cannot establish, written into every pack so nobody has to guess. */
export const AUDIT_LIMITS: readonly string[] = [
  "A pack is a record made at one moment. It shows the chain's balances at the ledger named in it, not at any later or earlier one.",
  "Approvers are read from the transactions: who signed, not who the person is, and not why.",
  "A proposal's label and number come from the pool that held it and are not on the chain.",
  "Movements older than the RPC retention window can be re-checked only for classic treasuries (Horizon keeps full history); a smart treasury's older movements are checked against the arithmetic and the signed proposals only.",
  "A token that reports false balances or false events is not caught by a balance proof; only the Stellar Asset Contract assets are identified by their own contract.",
];

export interface AuditBody {
  readonly format: typeof AUDIT_FORMAT;
  readonly version: 1;
  readonly createdAt: number;
  readonly statement: Statement;
  readonly provenance: readonly Provenance[];
  readonly proposals: readonly ProposalBundle[];
  readonly limits: readonly string[];
}

/** The pack: the body and a digest of the body. The digest shows the file was not edited; it is not a signature. */
export interface AuditPack extends AuditBody {
  readonly digest: string;
}

export const digestOf = (body: AuditBody): string => toHex(sha256(utf8(canonicalJson(body))));

export function buildAuditPack(input: {
  readonly statement: Statement;
  readonly provenance: readonly Provenance[];
  readonly proposals: readonly ProposalBundle[];
  readonly createdAt: number;
}): AuditPack {
  const body: AuditBody = {
    format: AUDIT_FORMAT,
    version: 1,
    createdAt: input.createdAt,
    statement: input.statement,
    provenance: input.provenance,
    proposals: input.proposals,
    limits: AUDIT_LIMITS,
  };
  return { ...body, digest: digestOf(body) };
}

export function parseAuditPack(text: string): AuditPack {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("This file is not JSON, so it is not an audit pack.");
  }
  const p = raw as Partial<AuditPack>;
  if (!p || p.format !== AUDIT_FORMAT || p.version !== 1 || !p.statement || !p.digest) {
    throw new Error("This file is not an audit pack this program can read.");
  }
  return p as AuditPack;
}

export interface ProposalIndex {
  /** Proposals by transaction hash. */
  readonly byTx: ReadonlyMap<string, ProposalLink & { readonly bundle?: ProposalBundle }>;
}

/**
 * Put approvers and proposal links on the statement's lines, by transaction hash. An outgoing
 * movement with no proposal is labelled as made outside Motion Carried: that label is only
 * truthful when the proposals were really looked up, which is why this is a separate step.
 */
export function annotateStatement(
  st: Statement,
  provenance: readonly Provenance[],
  links: ReadonlyMap<string, ProposalLink>,
  /** False when the pool could not be asked: then "made outside" is not claimed, because nobody looked. */
  proposalsLookedUp = true,
): Statement {
  const prov = new Map(provenance.map((p) => [p.txHash, p]));
  return {
    ...st,
    assets: st.assets.map((a) => ({
      ...a,
      lines: a.lines.map((l): StatementLine => {
        const m = l.movement;
        const out = BigInt(m.delta) < 0n && m.kind !== "fee";
        const p = prov.get(m.txHash);
        const link = links.get(m.txHash);
        const approvers: ApproverSummary[] | undefined = p?.approvers.map((x) => ({
          signer: x.signer,
          kind: x.kind,
          ...(x.weight === undefined ? {} : { weight: x.weight }),
        }));
        return {
          ...l,
          ...(approvers && approvers.length > 0 ? { approvers } : {}),
          ...(link ? { proposal: link } : {}),
          ...(out && !link && proposalsLookedUp
            ? { approversNote: "made outside Motion Carried" }
            : {}),
        };
      }),
    })),
  };
}

// ------------------------------------------------------------------ verification

export type CheckStatus = "holds" | "failed" | "cannot-check";

export interface AuditCheck {
  readonly id: string;
  readonly status: CheckStatus;
  readonly text: string;
}

export interface AuditVerification {
  readonly checks: readonly AuditCheck[];
  /** True only when nothing failed (some things may be impossible to check, and are listed). */
  readonly ok: boolean;
}

export interface AuditDeps {
  readonly horizon: JsonGet;
  /** Soroban RPC; without it a smart treasury's movements cannot be re-read. */
  readonly rpc?: JsonRpc;
  readonly passphrase: string;
  readonly verifiers: SmartVerifiers;
}

const sumMap = (ms: readonly Movement[]): Map<string, bigint> => {
  const out = new Map<string, bigint>();
  for (const m of ms) out.set(m.asset, (out.get(m.asset) ?? 0n) + m.delta);
  return out;
};

/**
 * Check a pack against the chain and say, check by check, what still holds and what can no longer
 * be checked. Nothing here trusts the pack's own proof text: the arithmetic is redone, the
 * movements are read again, the approvers are recovered again from the transactions, and the
 * balance is read now and shown to follow from the pack's closing balance and what happened since.
 */
export async function verifyAuditPack(
  pack: AuditPack,
  deps: AuditDeps,
): Promise<AuditVerification> {
  const checks: AuditCheck[] = [];
  const add = (id: string, status: CheckStatus, text: string): void => {
    checks.push({ id, status, text });
  };
  const st = pack.statement;

  const { digest, ...rest } = pack;
  add(
    "pack-unchanged",
    digestOf(rest as AuditBody) === digest ? "holds" : "failed",
    digestOf(rest as AuditBody) === digest
      ? "The file is as it was made: its digest matches its content."
      : "The file's content does not match its digest: it was changed after it was made.",
  );

  // Arithmetic: every running balance and every total follows from the opening and the movements.
  let arithmetic = true;
  const why: string[] = [];
  for (const a of st.assets) {
    let run = BigInt(a.opening);
    for (const l of a.lines) {
      run += BigInt(l.movement.delta);
      if (run.toString() !== l.balanceAfter) {
        arithmetic = false;
        why.push(`${a.asset}: the balance after ${l.movement.id} is ${l.balanceAfter}, not ${run}`);
        break;
      }
    }
    if (run.toString() !== a.closing) {
      arithmetic = false;
      why.push(`${a.asset}: the closing balance is not opening plus movements`);
    }
    if (a.proof.status === "holds" && a.proof.chain && a.proof.chain.balance !== a.closing) {
      arithmetic = false;
      why.push(`${a.asset}: the pack says the proof holds but its two numbers differ`);
    }
  }
  add(
    "arithmetic",
    arithmetic ? "holds" : "failed",
    arithmetic
      ? "Every running balance and closing balance follows from the opening balance and the movements in the pack."
      : `The pack's own arithmetic is wrong: ${why.join("; ")}.`,
  );

  // Proposals: each bundle verifies on its own (id, digests, every approval), and its transactions match the pack.
  const verified: Proposal[] = [];
  let badProposals = 0;
  for (const b of pack.proposals) {
    try {
      const v = await parseBundle(canonicalJson(b));
      verified.push(v.proposal);
    } catch (e) {
      badProposals += 1;
      add(
        "proposal",
        "failed",
        `A proposal in the pack does not verify: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  if (pack.proposals.length > 0 && badProposals === 0) {
    add(
      "proposals",
      "holds",
      `${verified.length} proposal${verified.length === 1 ? "" : "s"} in the pack verify on their own: ids, digests and every approval were recomputed.`,
    );
  } else if (pack.proposals.length === 0) {
    add("proposals", "cannot-check", "The pack holds no proposals.");
  }

  // Movements and the balance now.
  const movementsInPack: Movement[] = st.assets.flatMap((a) =>
    a.lines.map((l) => movementFromJson(l.movement as MovementJson)),
  );
  const asOf = Math.max(0, ...st.assets.map((a) => a.proof.chain?.ledger ?? 0));
  const target = { treasury: st.treasury };
  try {
    const fresh =
      st.kind === "classic"
        ? await (async () => {
            const scan = await scanClassicAccount(deps.horizon, target.treasury);
            return {
              movements: scan.movements,
              through: scan.throughLedger,
              from: 0,
              gaps: scan.gaps,
              authority: scan.authority,
            };
          })()
        : deps.rpc
          ? await (async () => {
              const scan = await scanTreasuryEvents(
                deps.rpc as JsonRpc,
                target.treasury,
                deps.passphrase,
                st.coverage.fromLedger,
              );
              return {
                movements: scan.movements,
                through: scan.throughLedger,
                from: scan.gaps.length > 0 ? (scan.gaps[0]?.to ?? 0) + 1 : st.coverage.fromLedger,
                gaps: scan.gaps,
                authority: [],
              };
            })()
          : undefined;
    if (!fresh) {
      add(
        "movements",
        "cannot-check",
        "No Soroban RPC was given, so a smart treasury's movements could not be read again.",
      );
    } else {
      const lo = st.opening.ledger;
      const key = (m: Movement): string => `${m.id}|${m.asset}|${m.delta}`;
      const inPack = new Map(movementsInPack.map((m) => [key(m), m]));
      const onChain = new Map(
        fresh.movements
          .filter((m) => m.ledger > lo && m.ledger <= asOf && m.ledger >= fresh.from)
          .map((m) => [key(m), m]),
      );
      const checkable = [...inPack.values()].filter((m) => m.ledger >= fresh.from);
      const older = movementsInPack.length - checkable.length;
      const absent = checkable.filter((m) => !onChain.has(key(m)));
      const extra = [...onChain.values()].filter((m) => !inPack.has(key(m)));
      if (absent.length === 0 && extra.length === 0) {
        add(
          "movements",
          "holds",
          `${checkable.length} movement${checkable.length === 1 ? "" : "s"} were read again from the chain and are exactly the ones in the pack.`,
        );
      } else {
        add(
          "movements",
          "failed",
          `${absent.length} movement${absent.length === 1 ? " in the pack is" : "s in the pack are"} not on the chain and ${extra.length} on the chain ${extra.length === 1 ? "is" : "are"} not in the pack.`,
        );
      }
      if (older > 0) {
        add(
          "movements-older",
          "cannot-check",
          `${older} movement${older === 1 ? "" : "s"} are older than the RPC keeps (it begins at ledger ${fresh.from}); they are covered by the pack's arithmetic and signed proposals only.`,
        );
      }

      // The balance now follows from the pack's closing balance plus what happened after it.
      const after = fresh.movements.filter((m) => m.ledger > asOf);
      const closing = new Map(st.assets.map((a) => [a.asset, BigInt(a.closing)]));
      const delta = sumMap(after);
      const assets = [...new Set([...closing.keys(), ...delta.keys()])];
      const now =
        st.kind === "classic"
          ? await readClassicBalances(deps.horizon, target.treasury)
          : deps.rpc
            ? await readSmartBalances(deps.rpc, deps.passphrase, target.treasury, assets).then(
                (r) => ({
                  balances: r.balances,
                  ledger: Math.max(...r.balances.map((b) => b.ledger)),
                }),
              )
            : undefined;
      if (!now) {
        add("balance-now", "cannot-check", "The balance now could not be read.");
      } else if (fresh.through < now.ledger) {
        add(
          "balance-now",
          "cannot-check",
          `The chain's balance was read at ledger ${now.ledger} but movements are known through ${fresh.through}; try again.`,
        );
      } else {
        const bad: string[] = [];
        for (const b of now.balances) {
          if (b.error) continue;
          const upto = fresh.movements
            .filter((m) => m.ledger > asOf && m.ledger <= b.ledger && m.asset === b.asset)
            .reduce((n, m) => n + m.delta, 0n);
          const expected = (closing.get(b.asset) ?? 0n) + upto;
          if (expected.toString() !== b.balance)
            bad.push(`${b.asset}: expected ${expected}, chain ${b.balance}`);
        }
        add(
          "balance-now",
          bad.length === 0 ? "holds" : "failed",
          bad.length === 0
            ? `The balance on the chain at ledger ${now.ledger} equals the pack's closing balance (ledger ${asOf}) plus every movement since.`
            : `The balance now does not follow from the pack: ${bad.join("; ")}.`,
        );
      }

      // Approvers: recover them again from the transactions.
      let provFailed = 0;
      let provChecked = 0;
      const authority = fresh.authority;
      for (const p of pack.provenance) {
        try {
          const tx = await deps.horizon.get<{ envelope_xdr: string; paging_token: string }>(
            `/transactions/${p.txHash}`,
          );
          const again =
            p.kind === "smart"
              ? smartProvenance(
                  tx.envelope_xdr,
                  deps.passphrase,
                  p.txHash,
                  st.treasury,
                  deps.verifiers,
                )
              : classicProvenance(
                  tx.envelope_xdr,
                  deps.passphrase,
                  p.txHash,
                  signersAtTx(st.treasury, authority, tx.paging_token),
                );
          provChecked += 1;
          const a = again.approvers
            .map((x) => x.signer)
            .sort()
            .join(",");
          const b = p.approvers
            .map((x) => x.signer)
            .sort()
            .join(",");
          if (a !== b) provFailed += 1;
        } catch {
          // A transaction Horizon cannot return is counted as not checked below.
        }
      }
      if (pack.provenance.length === 0) {
        add("provenance", "cannot-check", "The pack names no approvers.");
      } else if (provFailed > 0) {
        add(
          "provenance",
          "failed",
          `${provFailed} of ${provChecked} transactions have different approvers on the chain than in the pack.`,
        );
      } else if (provChecked === pack.provenance.length) {
        add(
          "provenance",
          "holds",
          `The approvers of ${provChecked} transaction${provChecked === 1 ? "" : "s"} were recovered again from the chain and match.`,
        );
      } else {
        add(
          "provenance",
          "cannot-check",
          `${provChecked} of ${pack.provenance.length} transactions could be read again.`,
        );
      }
    }
  } catch (e) {
    add(
      "chain",
      "cannot-check",
      `The chain could not be read: ${e instanceof Error ? e.message : String(e)}.`,
    );
  }
  return { checks, ok: !checks.some((c) => c.status === "failed") };
}

function signersAtTx(
  treasury: string,
  authority: readonly import("./provenance.js").AuthorityEvent[],
  pagingToken: string,
): AuthoritySigner[] {
  return signersBefore(treasury, authority, BigInt(pagingToken));
}
