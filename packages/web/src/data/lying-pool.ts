import {
  formatUnits,
  independentDisagreement,
  isClassicChunk,
  isSmartChunk,
  NATIVE_UNITS,
  PoolClient,
  type PoolProposal,
  type Proposal,
  parseAccountEntry,
  plain,
  readTokenUnits,
  summarizeContexts,
  TESTNET_READ_SOURCE,
  type UnitFormat,
} from "@motion-carried/core";
import { Address, Asset, nativeToScVal, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import type { IndependentResult } from "./independent.js";
import { failureText } from "./text.js";

/**
 * "Watch this device refuse a lying pool": a copy of the answer the page already holds, with one
 * thing changed, is put through the page's own path for a pool's answer (a `PoolClient` that runs
 * `verifyPoolProposal`, which recomputes the id, every digest and every payload from the raw
 * data) and through the independent check in this browser. The copy exists only in memory here: it
 * is served to a client whose transport is a function in this module that never touches the
 * network, it is never stored, and nothing in this file imports the code that approves, executes,
 * posts or sends. The two sentences a person reads come from the real check, word for word.
 */

export type Lie = "payee" | "amount" | "digest";

export const LIES: readonly Lie[] = ["payee", "amount", "digest"];

/** An amount that was changed: the token it is in (or the asset's code) and both values in base units. */
interface AmountChange {
  /** The token contract of a smart transfer; absent for a classic payment. */
  readonly token?: string;
  /** The code of a classic payment's asset ("XLM" for the native one), whose amounts have seven decimals. */
  readonly asset?: string;
  readonly was: bigint;
  readonly now: bigint;
}

/** A change made to the copy, and what it changed. */
interface Change {
  readonly lie: Lie;
  /** The chunk it was made in, from 1. */
  readonly chunk: number;
  /** What was changed, as a noun phrase: "the payee in the signed authorization". */
  readonly field: string;
  readonly was: string;
  readonly now: string;
  /** Set for a changed amount, so it can be shown in the token's own units next to base units. */
  readonly amount?: AmountChange;
  /** The copy of the pool's answer, changed. */
  readonly answer: PoolProposal;
}

export type Offer =
  | { readonly lie: Lie; readonly available: true; readonly label: string }
  | { readonly lie: Lie; readonly available: false; readonly label: string; readonly why: string };

const LABELS: Record<Lie, string> = {
  payee: "Change the payee",
  amount: "Change the amount",
  digest: "Change the digest a signer would sign",
};

// ---------------------------------------------------------------- finding what to change

/** The same address but for its last byte: it reads like the original and is not it. */
function lookalike(address: string): string | undefined {
  const flipped = (raw: Uint8Array): Uint8Array => {
    const copy = new Uint8Array(raw);
    copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 1;
    return copy;
  };
  if (StrKey.isValidEd25519PublicKey(address)) {
    return StrKey.encodeEd25519PublicKey(flipped(StrKey.decodeEd25519PublicKey(address)));
  }
  if (StrKey.isValidContract(address)) {
    return StrKey.encodeContract(flipped(StrKey.decodeContract(address)));
  }
  return undefined;
}

const hexOf = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** What an edit of one value of an authorization reports about what it did. */
interface Edited {
  readonly value: xdr.ScVal;
  readonly kind: "address" | "key" | "rule" | "amount";
  readonly was: string;
  readonly now: string;
  readonly amount?: AmountChange;
}

type Edit = (v: xdr.ScVal) => Edited | undefined;

/** The first value, depth first, that `edit` changes; the value with it put in, and what was done. */
function editFirst(v: xdr.ScVal, edit: Edit): Edited | undefined {
  const here = edit(v);
  if (here) return here;
  if (v.type === "scvVec" && v.vec) {
    for (let i = 0; i < v.vec.length; i++) {
      const inner = editFirst(v.vec[i] as xdr.ScVal, edit);
      if (inner) {
        const items = [...v.vec];
        items[i] = inner.value;
        return { ...inner, value: xdr.ScVal.scvVec(items) };
      }
    }
  }
  if (v.type === "scvMap" && v.map) {
    for (let i = 0; i < v.map.length; i++) {
      const entry = v.map[i] as xdr.ScMapEntry;
      const inner = editFirst(entry.val, edit);
      if (inner) {
        const entries = [...v.map];
        entries[i] = new xdr.ScMapEntry({ key: entry.key, val: inner.value });
        return { ...inner, value: xdr.ScVal.scvMap(entries) };
      }
    }
  }
  return undefined;
}

const addressEdit =
  (not: readonly string[]): Edit =>
  (v) => {
    if (v.type !== "scvAddress") return undefined;
    const was = Address.fromScAddress(v.address).toString();
    if (not.includes(was)) return undefined;
    const now = lookalike(was);
    return now === undefined
      ? undefined
      : { value: new Address(now).toScVal(), kind: "address", was, now };
  };

const keyEdit: Edit = (v) => {
  if (v.type !== "scvBytes") return undefined;
  const raw = (v.bytes as unknown as { value: Uint8Array }).value;
  if (raw.length === 0) return undefined;
  const copy = new Uint8Array(raw);
  copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 1;
  return { value: xdr.ScVal.scvBytes(copy), kind: "key", was: hexOf(raw), now: hexOf(copy) };
};

const ruleEdit: Edit = (v) =>
  v.type === "scvU32"
    ? {
        value: xdr.ScVal.scvU32(v.u32 + 1),
        kind: "rule",
        was: String(v.u32),
        now: String(v.u32 + 1),
      }
    : undefined;

const amountEdit: Edit = (v) => {
  if (v.type !== "scvI128" && v.type !== "scvU128") return undefined;
  const was = scValToNative(v) as bigint;
  const now = was === 0n ? 1n : was * 10n;
  return {
    value: nativeToScVal(now, { type: v.type === "scvI128" ? "i128" : "u128" }),
    kind: "amount",
    was: `${was} base units`,
    now: `${now} base units`,
    // The token is the contract the transfer is a call on, put in by `editEntry`.
    amount: { was, now },
  };
};

/** The first of these edits that finds something, over every value of every call the entry authorizes. */
function editEntry(
  entry: xdr.SorobanAuthorizationEntry,
  edits: readonly Edit[],
): (Edited & { readonly fn: string; readonly contract: string }) | undefined {
  const contexts = summarizeContexts(entry);
  for (const edit of edits) {
    for (const ctx of contexts) {
      for (let i = 0; i < ctx.args.length; i++) {
        const done = editFirst(ctx.args[i] as xdr.ScVal, edit);
        if (done) {
          // The arguments of the context are the entry's own: putting the new value in changes the entry.
          (ctx.args as xdr.ScVal[])[i] = done.value;
          return { ...done, fn: ctx.function, contract: ctx.contract };
        }
      }
    }
  }
  return undefined;
}

const NAMES: Record<Edited["kind"], string> = {
  address: "an address in the signed authorization",
  key: "a signer's key in the signed authorization",
  rule: "a rule number in the signed authorization",
  amount: "an amount in the signed authorization",
};

function alterSmart(
  signable: Record<string, unknown> & { account: string },
  lie: "payee" | "amount",
  treasury: string,
): Pick<Change, "field" | "was" | "now" | "amount"> | undefined {
  const entry = parseAccountEntry(signable as never);
  const edits: Edit[] =
    lie === "amount"
      ? [amountEdit]
      : [addressEdit([signable.account, treasury]), keyEdit, ruleEdit];
  const done = editEntry(entry, edits);
  if (!done) return undefined;
  signable.accountEntry = entry.toXDR("base64");
  const payee = lie === "payee" && done.kind === "address" && done.fn === "transfer";
  return {
    field: payee ? "the payee in the signed authorization" : `${NAMES[done.kind]} (${done.fn})`,
    was: done.was,
    now: done.now,
    ...(done.amount ? { amount: { ...done.amount, token: done.contract } } : {}),
  };
}

/** The ed25519 key of a source or destination that is a plain key, or undefined for the rest. */
type KeyHolder = { type: string; ed25519?: Uint8Array | { value: Uint8Array } };

function flipKey(holder: KeyHolder): { was: string; now: string } | undefined {
  const given = holder.ed25519;
  const raw = given instanceof Uint8Array ? given : given?.value;
  if (raw === undefined || raw.length !== 32) return undefined;
  const was = StrKey.encodeEd25519PublicKey(raw);
  const copy = new Uint8Array(raw);
  copy[31] = (copy[31] ?? 0) ^ 1;
  if (given instanceof Uint8Array) holder.ed25519 = copy;
  else (given as { value: Uint8Array }).value = copy;
  return { was, now: StrKey.encodeEd25519PublicKey(copy) };
}

/** The code of a payment's asset, or undefined when it cannot be read; the native asset is XLM. */
function assetCode(asset: unknown): string | undefined {
  try {
    const read = Asset.fromOperation(asset as xdr.Asset);
    return read.isNative() ? "XLM" : read.getCode();
  } catch {
    return undefined;
  }
}

function alterClassic(
  signable: Record<string, unknown>,
  lie: "payee" | "amount",
): Pick<Change, "field" | "was" | "now" | "amount"> | undefined {
  const envelope = xdr.TransactionEnvelope.fromXDR(String(signable.txXdr), "base64");
  if (envelope.type !== "envelopeTypeTx") return undefined;
  for (const op of envelope.v1.tx.operations) {
    // biome-ignore lint/suspicious/noExplicitAny: the operation arms are read by name below
    const body = op.body as any;
    if (lie === "amount") {
      const holder =
        body.type === "payment"
          ? body.paymentOp
          : body.type === "pathPaymentStrictReceive"
            ? body.pathPaymentStrictReceiveOp
            : undefined;
      const key = body.type === "payment" ? "amount" : "destAmount";
      if (holder && typeof holder[key] === "bigint") {
        const was = holder[key] as bigint;
        holder[key] = was === 0n ? 1n : was * 10n;
        signable.txXdr = envelope.toXDR("base64");
        return {
          field: "an amount in the signed transaction",
          was: `${was} stroops`,
          now: `${holder[key]} stroops`,
          amount: {
            asset: assetCode(holder[key === "amount" ? "asset" : "destAsset"]),
            was,
            now: holder[key] as bigint,
          },
        };
      }
      continue;
    }
    const target: KeyHolder | undefined =
      body.type === "payment"
        ? body.paymentOp.destination
        : body.type === "createAccount"
          ? body.createAccountOp.destination
          : body.type === "accountMerge"
            ? body.destination
            : body.type === "setOptions"
              ? body.setOptionsOp.signer?.key
              : undefined;
    const done = target ? flipKey(target) : undefined;
    if (done) {
      signable.txXdr = envelope.toXDR("base64");
      return {
        field:
          body.type === "setOptions"
            ? "the signer key in the signed transaction"
            : "the payee in the signed transaction",
        ...done,
      };
    }
  }
  return undefined;
}

/** The last hex digit changed to another one. */
const otherDigit = (hex: string): string => `${hex.slice(0, -1)}${hex.endsWith("0") ? "1" : "0"}`;

/** Why a change cannot be made to this proposal, in a sentence. */
const NONE: Record<Lie, string> = {
  payee:
    "This proposal holds no address, signer key or rule number the copy could change in the signed bytes.",
  amount: "This proposal holds no amount in its signed bytes.",
  digest: "This proposal has nothing a signer would sign that the copy could change.",
};

/**
 * The copy of the answer the page holds with one thing changed, or why that cannot be done to this
 * proposal. The pool's answer is never touched: the copy is made first and only the copy is changed.
 */
export function alterAnswer(
  held: PoolProposal,
  lie: Lie,
): Change | { readonly lie: Lie; readonly why: string } {
  const answer = structuredClone(held) as PoolProposal & { proposal: Proposal };
  const p = answer.proposal;
  for (const chunk of p.chunks) {
    const signable = chunk.signable as unknown as Record<string, unknown> & { account: string };
    let made: Pick<Change, "field" | "was" | "now" | "amount"> | undefined;
    if (lie === "digest") {
      if (isSmartChunk(chunk.signable)) {
        const was = String(signable.digest);
        signable.digest = otherDigit(was);
        made = {
          field: "the digest every signer approves, as the pool states it",
          was,
          now: String(signable.digest),
        };
      } else if (isClassicChunk(chunk.signable)) {
        const was = String(signable.txHash);
        signable.txHash = otherDigit(was);
        made = {
          field: "the transaction hash every signer signs, as the pool states it",
          was,
          now: String(signable.txHash),
        };
      }
    } else if (isSmartChunk(chunk.signable)) {
      made = alterSmart(signable, lie, p.treasury);
    } else if (isClassicChunk(chunk.signable)) {
      made = alterClassic(signable, lie);
    }
    if (made) return { lie, chunk: chunk.index + 1, ...made, answer };
  }
  return { lie, why: NONE[lie] };
}

/** Which of the three changes this proposal allows, with the label of each. */
export function offers(held: PoolProposal): Offer[] {
  return LIES.map((lie): Offer => {
    const made = alterAnswer(held, lie);
    return "why" in made
      ? { lie, available: false, label: LABELS[lie], why: made.why }
      : { lie, available: true, label: LABELS[lie] };
  });
}

// ---------------------------------------------------------------- running the check

/** What the device found about a copy. Every string is plain. */
export interface Refusal {
  readonly lie: Lie;
  /** What was changed, where, and from what to what. */
  readonly changed: string;
  /** The page's own check said no, in its own words; undefined when the copy passed (which it must not). */
  readonly refusal: string | undefined;
  /** Whether the same check passes the pool's own, unaltered answer. */
  readonly unalteredPasses: boolean;
  /** What the independent check run in this browser said about the copy. */
  readonly independent: IndependentResult;
  /** The comparisons of the independent check that differ, one line each. */
  readonly independentDiffers: readonly string[];
}

/** The only transport the copy is served over: an answer from memory, with no network behind it. */
function fromMemory(answer: unknown, counter: { n: number }): typeof fetch {
  return async () => {
    counter.n += 1;
    return new Response(JSON.stringify(answer), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

/** The page's own path for a pool's answer, run on an answer held in memory. */
async function throughThePagePath(
  app: AppEnv,
  answer: PoolProposal,
  counter: { n: number },
): Promise<string | undefined> {
  // The page's own pool address names where a read would go; the transport below never goes there.
  if (app.poolUrl === undefined) throw new Error("This page has no pool to compare against.");
  const client = new PoolClient({
    baseUrl: app.poolUrl,
    passkey: app.passkey,
    // The chain is not asked: the copy is judged on what it holds, and nothing leaves this page.
    chain: false,
    fetch: fromMemory(answer, counter),
  });
  try {
    await client.fetch(answer.proposal.id);
    return undefined;
  } catch (e) {
    return plain(failureText(e));
  }
}

/**
 * An altered amount next to what it reads as in the token's own units, for example
 * "12345678 base units (1.2345678 XLM)", with the product's own amount formatting. A token whose
 * decimals cannot be read stays in base units only: nothing is guessed.
 */
async function amountShown(
  app: AppEnv,
  made: Pick<Change, "was" | "now" | "amount">,
): Promise<{ was: string; now: string } | undefined> {
  const amount = made.amount;
  if (!amount) return undefined;
  let unit: UnitFormat | undefined;
  if (amount.asset !== undefined) unit = { symbol: amount.asset, decimals: 7 };
  else if (amount.token !== undefined) {
    unit = NATIVE_UNITS[amount.token];
    const rpc = app.readers.rpc;
    if (!unit && rpc) {
      try {
        unit = (await readTokenUnits(rpc, app.network, TESTNET_READ_SOURCE, [amount.token])).units[
          amount.token
        ];
      } catch {
        unit = undefined;
      }
    }
  }
  if (!unit || unit.decimals === undefined) return undefined;
  const at = (base: string, n: bigint): string => `${base} (${formatUnits(n, unit)})`;
  return { was: at(made.was, amount.was), now: at(made.now, amount.now) };
}

/**
 * Make the copy, put it through the real check and the independent check, and say what was found.
 * Throws nothing for a refusal (that is the result); a change that cannot be made is a plain error.
 */
export async function watchRefusal(app: AppEnv, held: PoolProposal, lie: Lie): Promise<Refusal> {
  const made = alterAnswer(held, lie);
  if ("why" in made) throw new Error(made.why);
  const counter = { n: 0 };
  const refusal = await throughThePagePath(app, made.answer, counter);
  const unalteredPasses = (await throughThePagePath(app, held, counter)) === undefined;
  const independent = await app.independent(made.answer.proposal);
  const shown = made.amount ? await amountShown(app, made) : undefined;
  const differs = independent.report.available
    ? independent.report.checks
        .filter((c) => !c.ok && !c.unread)
        .map((c) => plain(`chunk ${c.chunk + 1} ${c.what}: ${c.detail}`))
    : [];
  return {
    lie,
    changed: plain(
      `${made.field}, in chunk ${made.chunk}: the pool's answer has ${shown?.was ?? made.was}; this altered copy has ${shown?.now ?? made.now}`,
    ),
    refusal,
    unalteredPasses,
    independent,
    independentDiffers: differs,
  };
}

/** The sentence that says approving is stopped, from what the checks found. */
/** What a refusal says it found, per alteration, as the verdict's first line. */
const VERDICT_WHAT: Readonly<Record<Lie, string>> = {
  payee: "the payee differs from what the entry authorizes",
  amount: "the amount differs from what the entry authorizes",
  digest: "the stated digest differs from the one recomputed from the bytes",
};

/** The first line of a result: whether the copy was refused, in one sentence, before any detail. */
export const verdictLine = (r: Refusal): string =>
  r.refusal !== undefined
    ? `Refused: ${VERDICT_WHAT[r.lie]}.`
    : "Not refused: the altered copy passed the check. That should not happen, so do not sign anything on this page.";

export function approvalStopped(r: Refusal): string {
  if (r.refusal !== undefined) {
    return "Approving this copy would be refused before anything is shown to sign: the page would not show it at all.";
  }
  return (
    independentDisagreement(r.independent.report) ??
    "This copy was not refused. That should not happen: do not sign anything on this page."
  );
}
