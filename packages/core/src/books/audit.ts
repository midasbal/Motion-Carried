import type { PasskeyOrigins } from "../accounts/approvals.js";
import { sha256 } from "../accounts/digest.js";
import { toHex, utf8 } from "../bytes.js";
import { type ProposalBundle, parseBundle } from "../pool/bundle.js";
import type { TreasuryState } from "../pool/membership.js";
import { canonicalJson } from "../proposals/canonical.js";
import {
  type Attestation,
  attestationsProblem,
  checkAttestations,
  contentDigest,
} from "./attestation.js";
import { verifyCreation } from "./creation.js";
import { FOLD_LEDGERS } from "./fold.js";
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
  NotFound,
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
import {
  assetMeta,
  type Movement,
  type MovementJson,
  movementFromJson,
  sacContractOf,
} from "./types.js";

export const AUDIT_FORMAT = "motion-carried-audit";

/** The largest audit pack file a program reads: well above any real pack, so a hostile file cannot fill memory. */
export const MAX_AUDIT_PACK_BYTES = 8 * 1024 * 1024;

/** Most assets, movements, approver records and proposals a pack may list before it is refused as not a pack. */
const PACK_CAPS = {
  assets: 200,
  movements: 50_000,
  provenance: 10_000,
  proposals: 10_000,
} as const;

/** What a pack says it cannot establish, written into every pack so nobody has to guess. */
export const AUDIT_LIMITS: readonly string[] = [
  "A pack is a record made at one moment. It shows the chain's balances at the ledger named in it, not at any later or earlier one.",
  "Approvers are read from the transactions: who signed, not who the person is, and not why.",
  "A proposal's number comes from the pool that held it and is not on the chain; its content and approvals are signed and are checked.",
  "An opening that was stated, not shown from the treasury's creation, is not checked: only what happened after it is.",
  "Movements older than the RPC retention window can be re-checked only for classic treasuries (Horizon keeps full history); a smart treasury's older movements, and the creation transaction of an older smart treasury, are checked against the arithmetic and the signed proposals only.",
  "Names and labels shown beside the figures are display text and are not checked against the chain: the code an issuer gave an asset is checked by the asset itself, but a token's own name for itself, a passkey's name, a proposal's label and the pool's running number for a proposal are only what they were when the pack was made.",
  "A token that reports false balances or false events is not caught by a balance proof; only the Stellar Asset Contract assets are identified by their own contract.",
  "Incoming transfers the books folded (many tiny ones from one sender in one day) are checked as a count and a total per asset, sender and day, not one by one: the folding depends on how full the book was when it was read, so the check compares what the folding keeps.",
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
  /** Signers who vouched for this content, outside the digest; see attestation.ts. */
  readonly attestations?: readonly Attestation[];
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
/** A transaction hash: 64 hexadecimal characters. */
const HASH = /^[0-9a-fA-F]{64}$/;

/** What an audit pack holds, said once for the command line and the web app. */
export function describeAuditPack(facts: {
  readonly assets: number;
  readonly proposals: number;
  readonly transactions: number;
  readonly proven: boolean;
}): string {
  const n = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;
  return `${n(facts.assets, "asset")}, ${n(facts.proposals, "proposal")}, ${n(facts.transactions, "transaction")} with approvers. ${facts.proven ? "The statement is proven against the chain." : "The statement is NOT fully proven; the pack says why."}`;
}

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
  let moves = 0;
  for (const a of st.assets) {
    if (!isObj(a) || !isStr(a.asset) || !isUnits(a.opening) || !isUnits(a.closing)) {
      return "an asset in it has no usable balances";
    }
    if (!isObj(a.totals) || !isUnits(a.totals.received) || !isUnits(a.totals.sent)) {
      return `the totals of ${String(a.asset)} are malformed`;
    }
    if (
      !isObj(a.meta) ||
      !isInt(a.meta.decimals) ||
      a.meta.decimals < 0 ||
      a.meta.decimals > 38 ||
      !isStr(a.meta.code)
    ) {
      return `the description of ${String(a.asset)} is malformed`;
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
        !isInt(m.closedAt) ||
        !isStr(m.txHash) ||
        !HASH.test(m.txHash)
      ) {
        return `a movement of ${String(a.asset)} is malformed`;
      }
      moves += 1;
    }
  }
  if (st.assets.length > PACK_CAPS.assets || moves > PACK_CAPS.movements) {
    return "it lists more assets or movements than any real pack does";
  }
  if (!Array.isArray(p.provenance)) return "it has no list of approvers";
  if (!Array.isArray(p.proposals)) return "it has no list of proposals";
  if (p.provenance.length > PACK_CAPS.provenance || p.proposals.length > PACK_CAPS.proposals) {
    return "it lists more approver records or proposals than any real pack does";
  }
  for (const r of p.provenance) {
    if (!isObj(r) || !isStr(r.txHash) || !HASH.test(r.txHash) || !Array.isArray(r.approvers)) {
      return "an approver record is malformed";
    }
  }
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
  const problem = shapeProblem(raw) ?? attestationsProblem(raw.attestations);
  if (problem) throw new Error(`This file is not a usable audit pack: ${problem}.`);
  return raw as unknown as AuditPack;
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
  /** Standing orders the treasury has, by rule id: a payment sent under one is shown as that, not as a payment with no proposal. */
  orderSentences: ReadonlyMap<number, string> = new Map(),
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
        const underOrder =
          out && !link
            ? p?.ruleIds?.map((id) => orderSentences.get(id)).find((x) => x !== undefined)
            : undefined;
        // A payment authorized by a rule with no signers that the treasury no longer holds: a
        // standing order that finished or was cancelled. It has no proposal and needed none.
        const goneRules =
          out && !link && underOrder === undefined && p && p.approvers.length === 0
            ? (p.ruleIds ?? [])
            : [];
        const approvers: ApproverSummary[] | undefined = p?.approvers.map((x) => ({
          signer: x.signer,
          kind: x.kind,
          ...(x.weight === undefined ? {} : { weight: x.weight }),
          ...(x.label === undefined ? {} : { label: x.label }),
        }));
        return {
          ...l,
          ...(approvers && approvers.length > 0 ? { approvers } : {}),
          ...(link ? { proposal: link } : {}),
          ...(underOrder !== undefined
            ? { approversNote: underOrder }
            : goneRules.length > 0
              ? {
                  approversNote: `sent under rule ${goneRules.join(", ")}, which the treasury no longer holds; it had no signers, so no approval was needed (a standing order that finished or was cancelled)`,
                }
              : out && !link && proposalsLookedUp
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
  /** The sites a passkey attestation may have been made on; the product's own by default. */
  readonly passkey?: PasskeyOrigins;
  /** The treasury's signers as they are now, for attestations; without it they cannot be judged. */
  readonly treasuryState?: () => Promise<TreasuryState | undefined>;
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
  /** A classic account's first effect is its own creation. */
  readonly startsAtCreation: boolean;
}

function checkDigest(pack: AuditPack, add: Add): void {
  const same = contentDigest(pack) === pack.digest;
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
      startsAtCreation: scan.startsAtCreation === true,
    };
  }
  if (!deps.rpc) return undefined;
  // Read from the ledger after the opening, whatever coverage the pack claims: the pack's own
  // account of where its history starts is not a place to start checking it from. What the RPC no
  // longer keeps comes back as a gap, and the first ledger it does keep is where the comparison begins.
  const readFrom = Math.max(1, st.opening.ledger + 1);
  const scan = await scanTreasuryEvents(deps.rpc, st.treasury, deps.passphrase, readFrom);
  return {
    movements: scan.movements,
    through: scan.throughLedger,
    from: scan.gaps.length > 0 ? (scan.gaps[0]?.to ?? 0) + 1 : readFrom,
    authority: [],
    startsAtCreation: false,
  };
}

/**
 * The opening is what every later number rests on, so it is checked on its own. An opening at
 * creation must be shown from the chain: a classic account's history has to begin with its
 * creation, and a smart treasury's creation transaction (named in the pack) is read again and must
 * be the deployment of this treasury, closed one ledger after the opening. A stated opening, or one
 * whose creation the network no longer shows, cannot be checked, and is said so.
 */
async function checkOpening(
  st: Statement,
  fresh: Fresh | undefined,
  deps: AuditDeps,
  add: Add,
): Promise<void> {
  const o = st.opening;
  if (o.kind === "unknown") {
    add(
      "opening",
      "cannot-check",
      "The pack's opening balance is not known: the treasury's creation was not shown, so nothing in it is proved from the beginning.",
    );
    return;
  }
  if (o.kind === "stated") {
    add(
      "opening",
      "cannot-check",
      `The opening balances were stated, not shown from the chain (at the end of ledger ${o.ledger}). Nothing before that ledger is checked; what came after it is.`,
    );
    return;
  }
  const empty = Object.keys(o.balances).length === 0;
  if (st.kind === "classic") {
    if (o.ledger !== 0 || !empty || st.coverage.fromLedger !== 1) {
      add(
        "opening",
        "failed",
        `The pack says the account opens at zero at its creation, but its opening is at ledger ${o.ledger}${empty ? "" : " with balances"} and its coverage starts at ledger ${st.coverage.fromLedger}. A classic account's history starts at ledger 1 with nothing in it.`,
      );
    } else if (!fresh) {
      add("opening", "cannot-check", "The account's first effect could not be read.");
    } else if (fresh.startsAtCreation) {
      add(
        "opening",
        "holds",
        "The account's first effect on the chain is its own creation, and the pack opens at zero there.",
      );
    } else {
      add(
        "opening",
        "cannot-check",
        "Horizon no longer shows the beginning of this account's history, so the opening at its creation cannot be checked.",
      );
    }
    return;
  }
  if (!o.creationTx) {
    add(
      "opening",
      "cannot-check",
      "The pack says the treasury opens at zero at its creation but names no creation transaction, so the opening was not shown.",
    );
    return;
  }
  if (!deps.rpc) {
    add(
      "opening",
      "cannot-check",
      "No Soroban RPC was given, so the creation transaction could not be read again.",
    );
    return;
  }
  const created = await verifyCreation(
    { network: { passphrase: deps.passphrase }, horizon: deps.horizon, rpc: deps.rpc },
    "smart",
    st.treasury,
    o.creationTx,
  );
  if (!created.ok) {
    add(
      "opening",
      created.notShown ? "cannot-check" : "failed",
      created.notShown
        ? `The network no longer shows the creation transaction (${o.creationTx.slice(0, 12)}...): a public RPC keeps about seven days. The opening at creation cannot be checked.`
        : `The creation transaction named in the pack does not create this treasury: ${created.message}`,
    );
  } else if (
    o.ledger !== created.ledger - 1 ||
    !empty ||
    st.coverage.fromLedger !== created.ledger
  ) {
    add(
      "opening",
      "failed",
      `The treasury was created in ledger ${created.ledger}, so it opens at zero at the end of ledger ${created.ledger - 1} and its movements start at ledger ${created.ledger}. The pack opens at ledger ${o.ledger}${empty ? "" : " with balances"} and starts at ledger ${st.coverage.fromLedger}.`,
    );
  } else {
    add(
      "opening",
      "holds",
      `The creation transaction was read again from the chain: it created this treasury in ledger ${created.ledger}, and the pack opens at zero just before it.`,
    );
  }
}

/** Every field of a movement that says what happened and to whom, so a changed payee or kind cannot pass. */
const fullKey = (m: Movement): string =>
  [
    m.id,
    m.asset,
    m.delta,
    m.ledger,
    m.closedAt,
    m.kind,
    m.counterparty ?? "",
    m.muxedId ?? "",
    m.txHash,
    m.token ?? "",
  ].join("|");

/** The fields in which a movement of the pack differs from the chain's movement with the same id, named for a reader. */
function differences(pack: Movement, chain: Movement): string[] {
  const fields: [string, string, string][] = [
    ["amount", String(pack.delta), String(chain.delta)],
    ["kind", pack.kind, chain.kind],
    ["counterparty", pack.counterparty ?? "none", chain.counterparty ?? "none"],
    ["muxed id", pack.muxedId ?? "none", chain.muxedId ?? "none"],
    ["ledger", String(pack.ledger), String(chain.ledger)],
    ["closing time", String(pack.closedAt), String(chain.closedAt)],
    ["transaction", pack.txHash, chain.txHash],
    ["token", pack.token ?? "none", chain.token ?? "none"],
  ];
  return fields
    .filter(([, a, b]) => a !== b)
    .map(([name, a, b]) => `${name} is ${a} in the pack and ${b} on the chain`);
}

const incomingTransfer = (m: Movement): boolean => m.kind === "transfer" && m.delta > 0n;
const foldDay = (m: Movement): number => Math.floor(m.ledger / FOLD_LEDGERS);
const shortId = (id: string): string => (id.length > 24 ? `${id.slice(0, 20)}...` : id);

/**
 * Incoming transfers can be folded into one row per asset, sender and day when the book is made
 * (many tiny ones, or a book that is filling). How a read folded depends on how full the book was
 * then, so the check does not try to repeat the folding. It compares what folding keeps exactly: for
 * each group the pack names, the number of transfers and their total, against the same group in the
 * chain's own transfers. A group the pack folded without naming a sender is compared per asset and
 * day. Everything that is not folded is compared field by field.
 */
export function checkFolded(
  folded: readonly Movement[],
  leftover: readonly Movement[],
  fromLedger: number,
): { problems: string[]; leftover: Movement[]; older: number } {
  const problems: string[] = [];
  let older = 0;
  const bySender = new Map<string, { sum: bigint; count: number }>();
  const byDay = new Map<string, { sum: bigint; count: number }>();
  // A day that began before the chain read's first ledger is only partly visible: the pack's row
  // may hold transfers from before it, so its total cannot be compared with what is read now. It is
  // counted with the older ones (a cannot-check, never a pass). Only the transfers of that very
  // sender (or, for a row naming none, that asset) and day are set aside, and what the chain shows
  // of them may not exceed what the pack's row holds: the row cannot hide anything else.
  const partial = new Map<string, { sum: bigint; count: number }>();
  for (const m of folded) {
    if (foldDay(m) * FOLD_LEDGERS < fromLedger) {
      older += 1;
      const key = `${m.asset}|${m.counterparty ?? ""}|${foldDay(m)}`;
      const at = partial.get(key) ?? { sum: 0n, count: 0 };
      partial.set(key, { sum: at.sum + m.delta, count: at.count + (m.folded ?? 1) });
      continue;
    }
    const table = m.counterparty === undefined ? byDay : bySender;
    const key = `${m.asset}|${m.counterparty ?? ""}|${foldDay(m)}`;
    const at = table.get(key) ?? { sum: 0n, count: 0 };
    table.set(key, { sum: at.sum + m.delta, count: at.count + (m.folded ?? 1) });
  }
  const seenOfPartial = new Map<string, { sum: bigint; count: number }>();
  const rest: Movement[] = [];
  const chainSender = new Map<string, { sum: bigint; count: number }>();
  const chainDay = new Map<string, { sum: bigint; count: number }>();
  const add = (t: Map<string, { sum: bigint; count: number }>, k: string, m: Movement): void => {
    const at = t.get(k) ?? { sum: 0n, count: 0 };
    t.set(k, { sum: at.sum + m.delta, count: at.count + (m.folded ?? 1) });
  };
  for (const m of leftover) {
    if (!incomingTransfer(m)) {
      rest.push(m);
      continue;
    }
    const senderKey = `${m.asset}|${m.counterparty ?? ""}|${foldDay(m)}`;
    const dayKey = `${m.asset}||${foldDay(m)}`;
    const setAside = partial.has(senderKey) ? senderKey : partial.has(dayKey) ? dayKey : undefined;
    if (setAside !== undefined) {
      add(seenOfPartial, setAside, m);
      continue;
    }
    if (bySender.has(senderKey)) add(chainSender, senderKey, m);
    else add(chainDay, `${m.asset}||${foldDay(m)}`, m);
  }
  const said = (key: string): string => {
    const [asset, who, day] = key.split("|");
    return `${asset}${who ? ` from ${who}` : ""} on day ${day}`;
  };
  const compare = (
    pack: Map<string, { sum: bigint; count: number }>,
    chain: Map<string, { sum: bigint; count: number }>,
  ): void => {
    for (const [key, p] of pack) {
      const c = chain.get(key) ?? { sum: 0n, count: 0 };
      if (p.sum !== c.sum || p.count !== c.count) {
        problems.push(
          `folded transfers of ${said(key)}: the pack has ${p.count} adding up to ${p.sum} and the chain has ${c.count} adding up to ${c.sum}`,
        );
      }
    }
    for (const [key, c] of chain) {
      if (!pack.has(key)) {
        problems.push(
          `transfers of ${said(key)} are on the chain (${c.count} adding up to ${c.sum}) and not in the pack`,
        );
      }
    }
  };
  compare(bySender, chainSender);
  compare(byDay, chainDay);
  for (const [key, row] of partial) {
    const seen = seenOfPartial.get(key);
    if (seen && (seen.sum > row.sum || seen.count > row.count)) {
      problems.push(
        `transfers of ${said(key)} are on the chain (${seen.count} adding up to ${seen.sum}) in the part of the day that can be read, more than the pack's folded row holds (${row.count} adding up to ${row.sum})`,
      );
    }
  }
  return { problems, leftover: rest, older };
}

/**
 * The pack's movements are the chain's, for the part of the history the chain still shows: every
 * movement that was not folded is compared in every field (who was paid, what kind, which
 * transaction and token as well as the id and amount), and folded incoming transfers are compared
 * as totals per asset, sender and day.
 */
function checkMovements(st: Statement, fresh: Fresh, asOf: number, add: Add): void {
  const inPackList: Movement[] = st.assets.flatMap((a) =>
    a.lines.map((l) => movementFromJson(l.movement as MovementJson)),
  );
  const lo = st.opening.ledger;
  const onChainList = fresh.movements.filter(
    (m) => m.ledger > lo && m.ledger <= asOf && m.ledger >= fresh.from,
  );
  const checkable = inPackList.filter((m) => m.ledger >= fresh.from);
  const older = inPackList.length - checkable.length;
  if (fresh.from > asOf) {
    add(
      "movements",
      "cannot-check",
      `The RPC keeps ledgers from ${fresh.from}, and the pack was made at ledger ${asOf}: none of its movements can be read again.`,
    );
    return;
  }
  // A row that stands for fewer than two transfers is not a fold: it is compared field by field like any
  // other, so a folded count of one cannot be used to have a single payment judged only by its total.
  const isFold = (m: Movement): boolean => m.folded !== undefined && m.folded >= 2;
  const plain = checkable.filter((m) => !isFold(m));
  const foldedRows = checkable.filter(isFold);
  const chainByKey = new Map(onChainList.map((m) => [fullKey(m), m]));
  const chainById = new Map(onChainList.map((m) => [`${m.id}|${m.asset}`, m]));
  const used = new Set<string>();
  const wrong: string[] = [];
  let absent = 0;
  for (const m of plain) {
    const k = fullKey(m);
    if (chainByKey.has(k)) {
      used.add(k);
      continue;
    }
    absent += 1;
    const same = chainById.get(`${m.id}|${m.asset}`);
    if (wrong.length < 3) {
      wrong.push(
        same
          ? `movement ${shortId(m.id)}: ${differences(m, same).join("; ")}`
          : `movement ${shortId(m.id)} is not on the chain`,
      );
    }
  }
  // A chain movement that has the id of a pack movement but differs in a field is already named above.
  const namedAbove = new Set(plain.map((m) => `${m.id}|${m.asset}`));
  const unmatched = onChainList.filter(
    (m) => !used.has(fullKey(m)) && !namedAbove.has(`${m.id}|${m.asset}`),
  );
  const grouped = checkFolded(foldedRows, unmatched, fresh.from);
  const olderFolded = grouped.older;
  const extra = grouped.leftover;
  const compared = plain.length + foldedRows.length - olderFolded + onChainList.length;
  if (compared === 0 && absent === 0 && extra.length === 0 && grouped.problems.length === 0) {
    // Nothing on either side was compared: that is not a match, it is a check that did not happen.
    add(
      "movements",
      "cannot-check",
      `No movement of the pack could be compared with the chain: none lies in the ledgers the RPC still shows (from ${fresh.from}), and the chain shows none there either.`,
    );
  } else if (absent === 0 && extra.length === 0 && grouped.problems.length === 0) {
    add(
      "movements",
      "holds",
      `${checkable.length} movement${checkable.length === 1 ? "" : "s"} were read again from the chain and match the pack in every field (payee, kind, amount, transaction and token)${foldedRows.length > 0 ? `; ${foldedRows.length} folded row${foldedRows.length === 1 ? " matches its" : "s match their"} transfers by count and total per asset, sender and day` : ""}.`,
    );
  } else {
    const parts: string[] = [];
    if (absent > 0) {
      parts.push(
        `${absent} movement${absent === 1 ? " in the pack does" : "s in the pack do"} not match the chain (${wrong.join("; ")})`,
      );
    }
    if (extra.length > 0) {
      parts.push(
        `${extra.length} on the chain ${extra.length === 1 ? "is" : "are"} not in the pack (${extra
          .slice(0, 3)
          .map((m) => shortId(m.id))
          .join(", ")})`,
      );
    }
    if (grouped.problems.length > 0) parts.push(grouped.problems.slice(0, 3).join("; "));
    add("movements", "failed", `${parts.join(". ")}.`);
  }
  const olderAll = older + olderFolded;
  if (olderAll > 0) {
    add(
      "movements-older",
      "cannot-check",
      `${older + olderFolded} movement${older + olderFolded === 1 ? "" : "s"} are older than the RPC keeps (it begins at ledger ${fresh.from}); they are covered by the pack's arithmetic and signed proposals only.`,
    );
  }
}

/** Where a smart treasury's balances were read and the movements those balances rest on. */
interface BalancesNow {
  readonly balances: readonly ChainBalance[];
  readonly ledger: number;
}

async function readBalancesNow(
  st: Statement,
  deps: AuditDeps,
  assets: readonly string[],
): Promise<BalancesNow | undefined> {
  if (st.kind === "classic") return readClassicBalances(deps.horizon, st.treasury);
  if (!deps.rpc) return undefined;
  const r = await readSmartBalances(deps.rpc, deps.passphrase, st.treasury, assets);
  return { balances: r.balances, ledger: Math.max(...r.balances.map((b) => b.ledger)) };
}

/**
 * The balance now follows from the pack's closing balance plus what happened after it. The
 * balances are read at one ledger and the movements at another, a moment apart, and the chain moves
 * in between: when the movements end before the balances' ledger, the movements are read again
 * once, after the balances, so they cover their ledger.
 */
async function checkBalanceNow(
  st: Statement,
  first: Fresh,
  asOf: number,
  deps: AuditDeps,
  add: Add,
): Promise<void> {
  let fresh = first;
  const closing = new Map(st.assets.map((a) => [a.asset, BigInt(a.closing)]));
  const assetsOf = (f: Fresh): string[] => [
    ...new Set([...closing.keys(), ...sumMap(f.movements.filter((m) => m.ledger > asOf)).keys()]),
  ];
  const tooOld = (f: Fresh): boolean => f.from > asOf + 1;
  if (tooOld(fresh)) {
    add(
      "balance-now",
      "cannot-check",
      `The RPC keeps ledgers from ${fresh.from} and the pack was made at ledger ${asOf}: what moved in ledgers ${asOf + 1} to ${fresh.from - 1} cannot be seen, so the balance now cannot be compared with the pack's.`,
    );
    return;
  }
  const now = await readBalancesNow(st, deps, assetsOf(fresh));
  if (!now) {
    add("balance-now", "cannot-check", "The balance now could not be read.");
    return;
  }
  if (fresh.through < now.ledger) {
    // The chain moved on between the two reads. The balances are kept and the movements are read
    // again now, which starts after the balances' ledger and so ends at or past it.
    const again = await readFresh(st, deps);
    if (again && !tooOld(again)) fresh = again;
  }
  if (fresh.through < now.ledger) {
    add(
      "balance-now",
      "cannot-check",
      `The chain's balance was read at ledger ${now.ledger} but movements are known through ${fresh.through}, even after reading them again; the node answering is behind. Run the check again.`,
    );
    return;
  }
  const delta = sumMap(fresh.movements.filter((m) => m.ledger > asOf));
  const assets = [...new Set([...closing.keys(), ...delta.keys()])];
  const bad: string[] = [];
  const skipped: string[] = [];
  let compared = 0;
  for (const b of now.balances) {
    if (b.error) {
      skipped.push(b.asset);
      continue;
    }
    compared += 1;
    const upto = fresh.movements
      .filter((m) => m.ledger > asOf && m.ledger <= b.ledger && m.asset === b.asset)
      .reduce((n, m) => n + m.delta, 0n);
    const expected = (closing.get(b.asset) ?? 0n) + upto;
    if (expected.toString() !== b.balance)
      bad.push(`${b.asset}: expected ${expected}, chain ${b.balance}`);
  }
  // A classic account lists only what it holds: an asset the pack knows that the chain no longer lists
  // is a balance of zero there, and the pack's closing plus what moved since has to say zero too.
  if (st.kind === "classic") {
    const listed = new Set(now.balances.map((b) => b.asset));
    for (const asset of assets) {
      if (listed.has(asset)) continue;
      compared += 1;
      const upto = fresh.movements
        .filter((m) => m.ledger > asOf && m.ledger <= now.ledger && m.asset === asset)
        .reduce((n, m) => n + m.delta, 0n);
      const expected = (closing.get(asset) ?? 0n) + upto;
      if (expected !== 0n) bad.push(`${asset}: expected ${expected}, chain 0 (not listed)`);
    }
  }
  // Only assets that were really compared count. One that could not be read is named, and a check in
  // which nothing was compared is not a pass.
  const status: CheckStatus =
    bad.length > 0 ? "failed" : skipped.length > 0 || compared === 0 ? "cannot-check" : "holds";
  add(
    "balance-now",
    status,
    bad.length > 0
      ? `The balance now does not follow from the pack: ${bad.join("; ")}.`
      : compared === 0
        ? "No balance could be read from the chain, so the balance now was not compared with the pack."
        : skipped.length > 0
          ? `${compared} balance${compared === 1 ? "" : "s"} on the chain at ledger ${now.ledger} equal the pack's closing balance (ledger ${asOf}) plus every movement since; ${skipped.length} could not be read and were not compared (${skipped.join(", ")}).`
          : `The balance on the chain at ledger ${now.ledger} equals the pack's closing balance (ledger ${asOf}) plus every movement since${compared === 1 ? "" : `, for each of ${compared} assets`}.`,
  );
}

const outgoing = (l: StatementLine): boolean =>
  BigInt(l.movement.delta) < 0n && l.movement.kind !== "fee";

/** The approvers a line shows, as one comparable text: who, how they were recognised, with what weight. */
const approversText = (xs: readonly ApproverSummary[] | undefined): string =>
  canonicalJson(
    [...(xs ?? [])]
      .map((x) => ({
        signer: x.signer,
        kind: x.kind,
        weight: x.weight ?? null,
        label: x.label ?? null,
      }))
      .sort((a, b) => (a.signer < b.signer ? -1 : a.signer > b.signer ? 1 : 0)),
  );

/**
 * Who approved each outgoing payment. Every outgoing transaction of the statement needs an
 * approver record in the pack; each record is recovered again from the transaction on the chain,
 * and the approvers shown on each line must be the ones in its record. A transaction with no record
 * is said so, never counted as checked.
 */
async function checkApprovers(
  pack: AuditPack,
  fresh: Fresh,
  deps: AuditDeps,
  add: Add,
): Promise<void> {
  const st = pack.statement;
  const lines = st.assets.flatMap((a) => a.lines).filter(outgoing);
  const hashes = [...new Set(lines.map((l) => l.movement.txHash))];
  if (hashes.length === 0 && pack.provenance.length === 0) {
    add(
      "no-outgoing",
      "holds",
      "The statement has no outgoing transactions, so there are no approvers to check.",
    );
    return;
  }
  const record = new Map(pack.provenance.map((p) => [p.txHash, p]));
  const names = (xs: readonly { signer: string }[]): string =>
    xs
      .map((x) => x.signer)
      .sort()
      .join(",");
  let changed = 0;
  let recovered = 0;
  for (const p of pack.provenance) {
    try {
      const tx = await deps.horizon.get<{ envelope_xdr: string; paging_token: string }>(
        `/transactions/${p.txHash}`,
      );
      // The way approvers are recovered follows from the kind of treasury the statement is for, never
      // from the kind the pack's record claims for itself.
      const again =
        st.kind === "smart"
          ? smartProvenance(tx.envelope_xdr, deps.passphrase, p.txHash, st.treasury, deps.verifiers)
          : classicProvenance(
              tx.envelope_xdr,
              deps.passphrase,
              p.txHash,
              signersAtTx(st.treasury, fresh.authority, tx.paging_token),
            );
      recovered += 1;
      if (
        again.kind !== p.kind ||
        approversText(again.approvers) !== approversText(p.approvers) ||
        names(again.approvers) !== names(p.approvers)
      ) {
        changed += 1;
      }
    } catch {
      // A transaction that cannot be read is counted as not read again, below.
    }
  }
  const unrecorded = hashes.filter((h) => !record.has(h));
  // A line must show the approvers of its own record; with no record it can show none.
  // Every line counts, fees and incoming ones too: any approver shown must come from the record.
  const shownWrong = new Set(
    st.assets
      .flatMap((a) => a.lines)
      .filter(
        (l) =>
          approversText(l.approvers) !== approversText(record.get(l.movement.txHash)?.approvers),
      )
      .map((l) => l.movement.txHash),
  );
  if (changed > 0 || shownWrong.size > 0) {
    const parts: string[] = [];
    if (changed > 0) {
      parts.push(
        `${changed} of ${pack.provenance.length} recorded transactions have different approvers on the chain than in the pack`,
      );
    }
    if (shownWrong.size > 0) {
      parts.push(
        `${shownWrong.size} transaction${shownWrong.size === 1 ? "" : "s"} show approvers on the statement that are not the ones in the pack's own record`,
      );
    }
    add("approvers", "failed", `${parts.join("; ")}.`);
    return;
  }
  if (unrecorded.length > 0) {
    add(
      "approvers",
      "cannot-check",
      `${unrecorded.length} outgoing transaction${unrecorded.length === 1 ? " has" : "s have"} no approver record in the pack, so who approved ${unrecorded.length === 1 ? "it" : "them"} cannot be checked.`,
    );
    return;
  }
  if (recovered < pack.provenance.length) {
    add(
      "approvers",
      "cannot-check",
      `${recovered} of ${pack.provenance.length} recorded transactions could be read again.`,
    );
    return;
  }
  add(
    "approvers",
    "holds",
    `The approvers of ${recovered} transaction${recovered === 1 ? "" : "s"} were recovered again from the chain, match the pack's record, and are the ones shown on the statement.`,
  );
}

/**
 * Every line that names a proposal names one that is in the pack, for this treasury, and that
 * proposal's executed transaction is the line's own transaction (for a classic treasury, or the
 * transaction a fee bump wrapped).
 */
export async function checkLinks(
  pack: AuditPack,
  deps: AuditDeps,
  add: (id: string, status: CheckStatus, text: string) => void,
): Promise<void> {
  const st = pack.statement;
  const linked = st.assets.flatMap((a) => a.lines).filter((l) => l.proposal);
  if (linked.length === 0) return;
  const bundles = new Map(pack.proposals.map((b) => [b.proposal.id, b.proposal]));
  const hashesOf = (id: string): Set<string> =>
    new Set((bundles.get(id)?.chunks ?? []).flatMap((c) => (c.txHash ? [c.txHash] : [])));
  let wrong = 0;
  let unread = 0;
  for (const l of linked) {
    const id = l.proposal?.id ?? "";
    const p = bundles.get(id);
    if (!p || p.treasury !== st.treasury || p.network !== st.network) {
      wrong += 1;
      continue;
    }
    const hashes = hashesOf(id);
    if (hashes.has(l.movement.txHash)) continue;
    if (st.kind !== "classic") {
      wrong += 1;
      continue;
    }
    // A classic payout sent inside a fee bump is on the chain under the wrapper's hash.
    try {
      const tx = await deps.horizon.get<{ inner_transaction?: { hash?: string } }>(
        `/transactions/${l.movement.txHash}`,
      );
      if (!tx.inner_transaction?.hash || !hashes.has(tx.inner_transaction.hash)) wrong += 1;
    } catch (e) {
      if (e instanceof NotFound) wrong += 1;
      else unread += 1;
    }
  }
  if (wrong > 0) {
    add(
      "links",
      "failed",
      `${wrong} line${wrong === 1 ? "" : "s"} name${wrong === 1 ? "s" : ""} a proposal that is not in the pack, is for another treasury, or did not execute that transaction.`,
    );
  } else if (unread > 0) {
    add(
      "links",
      "cannot-check",
      `${unread} line${unread === 1 ? "" : "s"} could not be matched to a proposal's transaction: the transaction could not be read.`,
    );
  } else {
    // A transaction that made a payout also paid its network fee, and the books list the fee as a
    // line of its own that names the same proposal: both are counted, and each is named as what it is.
    // A payout is the word for what a proposal pays: a line of the statement does not say whether the
    // operation was a payment or an account creation that funds a new account, and either is a payout.
    const fees = linked.filter((l) => l.movement.kind === "fee").length;
    const payouts = linked.length - fees;
    const what = [
      ...(payouts > 0 ? [`${payouts} payout${payouts === 1 ? "" : "s"}`] : []),
      ...(fees > 0 ? [`${fees} network fee${fees === 1 ? "" : "s"}`] : []),
    ].join(" and ");
    add(
      "links",
      "holds",
      `${what} ${linked.length === 1 ? "links" : "link"} to a proposal in the pack whose executed transaction is the one that ${linked.length === 1 ? "made it" : "made them"}.`,
    );
  }
}

/**
 * What each asset is called and how its amounts are scaled comes from the asset itself, never from
 * the pack: the native asset and every classic asset have seven decimals, a token contract that is
 * the Stellar Asset Contract of an asset in the pack has seven, and any other token is asked for its
 * own `decimals`. A token that cannot be asked is said so, not passed.
 */
async function checkAssetMeta(st: Statement, deps: AuditDeps, add: Add): Promise<void> {
  const wrong: string[] = [];
  const unread: string[] = [];
  let checked = 0;
  const sacs = new Set(
    st.assets.flatMap((a) =>
      a.asset.startsWith("contract:") ? [] : [sacContractOf(a.asset, deps.passphrase)],
    ),
  );
  for (const a of st.assets) {
    const want = assetMeta(a.asset);
    const same = (field: "code" | "issuer" | "contract"): boolean =>
      (a.meta[field] ?? "") === (want[field] ?? "");
    if (!same("code") || !same("issuer") || !same("contract")) {
      wrong.push(`${a.asset}: its name or contract is not the one the asset itself gives`);
      continue;
    }
    if (!a.asset.startsWith("contract:")) {
      checked += 1;
      if (a.meta.decimals !== want.decimals) {
        wrong.push(
          `${a.asset}: ${a.meta.decimals} decimals in the pack, ${want.decimals} on the network`,
        );
      }
      continue;
    }
    const contract = a.asset.slice("contract:".length);
    let decimals: number | undefined = sacs.has(contract) ? 7 : undefined;
    if (decimals === undefined && deps.rpc) {
      decimals = (await readSmartBalances(deps.rpc, deps.passphrase, st.treasury, [a.asset]))
        .decimals[a.asset];
    }
    if (decimals === undefined) {
      unread.push(contract);
      continue;
    }
    checked += 1;
    if (a.meta.decimals !== decimals) {
      wrong.push(
        `${a.asset}: ${a.meta.decimals} decimals in the pack, ${decimals} read from the token`,
      );
    }
  }
  if (wrong.length > 0) {
    add(
      "asset-meta",
      "failed",
      `An asset is described differently from what it is: ${wrong.join("; ")}.`,
    );
  } else if (unread.length > 0) {
    add(
      "asset-meta",
      "cannot-check",
      `${unread.length} token${unread.length === 1 ? "" : "s"} could not be asked for ${unread.length === 1 ? "its" : "their"} decimals (${unread.join(", ")}), so the scale of ${unread.length === 1 ? "its" : "their"} amounts is the pack's word.`,
    );
  } else {
    add(
      "asset-meta",
      "holds",
      `The name and scale of ${checked} asset${checked === 1 ? "" : "s"} are the ones the assets themselves give, not the pack's word.`,
    );
  }
}

/** Checks that need the chain and say something about it when they hold. */
const CHAIN_CHECKS: readonly string[] = [
  "opening",
  "movements",
  "balance-now",
  "approvers",
  "links",
];

/**
 * Check a pack against the chain and say, check by check, what still holds and what can no longer
 * be checked. Nothing here trusts the pack's own proof text: the arithmetic is redone, the
 * statement is built again from the pack's own data, the opening is shown from the creation, the
 * movements are read again, the approvers are recovered again from the transactions and compared
 * with every line, and the balance is read now and shown to follow from the pack's closing balance
 * and what happened since.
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
  // A file made to break a check is a failed check, not a crash: each step answers for itself.
  const guarded = (id: string, step: () => void): void => {
    try {
      step();
    } catch (e) {
      add(
        id,
        "failed",
        `The pack could not be checked: ${e instanceof Error ? e.message : String(e)}.`,
      );
    }
  };
  guarded("pack-unchanged", () => checkDigest(pack, add));
  guarded("arithmetic", () => checkArithmetic(st, add));
  guarded("rederived", () => checkRederived(st, add));
  try {
    await checkProposals(pack, add);
  } catch (e) {
    add(
      "proposals",
      "failed",
      `The proposals could not be checked: ${e instanceof Error ? e.message : String(e)}.`,
    );
  }
  try {
    await checkAssetMeta(st, deps, add);
  } catch (e) {
    add(
      "asset-meta",
      "cannot-check",
      `The assets could not be asked about: ${e instanceof Error ? e.message : String(e)}.`,
    );
  }
  // The ledger each asset's lines are read up to is the one the statement builder uses: the
  // per-asset chain proof when it holds one, otherwise the coverage the pack states. A pack that
  // strips the proof must not be judged as if it had been made at ledger 0, and a line the pack holds
  // beyond that ledger is read against the chain as well, so a line the chain cannot show is a
  // failure and never an excuse to skip the comparison.
  const asOf = Math.max(
    0,
    st.coverage.throughLedger,
    ...st.assets.map((a) => (a.proof.chain && !a.proof.chain.error ? a.proof.chain.ledger : 0)),
    ...st.assets.flatMap((a) => a.lines.map((l) => Number(l.movement.ledger) || 0)),
  );
  try {
    const fresh = await readFresh(st, deps);
    await checkOpening(st, fresh, deps, add);
    if (!fresh) {
      add(
        "movements",
        "cannot-check",
        "No Soroban RPC was given, so a smart treasury's movements could not be read again.",
      );
    } else {
      checkMovements(st, fresh, asOf, add);
      await checkBalanceNow(st, fresh, asOf, deps, add);
      await checkApprovers(pack, fresh, deps, add);
    }
    await checkLinks(pack, deps, add);
  } catch (e) {
    add(
      "chain",
      "cannot-check",
      `The chain could not be read: ${e instanceof Error ? e.message : String(e)}.`,
    );
  }
  await checkAttestations(pack, deps, add);
  const checkedAgainstChain = checks.some(
    (c) => c.status === "holds" && CHAIN_CHECKS.includes(c.id),
  );
  return { checks, ok: !checks.some((c) => c.status === "failed"), checkedAgainstChain };
}

/**
 * One plain sentence for the end of a verification: what the result means. A pack with checks that
 * could not be made is never described as simply fine, and one whose opening was not shown says
 * that what came before the opening is not established.
 */
export function verificationSummary(v: AuditVerification): string {
  if (!v.ok) return "Something failed: do not rely on this pack.";
  const cannot = v.checks.filter((c) => c.status === "cannot-check");
  if (!v.checkedAgainstChain) {
    return "Nothing failed, but nothing could be compared with the chain, so this pack is neither confirmed nor refuted.";
  }
  if (cannot.length === 0) return "Nothing failed, and every check could be made.";
  const opening = cannot.some((c) => c.id === "opening")
    ? " The opening was not shown from the chain, so what happened before it is not established."
    : "";
  return `Nothing failed. ${cannot.length} check${cannot.length === 1 ? "" : "s"} could not be made (marked CANNOT CHECK) and ${cannot.length === 1 ? "is" : "are"} not covered by this verification.${opening}`;
}

/** Build the statement again from the pack's own data, and list every field that differs. */
function rebuild(st: Statement): string[] | undefined {
  try {
    const movements = st.assets.flatMap((a) =>
      a.lines.map((l) => movementFromJson(l.movement as MovementJson)),
    );
    const chain: ChainBalance[] = st.assets.flatMap((a) => (a.proof.chain ? [a.proof.chain] : []));
    const decimals: Record<string, number> = {};
    for (const a of st.assets) {
      // An asset that is not a token contract has the scale the network gives it, whatever the pack says;
      // a token contract's own scale is read from the token and compared in its own check.
      decimals[a.asset] = a.asset.startsWith("contract:")
        ? a.meta.decimals
        : assetMeta(a.asset).decimals;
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
      // The dust line is the product's own rule for the asset's scale, never the pack's word: a
      // pack that names a huge line would relabel large incoming transfers as dust.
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
        { c: a.dust.count, t: a.dust.total, th: a.dust.threshold, who: a.dust.senders },
        { c: b.dust.count, t: b.dust.total, th: b.dust.threshold, who: b.dust.senders },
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
