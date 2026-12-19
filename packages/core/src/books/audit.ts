import { sha256 } from "../accounts/digest.js";
import { toHex, utf8 } from "../bytes.js";
import { type ProposalBundle, parseBundle } from "../pool/bundle.js";
import { canonicalJson } from "../proposals/canonical.js";
import {
  type AuthorityEvent,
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
import {
  type ApproverSummary,
  buildStatement,
  type ChainBalance,
  type ProposalLink,
  type Statement,
  type StatementLine,
} from "./statement.js";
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

/**
 * The pack: the body and a digest of the body. The digest only shows that the file is internally
 * consistent (nobody changed a part without the digest). It is not a signature: anyone can make a
 * pack with a matching digest. What a pack proves comes from the checks against the chain.
 */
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

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isUnits = (v: unknown): v is string => isStr(v) && /^-?\d+$/.test(v);

/** The shape every later check reads. A file that is not this shape is refused here, not crashed on later. */
function shapeProblem(p: Record<string, unknown>): string | undefined {
  const st = p.statement;
  if (!isObj(st)) return "it has no statement";
  if (!isStr(st.treasury) || !isStr(st.network) || (st.kind !== "smart" && st.kind !== "classic")) {
    return "its statement does not say which treasury it is for";
  }
  if (!isObj(st.coverage) || !isInt(st.coverage.fromLedger) || !isInt(st.coverage.throughLedger)) {
    return "its coverage is not ledger numbers";
  }
  if (!Array.isArray(st.coverage.gaps)) return "its coverage has no list of gaps";
  if (!isObj(st.opening) || !isInt(st.opening.ledger) || !isObj(st.opening.balances)) {
    return "its opening is malformed";
  }
  if (!Array.isArray(st.assets)) return "it lists no assets";
  for (const a of st.assets) {
    if (!isObj(a) || !isStr(a.asset) || !isUnits(a.opening) || !isUnits(a.closing)) {
      return "an asset in it has no usable balances";
    }
    if (!isObj(a.totals) || !isUnits(a.totals.received) || !isUnits(a.totals.sent)) {
      return `the totals of ${String(a.asset)} are malformed`;
    }
    if (!isObj(a.dust) || !isInt(a.dust.count) || !isUnits(a.dust.total)) {
      return `the dust of ${String(a.asset)} is malformed`;
    }
    if (!isObj(a.proof) || !isStr(a.proof.status))
      return `the proof of ${String(a.asset)} is malformed`;
    if (!Array.isArray(a.lines)) return `${String(a.asset)} has no list of movements`;
    for (const l of a.lines) {
      const m = isObj(l) ? l.movement : undefined;
      if (
        !isObj(l) ||
        !isStr(l.balanceAfter) ||
        !isObj(m) ||
        !isStr(m.id) ||
        !isUnits(m.delta) ||
        !isInt(m.ledger) ||
        !isStr(m.txHash)
      ) {
        return `a movement of ${String(a.asset)} is malformed`;
      }
    }
  }
  if (!Array.isArray(p.provenance)) return "it has no list of approvers";
  if (!Array.isArray(p.proposals)) return "it has no list of proposals";
  return undefined;
}

export function parseAuditPack(text: string): AuditPack {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("This file is not JSON, so it is not an audit pack.");
  }
  if (!isObj(raw) || raw.format !== AUDIT_FORMAT || raw.version !== 1 || !isStr(raw.digest)) {
    throw new Error("This file is not an audit pack this program can read.");
  }
  const problem = shapeProblem(raw);
  if (problem) throw new Error(`This file is not a usable audit pack: ${problem}.`);
  return raw as unknown as AuditPack;
}

export interface ProposalIndex {
  /** Proposals by transaction hash. */
  readonly byTx: ReadonlyMap<string, ProposalLink & { readonly bundle?: ProposalBundle }>;
}

/**
 * Put approvers and proposal links on the statement's lines, by transaction hash. An outgoing
 * movement with no proposal found says only that: no proposal was found in the pool that was asked.
 * It does not say who made the payment or how. The note is only made when the proposals were
 * really looked up, which is why this is a separate step.
 */
export function annotateStatement(
  st: Statement,
  provenance: readonly Provenance[],
  links: ReadonlyMap<string, ProposalLink>,
  /** False when the pool could not be asked: then nothing is claimed about proposals, because nobody looked. */
  proposalsLookedUp = true,
  /** Which pool was asked, so the note says what was searched. */
  poolName = "the pool",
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
            ? { approversNote: `no proposal found in ${poolName}` }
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
  /**
   * False when not one check against the chain held: the chain could not be read, or nothing in the
   * pack could be compared with it. Such a result is not a pass, whatever else holds.
   */
  readonly checkedAgainstChain: boolean;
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

type Add = (id: string, status: CheckStatus, text: string) => void;

/** What reading the treasury's movements again from the chain gave. */
interface Fresh {
  readonly movements: readonly Movement[];
  readonly through: number;
  /** The first ledger the read covers (older movements cannot be compared). */
  readonly from: number;
  readonly authority: readonly AuthorityEvent[];
}

function checkDigest(pack: AuditPack, add: Add): void {
  const { digest, ...rest } = pack;
  const same = digestOf(rest as AuditBody) === digest;
  add(
    "pack-unchanged",
    same ? "holds" : "failed",
    same
      ? "The file is internally consistent: its digest matches its content. This shows no part was changed on its own; it is not a signature, and anyone can make a file that matches its own digest."
      : "The file's content does not match its digest: part of it was changed after it was made.",
  );
}

/** Every running balance and every total follows from the opening and the movements. */
function checkArithmetic(st: Statement, add: Add): void {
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
}

/** Every field of the statement is derived again from the pack's own data and compared. */
function checkRederived(st: Statement, add: Add): void {
  const rebuilt = rebuild(st);
  add(
    "rederived",
    rebuilt === undefined ? "failed" : rebuilt.length === 0 ? "holds" : "failed",
    rebuilt === undefined
      ? "The statement could not be built again from the pack's own movements."
      : rebuilt.length === 0
        ? "Building the statement again from the pack's movements, opening and recorded balances gives the same totals, dust, running balances, proof results and verdict."
        : `Building the statement again gives different results from the pack's: ${rebuilt.slice(0, 6).join("; ")}.`,
  );
}

/** Each proposal bundle verifies on its own: id, digests and every approval are recomputed. */
async function checkProposals(pack: AuditPack, add: Add): Promise<void> {
  let verified = 0;
  let bad = 0;
  for (const b of pack.proposals) {
    try {
      await parseBundle(canonicalJson(b));
      verified += 1;
    } catch (e) {
      bad += 1;
      add(
        "proposal",
        "failed",
        `A proposal in the pack does not verify: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  if (pack.proposals.length === 0) add("proposals", "cannot-check", "The pack holds no proposals.");
  else if (bad === 0) {
    add(
      "proposals",
      "holds",
      `${verified} proposal${verified === 1 ? "" : "s"} in the pack verify on their own: ids, digests and every approval were recomputed.`,
    );
  }
}

/** Read the treasury's movements again; undefined when a smart treasury has no RPC to read from. */
async function readFresh(st: Statement, deps: AuditDeps): Promise<Fresh | undefined> {
  if (st.kind === "classic") {
    const scan = await scanClassicAccount(deps.horizon, st.treasury);
    return {
      movements: scan.movements,
      through: scan.throughLedger,
      from: 0,
      authority: scan.authority,
    };
  }
  if (!deps.rpc) return undefined;
  const scan = await scanTreasuryEvents(
    deps.rpc,
    st.treasury,
    deps.passphrase,
    st.coverage.fromLedger,
  );
  return {
    movements: scan.movements,
    through: scan.throughLedger,
    from: scan.gaps.length > 0 ? (scan.gaps[0]?.to ?? 0) + 1 : st.coverage.fromLedger,
    authority: [],
  };
}

/** The pack's movements are exactly the chain's, for the part of the history the chain still shows. */
function checkMovements(st: Statement, fresh: Fresh, asOf: number, add: Add): void {
  const inPackList: Movement[] = st.assets.flatMap((a) =>
    a.lines.map((l) => movementFromJson(l.movement as MovementJson)),
  );
  const lo = st.opening.ledger;
  const key = (m: Movement): string => `${m.id}|${m.asset}|${m.delta}`;
  const inPack = new Map(inPackList.map((m) => [key(m), m]));
  const onChain = new Map(
    fresh.movements
      .filter((m) => m.ledger > lo && m.ledger <= asOf && m.ledger >= fresh.from)
      .map((m) => [key(m), m]),
  );
  const checkable = [...inPack.values()].filter((m) => m.ledger >= fresh.from);
  const older = inPackList.length - checkable.length;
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
}

/** The balance now follows from the pack's closing balance plus what happened after it. */
async function checkBalanceNow(
  st: Statement,
  fresh: Fresh,
  asOf: number,
  deps: AuditDeps,
  add: Add,
): Promise<void> {
  const closing = new Map(st.assets.map((a) => [a.asset, BigInt(a.closing)]));
  const delta = sumMap(fresh.movements.filter((m) => m.ledger > asOf));
  const assets = [...new Set([...closing.keys(), ...delta.keys()])];
  let now: { balances: readonly ChainBalance[]; ledger: number } | undefined;
  if (st.kind === "classic") now = await readClassicBalances(deps.horizon, st.treasury);
  else if (deps.rpc) {
    const r = await readSmartBalances(deps.rpc, deps.passphrase, st.treasury, assets);
    now = { balances: r.balances, ledger: Math.max(...r.balances.map((b) => b.ledger)) };
  }
  if (!now) {
    add("balance-now", "cannot-check", "The balance now could not be read.");
    return;
  }
  if (fresh.through < now.ledger) {
    add(
      "balance-now",
      "cannot-check",
      `The chain's balance was read at ledger ${now.ledger} but movements are known through ${fresh.through}; try again.`,
    );
    return;
  }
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

/** The approvers are recovered again from the transactions and compared. */
async function checkProvenance(
  pack: AuditPack,
  fresh: Fresh,
  deps: AuditDeps,
  add: Add,
): Promise<void> {
  const st = pack.statement;
  if (pack.provenance.length === 0) {
    add("provenance", "cannot-check", "The pack names no approvers.");
    return;
  }
  let failed = 0;
  let checked = 0;
  for (const p of pack.provenance) {
    try {
      const tx = await deps.horizon.get<{ envelope_xdr: string; paging_token: string }>(
        `/transactions/${p.txHash}`,
      );
      const again =
        p.kind === "smart"
          ? smartProvenance(tx.envelope_xdr, deps.passphrase, p.txHash, st.treasury, deps.verifiers)
          : classicProvenance(
              tx.envelope_xdr,
              deps.passphrase,
              p.txHash,
              signersAtTx(st.treasury, fresh.authority, tx.paging_token),
            );
      checked += 1;
      const names = (xs: readonly { signer: string }[]): string =>
        xs
          .map((x) => x.signer)
          .sort()
          .join(",");
      if (names(again.approvers) !== names(p.approvers)) failed += 1;
    } catch {
      // A transaction Horizon cannot return is counted as not checked below.
    }
  }
  if (failed > 0) {
    add(
      "provenance",
      "failed",
      `${failed} of ${checked} transactions have different approvers on the chain than in the pack.`,
    );
  } else if (checked === pack.provenance.length) {
    add(
      "provenance",
      "holds",
      `The approvers of ${checked} transaction${checked === 1 ? "" : "s"} were recovered again from the chain and match.`,
    );
  } else {
    add(
      "provenance",
      "cannot-check",
      `${checked} of ${pack.provenance.length} transactions could be read again.`,
    );
  }
}

/**
 * Check a pack against the chain and say, check by check, what still holds and what can no longer
 * be checked. Nothing here trusts the pack's own proof text: the arithmetic is redone, the
 * statement is built again from the pack's own data, the movements are read again, the approvers
 * are recovered again from the transactions, and the balance is read now and shown to follow from
 * the pack's closing balance and what happened since.
 */
export async function verifyAuditPack(
  pack: AuditPack,
  deps: AuditDeps,
): Promise<AuditVerification> {
  const checks: AuditCheck[] = [];
  const add: Add = (id, status, text) => {
    checks.push({ id, status, text });
  };
  const st = pack.statement;
  checkDigest(pack, add);
  checkArithmetic(st, add);
  checkRederived(st, add);
  await checkProposals(pack, add);
  const asOf = Math.max(0, ...st.assets.map((a) => a.proof.chain?.ledger ?? 0));
  try {
    const fresh = await readFresh(st, deps);
    if (!fresh) {
      add(
        "movements",
        "cannot-check",
        "No Soroban RPC was given, so a smart treasury's movements could not be read again.",
      );
    } else {
      checkMovements(st, fresh, asOf, add);
      await checkBalanceNow(st, fresh, asOf, deps, add);
      await checkProvenance(pack, fresh, deps, add);
    }
  } catch (e) {
    add(
      "chain",
      "cannot-check",
      `The chain could not be read: ${e instanceof Error ? e.message : String(e)}.`,
    );
  }
  const checkedAgainstChain = checks.some(
    (c) => c.status === "holds" && ["movements", "balance-now", "provenance"].includes(c.id),
  );
  return { checks, ok: !checks.some((c) => c.status === "failed"), checkedAgainstChain };
}

/** Build the statement again from the pack's own data, and list every field that differs. */
function rebuild(st: Statement): string[] | undefined {
  try {
    const movements = st.assets.flatMap((a) =>
      a.lines.map((l) => movementFromJson(l.movement as MovementJson)),
    );
    const chain: ChainBalance[] = st.assets.flatMap((a) => (a.proof.chain ? [a.proof.chain] : []));
    const decimals: Record<string, number> = {};
    const threshold = new Map<string, bigint>();
    for (const a of st.assets) {
      decimals[a.asset] = a.meta.decimals;
      threshold.set(a.asset, BigInt(a.dust.threshold));
    }
    const verified = new Set(
      st.assets
        .filter((a) => a.asset.startsWith("contract:") && a.unverified !== true)
        .map((a) => a.asset.slice(9)),
    );
    const again = buildStatement({
      network: st.network,
      treasury: st.treasury,
      kind: st.kind,
      movements,
      opening: st.opening,
      coverage: st.coverage,
      chain,
      builtAt: st.builtAt,
      decimals,
      verifiedTokens: verified,
      dustAtMost: (asset) => threshold.get(asset) ?? 0n,
    });
    const diffs: string[] = [];
    const byAsset = new Map(again.assets.map((a) => [a.asset, a]));
    for (const a of st.assets) {
      const b = byAsset.get(a.asset);
      if (!b) {
        diffs.push(`${a.asset} is not in the rebuilt statement`);
        continue;
      }
      const same = (name: string, x: unknown, y: unknown): void => {
        if (canonicalJson(x) !== canonicalJson(y)) diffs.push(`${a.asset} ${name}`);
      };
      same("opening", a.opening, b.opening);
      same("closing", a.closing, b.closing);
      same("totals", a.totals, b.totals);
      same(
        "dust",
        { c: a.dust.count, t: a.dust.total, th: a.dust.threshold },
        { c: b.dust.count, t: b.dust.total, th: b.dust.threshold },
      );
      same("proof result", a.proof.status, b.proof.status);
      same(
        "running balances",
        a.lines.map((l) => [l.movement.id, l.balanceAfter, l.dust]),
        b.lines.map((l) => [l.movement.id, l.balanceAfter, l.dust]),
      );
    }
    if (again.assets.length !== st.assets.length) diffs.push("the list of assets");
    if (again.proven !== st.proven)
      diffs.push(`the verdict (proven: ${st.proven}, rebuilt: ${again.proven})`);
    return diffs;
  } catch {
    return undefined;
  }
}

function signersAtTx(
  treasury: string,
  authority: readonly AuthorityEvent[],
  pagingToken: string,
): AuthoritySigner[] {
  return signersBefore(treasury, authority, BigInt(pagingToken));
}
