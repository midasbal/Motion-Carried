import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  buildClassicProposal,
  standingOrderPolicy,
  TESTNET,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import type {
  ClassicInput,
  DigestInput,
  SmartInput,
  Vector,
  VectorKind,
} from "@motion-carried/core/vectors";
import { referenceAnswer } from "@motion-carried/core/vectors";
import { Address, Asset, Memo, nativeToScVal, Operation, StrKey, xdr } from "@stellar/stellar-sdk";
import { repoPath } from "./live/repo.js";

/**
 * The generator of the published test vectors (contracts/digest-check/vectors.json) and of the
 * proposals the differential test feeds to every implementation. Everything comes from a seeded
 * generator, so the same seed gives the same bytes on every machine. Only public values are made:
 * addresses are encoded from random bytes and no key is ever derived or signed with.
 */

/** A small deterministic generator (sfc32), seeded from the sha256 of a text. */
export class Rng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(seed: string) {
    const h = createHash("sha256").update(seed).digest();
    this.a = h.readUInt32LE(0);
    this.b = h.readUInt32LE(4);
    this.c = h.readUInt32LE(8);
    this.d = h.readUInt32LE(12);
    for (let i = 0; i < 12; i++) this.u32();
  }

  u32(): number {
    this.a |= 0;
    this.b |= 0;
    this.c |= 0;
    this.d |= 0;
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) | 0;
    return t >>> 0;
  }

  /** An integer in [0, n). */
  int(n: number): number {
    return this.u32() % n;
  }

  /** An integer in [lo, hi]. */
  range(lo: number, hi: number): number {
    return lo + this.int(hi - lo + 1);
  }

  chance(p: number): boolean {
    return this.u32() / 2 ** 32 < p;
  }

  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)] as T;
  }

  bytes(n: number): Buffer {
    const out = Buffer.alloc(n);
    for (let i = 0; i < n; i += 4) out.writeUInt32LE(this.u32(), Math.min(i, n - 4));
    return out;
  }

  /** An unsigned integer of up to `bits` bits, with the number of bits itself chosen at random. */
  big(bits: number): bigint {
    const n = 1 + this.int(bits);
    let v = 0n;
    for (let i = 0; i < n; i += 32) v = (v << 32n) | BigInt(this.u32());
    return v & ((1n << BigInt(n)) - 1n);
  }
}

const U32_MAX = 2 ** 32 - 1;
const U64_MAX = 2n ** 64n - 1n;
const I64_MAX = 2n ** 63n - 1n;
const I128_MAX = 2n ** 127n - 1n;
const U128_MAX = 2n ** 128n - 1n;

export const PASSPHRASES = {
  testnet: "Test SDF Network ; September 2015",
  mainnet: "Public Global Stellar Network ; September 2015",
  standalone: "Standalone Network ; February 2017",
  custom: "Motion Carried vector network \u00e9 ; 2026",
} as const;

const passphrases = Object.values(PASSPHRASES);

// ---------------------------------------------------------------- addresses

export const gAddress = (r: Rng): string => StrKey.encodeEd25519PublicKey(r.bytes(32));
export const cAddress = (r: Rng): string => StrKey.encodeContract(r.bytes(32));

export function mAddress(r: Rng, id: bigint): string {
  const raw = Buffer.concat([r.bytes(32), Buffer.alloc(8)]);
  raw.writeBigUInt64BE(id, 32);
  return StrKey.encodeMed25519PublicKey(raw);
}

const MUX_IDS = [0n, 1n, 2n, 255n, 2n ** 32n, I64_MAX, 2n ** 63n, U64_MAX] as const;

interface Payee {
  readonly address: string;
  readonly tag: string;
}

/** A payee: a G account, a C contract or an M muxed account with an id from the edge cases or at random. */
function payee(r: Rng, allowed: ("G" | "C" | "M")[] = ["G", "C", "M"]): Payee {
  const kind = r.pick(allowed);
  if (kind === "G") return { address: gAddress(r), tag: "payee-account" };
  if (kind === "C") return { address: cAddress(r), tag: "payee-contract" };
  const id = r.chance(0.6) ? r.pick(MUX_IDS) : r.big(64);
  return {
    address: mAddress(r, id),
    tag: `payee-muxed${id === 0n ? "-id-0" : id === 1n ? "-id-1" : id === U64_MAX ? "-id-max" : ""}`,
  };
}

// ---------------------------------------------------------------- amounts

interface Amount {
  readonly value: bigint;
  readonly tag?: string;
}

/** Base units of a token that reads them as i128: ordinary sizes and the edges. */
function tokenAmount(r: Rng): Amount {
  const edges: Amount[] = [
    { value: 1n, tag: "amount-1" },
    { value: 10_000_000n, tag: "amount-one-token-7" },
    { value: 10n ** 18n, tag: "amount-one-token-18" },
    { value: I64_MAX, tag: "amount-i64-max" },
    { value: 2n ** 64n, tag: "amount-2-64" },
    { value: I128_MAX, tag: "amount-i128-max" },
  ];
  if (r.chance(0.35)) return r.pick(edges);
  return { value: r.big(100) + 1n };
}

const sc = {
  address: (a: string): xdr.ScVal => new Address(a).toScVal(),
  i128: (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" }),
  u128: (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "u128" }),
  i64: (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i64" }),
  u64: (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "u64" }),
  symbol: (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s),
};

// ---------------------------------------------------------------- smart entries

interface Call {
  readonly contract: string;
  readonly function: string;
  readonly args: readonly xdr.ScVal[];
  readonly subs?: readonly Call[];
}

function invocation(c: Call): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(c.contract).toScAddress(),
        functionName: c.function,
        args: [...c.args],
      }),
    ),
    subInvocations: (c.subs ?? []).map(invocation),
  });
}

const countContexts = (c: Call): number =>
  1 + (c.subs ?? []).reduce((n, s) => n + countContexts(s), 0);

interface EntryChoices {
  readonly v2: boolean;
  readonly nonce: bigint;
  readonly expiry: number;
}

function entryOf(account: string, root: Call, e: EntryChoices): string {
  const creds = new xdr.SorobanAddressCredentials({
    address: new Address(account).toScAddress(),
    nonce: xdr.Int64.fromString(e.nonce.toString()),
    signatureExpirationLedger: e.expiry,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: e.v2
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation: invocation(root),
  }).toXDR("base64");
}

function entryChoices(r: Rng, tags: string[]): EntryChoices {
  const v2 = r.chance(0.5);
  tags.push(v2 ? "credentials-v2" : "credentials-v1");
  const edge = r.chance(0.15);
  const nonce = edge ? r.pick([0n, 1n, I64_MAX, -1n, -(2n ** 63n)]) : r.big(62);
  const expiry = r.chance(0.15) ? r.pick([0, 1, U32_MAX]) : r.range(1_000_000, 90_000_000);
  if (edge) tags.push("nonce-edge");
  return { v2, nonce, expiry };
}

function ruleIdsFor(r: Rng, n: number): number[] {
  return Array.from({ length: n }, () =>
    r.chance(0.2) ? r.pick([0, 1, 2, U32_MAX]) : r.range(0, 1000),
  );
}

const transfer = (token: string, from: string, to: string, amount: xdr.ScVal): Call => ({
  contract: token,
  function: "transfer",
  args: [sc.address(from), sc.address(to), amount],
});

const paymentStruct = (to: string, amount: xdr.ScVal): xdr.ScVal =>
  xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sc.symbol("amount"), val: amount }),
    new xdr.ScMapEntry({ key: sc.symbol("to"), val: sc.address(to) }),
  ]);

interface Built<I> {
  readonly input: I;
  readonly tags: string[];
}

export interface SmartContext {
  readonly account: string;
  readonly batchContract: string;
  readonly token: string;
}

export const smartContext = (r: Rng): SmartContext => ({
  account: cAddress(r),
  batchContract: cAddress(r),
  token: cAddress(r),
});

type SmartScenario =
  | "transfer"
  | "batch"
  | "batch-differs"
  | "other-call"
  | "nested-transfer"
  | "amount-types"
  | "unreadable";

const SCENARIOS: readonly SmartScenario[] = [
  "transfer",
  "transfer",
  "batch",
  "batch",
  "batch-differs",
  "other-call",
  "nested-transfer",
  "amount-types",
  "unreadable",
];

/** One signed-for call of a smart treasury, of the kind the scenario names. */
export interface SmartChoices {
  /** For "unreadable". */
  readonly unreadable?: Unreadable;
  /** For "amount-types". */
  readonly amountKind?: AmountKind;
  /** For "transfer": the decimals the token reports. */
  readonly tokenDecimals?: number;
  /** For "batch-differs". */
  readonly differs?: Differs;
}

// Calls that look like payments but are not well formed: every implementation writes `?` for the
// part it cannot read (a payee that is a symbol, a batch item without a payee, a batch token that
// is not an address, a list that is not a list, an amount that is not a number), or reads no payment.
const UNREADABLE = [
  "amount-string",
  "two-arguments",
  "four-arguments",
  "self-call",
  "payee-symbol",
  "batch-item-without-payee",
  "batch-token-not-address",
  "batch-list-not-a-list",
] as const;
type Unreadable = (typeof UNREADABLE)[number];
const AMOUNT_KINDS = ["u128", "i64", "u64", "i128-negative", "i128-zero", "u128-max"] as const;
type AmountKind = (typeof AMOUNT_KINDS)[number];
const DIFFERS = ["amount", "dropped", "extra", "other-source", "other-token"] as const;
type Differs = (typeof DIFFERS)[number];

export function smartChunk(
  r: Rng,
  ctx: SmartContext,
  scenario: SmartScenario = r.pick(SCENARIOS),
  choose: SmartChoices = {},
): Built<SmartInput> {
  const tags: string[] = [scenario];
  const { account, token } = ctx;
  let root: Call;
  let tokenDecimals: number | undefined;
  switch (scenario) {
    case "transfer": {
      const to = payee(r);
      const amount = tokenAmount(r);
      tags.push(to.tag);
      if (amount.tag) tags.push(amount.tag);
      root = transfer(token, account, to.address, sc.i128(amount.value));
      if (choose.tokenDecimals !== undefined || r.chance(0.5)) {
        tokenDecimals = choose.tokenDecimals ?? r.range(0, 18);
        tags.push(`decimals-${tokenDecimals}`);
      }
      break;
    }
    case "batch":
    case "batch-differs": {
      const n = r.chance(0.2) ? r.range(10, 30) : r.range(1, 6);
      const list = Array.from({ length: n }, () => ({ to: payee(r), amount: tokenAmount(r) }));
      for (const p of list) tags.push(p.to.tag);
      tags.push(n === 1 ? "batch-of-1" : n >= 10 ? "batch-large" : "batch-small");
      let authorized = list.map((p) =>
        transfer(token, account, p.to.address, sc.i128(p.amount.value)),
      );
      if (scenario === "batch-differs") {
        const how = choose.differs ?? r.pick(DIFFERS);
        tags.push(`differs-${how}`);
        const at = r.int(authorized.length);
        const a = authorized;
        if (how === "amount") {
          const p = list[at] as (typeof list)[number];
          authorized = a.map((c, i) =>
            i === at
              ? transfer(
                  token,
                  account,
                  p.to.address,
                  sc.i128(p.amount.value === I128_MAX ? p.amount.value - 1n : p.amount.value + 1n),
                )
              : c,
          );
        } else if (how === "dropped") authorized = a.filter((_, i) => i !== at);
        else if (how === "extra") {
          authorized = [...a, transfer(token, account, gAddress(r), sc.i128(5n))];
        } else if (how === "other-source") {
          const p = list[at] as (typeof list)[number];
          authorized = a.map((c, i) =>
            i === at ? transfer(token, cAddress(r), p.to.address, sc.i128(p.amount.value)) : c,
          );
        } else {
          const p = list[at] as (typeof list)[number];
          authorized = a.map((c, i) =>
            i === at ? transfer(cAddress(r), account, p.to.address, sc.i128(p.amount.value)) : c,
          );
        }
      }
      root = {
        contract: ctx.batchContract,
        function: "batch_transfer",
        args: [
          sc.address(token),
          sc.address(account),
          xdr.ScVal.scvVec(list.map((p) => paymentStruct(p.to.address, sc.i128(p.amount.value)))),
        ],
        subs: authorized,
      };
      break;
    }
    case "other-call": {
      const fn = r.pick(["add_signer", "remove_signer", "update_context_rule_name", "execute"]);
      tags.push(`call-${fn}`);
      root = {
        contract: r.chance(0.7) ? account : cAddress(r),
        function: fn,
        args: [sc.u64(BigInt(r.range(0, 99))), sc.address(gAddress(r))],
        subs: r.chance(0.3) ? [{ contract: cAddress(r), function: "set_admin", args: [] }] : [],
      };
      break;
    }
    case "nested-transfer": {
      // A call of another contract that authorizes a transfer from the treasury below it.
      const to = payee(r);
      const amount = tokenAmount(r);
      tags.push(to.tag);
      if (amount.tag) tags.push(amount.tag);
      root = {
        contract: cAddress(r),
        function: r.pick(["swap", "deposit", "pay"]),
        args: [sc.address(account)],
        subs: [
          {
            contract: cAddress(r),
            function: "inner",
            args: [],
            subs: [transfer(token, account, to.address, sc.i128(amount.value))],
          },
        ],
      };
      break;
    }
    case "unreadable": {
      // Calls that look like payments but are not well formed: both readers must say the same.
      const how = choose.unreadable ?? r.pick(UNREADABLE);
      tags.push(`unreadable-${how}`);
      const to = payee(r).address;
      switch (how) {
        case "payee-symbol":
          root = transfer(token, account, to, sc.i128(5n));
          root = { ...root, args: [sc.address(account), sc.symbol("someone"), sc.i128(5n)] };
          break;
        case "amount-string":
          root = {
            ...transfer(token, account, to, sc.i128(5n)),
            args: [sc.address(account), sc.address(to), xdr.ScVal.scvString("5")],
          };
          break;
        case "two-arguments":
          root = {
            ...transfer(token, account, to, sc.i128(5n)),
            args: [sc.address(account), sc.address(to)],
          };
          break;
        case "four-arguments":
          root = {
            ...transfer(token, account, to, sc.i128(5n)),
            args: [sc.address(account), sc.address(to), sc.i128(5n), sc.i128(6n)],
          };
          break;
        case "batch-list-not-a-list":
          root = {
            contract: ctx.batchContract,
            function: "batch_transfer",
            args: [sc.address(token), sc.address(account), sc.i128(5n)],
          };
          break;
        case "batch-item-without-payee":
          root = {
            contract: ctx.batchContract,
            function: "batch_transfer",
            args: [
              sc.address(token),
              sc.address(account),
              xdr.ScVal.scvVec([
                xdr.ScVal.scvMap([
                  new xdr.ScMapEntry({ key: sc.symbol("amount"), val: sc.i128(7n) }),
                ]),
              ]),
            ],
          };
          break;
        case "self-call":
          root = transfer(account, account, to, sc.i128(5n));
          break;
        case "batch-token-not-address":
          root = {
            contract: ctx.batchContract,
            function: "batch_transfer",
            args: [
              sc.symbol("token"),
              sc.address(account),
              xdr.ScVal.scvVec([paymentStruct(to, sc.i128(9n))]),
            ],
          };
          break;
      }
      break;
    }
    case "amount-types": {
      const to = payee(r);
      const kind = choose.amountKind ?? r.pick(AMOUNT_KINDS);
      tags.push(to.tag, `amount-${kind}`);
      const amount: xdr.ScVal =
        kind === "u128"
          ? sc.u128(r.big(120) + 1n)
          : kind === "u128-max"
            ? sc.u128(U128_MAX)
            : kind === "i64"
              ? sc.i64(r.big(62) + 1n)
              : kind === "u64"
                ? sc.u64(U64_MAX)
                : kind === "i128-negative"
                  ? sc.i128(-(r.big(100) + 1n))
                  : sc.i128(0n);
      root = transfer(token, account, to.address, amount);
      break;
    }
  }
  const choices = entryChoices(r, tags);
  const input: SmartInput = {
    passphrase: r.pick(passphrases),
    ruleIds: ruleIdsFor(r, countContexts(root)),
    accountEntry: entryOf(account, root, choices),
    ...(tokenDecimals === undefined ? {} : { tokenDecimals }),
  };
  return { input, tags };
}

// ---------------------------------------------------------------- classic transactions

const STROOPS = 10_000_000n;

/** A classic amount in the text the SDK takes: stroops with seven decimals. */
function stroopsText(n: bigint): string {
  return `${n / STROOPS}.${(n % STROOPS).toString().padStart(7, "0")}`;
}

const I64_STROOPS_MAX = I64_MAX;

function classicAmount(r: Rng): Amount {
  const edges: Amount[] = [
    { value: 1n, tag: "amount-1-stroop" },
    { value: STROOPS, tag: "amount-1" },
    { value: 12_345_678n, tag: "amount-7-decimals" },
    { value: I64_STROOPS_MAX, tag: "amount-i64-max" },
  ];
  if (r.chance(0.3)) return r.pick(edges);
  return { value: r.big(50) + 1n };
}

function assetOf(r: Rng, issuer: string, tags: string[]): Asset {
  const kind = r.pick(["native", "native", "credit4", "credit12"] as const);
  if (kind === "native") return Asset.native();
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const length = kind === "credit4" ? r.range(1, 4) : r.range(5, 12);
  const code = Array.from({ length }, () => alphabet[r.int(alphabet.length)]).join("");
  tags.push(kind === "credit4" ? "asset-credit4" : "asset-credit12");
  return new Asset(code, issuer);
}

function memoOf(r: Rng, tags: string[]): Memo | undefined {
  const kind = r.pick([
    "none",
    "text",
    "text-max",
    "text-utf8",
    "id",
    "id-max",
    "hash",
    "return",
  ] as const);
  tags.push(`memo-${kind}`);
  switch (kind) {
    case "none":
      return undefined;
    case "text":
      return Memo.text(`invoice ${r.range(1, 99999)}`);
    case "text-max":
      return Memo.text("m".repeat(28));
    case "text-utf8":
      return Memo.text("caf\u00e9 \u00fc\u00f1 \u2713".slice(0, 9) + "\u00e9".repeat(7));
    case "id":
      return Memo.id(r.big(40).toString());
    case "id-max":
      return Memo.id(U64_MAX.toString());
    case "hash":
      return Memo.hash(r.bytes(32).toString("hex"));
    case "return":
      return Memo.return(r.bytes(32).toString("hex"));
  }
}

export interface ClassicContext {
  readonly account: string;
  readonly issuer: string;
  sequence: bigint;
}

export const classicContext = (r: Rng): ClassicContext => ({
  account: gAddress(r),
  issuer: gAddress(r),
  sequence: r.big(40) + 1n,
});

type ClassicScenario = "payments" | "single-payment" | "create-account" | "mixed" | "no-payment";

const CLASSIC_SCENARIOS: readonly ClassicScenario[] = [
  "payments",
  "single-payment",
  "single-payment",
  "create-account",
  "mixed",
  "no-payment",
];

/** One classic transaction proposed for a treasury account; the sequence number moves on for the next. */
export function classicChunk(
  r: Rng,
  ctx: ClassicContext,
  scenario: ClassicScenario = r.pick(CLASSIC_SCENARIOS),
): Built<ClassicInput> {
  const tags: string[] = [scenario];
  const pay = (): xdr.Operation => {
    const to = payee(r, ["G", "M"]);
    const amount = classicAmount(r);
    tags.push(to.tag);
    if (amount.tag) tags.push(amount.tag);
    return Operation.payment({
      destination: to.address,
      asset: assetOf(r, ctx.issuer, tags),
      amount: stroopsText(amount.value),
    });
  };
  const createAccount = (): xdr.Operation => {
    const amount = classicAmount(r);
    return Operation.createAccount({
      destination: gAddress(r),
      startingBalance: stroopsText(amount.value),
    });
  };
  const other = (): xdr.Operation =>
    r.pick([
      () => Operation.bumpSequence({ bumpTo: r.big(50).toString() }),
      () => Operation.manageData({ name: `k${r.range(0, 99)}`, value: "v" }),
      () => Operation.setOptions({ lowThreshold: r.range(0, 5) }),
    ])();
  let operations: xdr.Operation[];
  switch (scenario) {
    case "single-payment":
      operations = [pay()];
      break;
    case "payments":
      operations = Array.from({ length: r.range(2, 12) }, pay);
      break;
    case "create-account":
      operations = [createAccount(), ...Array.from({ length: r.range(0, 2) }, pay)];
      break;
    case "mixed":
      operations = [other(), pay(), other(), pay()];
      break;
    case "no-payment":
      operations = Array.from({ length: r.range(1, 3) }, other);
      break;
  }
  const memo = memoOf(r, tags);
  const passphrase = r.pick(passphrases);
  const built = buildClassicProposal({
    account: ctx.account,
    accountSequence: ctx.sequence.toString(),
    operations,
    networkPassphrase: passphrase,
    minTime: 0,
    maxTime: r.range(1_800_000_000, 2_100_000_000),
    baseFee: String(r.pick([100, 100, 200, 5000])),
    ...(memo ? { memo } : {}),
  });
  ctx.sequence += 1n;
  tags.push(operations.length === 1 ? "one-operation" : "several-operations");
  return { input: { passphrase, envelope: built.txXdr }, tags };
}

// ---------------------------------------------------------------- digests

export function digestCase(r: Rng): Built<DigestInput> {
  const tags: string[] = [];
  const kind = r.pick(["G", "C", "C", "M"] as const);
  const account = kind === "G" ? gAddress(r) : kind === "C" ? cAddress(r) : mAddress(r, r.big(64));
  tags.push(`account-${kind}`);
  const ids = r.pick(["none", "one", "few", "edges", "many"] as const);
  tags.push(`rule-ids-${ids}`);
  const ruleIds =
    ids === "none"
      ? []
      : ids === "one"
        ? [r.range(0, 5)]
        : ids === "few"
          ? ruleIdsFor(r, r.range(2, 5))
          : ids === "edges"
            ? [0, U32_MAX, 1]
            : ruleIdsFor(r, 64);
  const payload = r.chance(0.1) ? Buffer.alloc(32, r.pick([0, 255])) : r.bytes(32);
  return { input: { account, ruleIds, payload: payload.toString("hex") }, tags };
}

// ---------------------------------------------------------------- vectors

export interface GeneratedVector {
  readonly kind: VectorKind;
  readonly input: DigestInput | SmartInput | ClassicInput;
  readonly tags: string[];
  readonly proposal?: string;
  readonly chunk?: number;
  /**
   * The line the governance reading must give, written out from the values the case was built from
   * (never from a reader), so the reference is checked against the construction.
   */
  readonly governance?: string;
}

/** A proposal of one to four chunks for one treasury: smart or classic. */
export function proposalCase(r: Rng, name: string, kind: "smart" | "classic"): GeneratedVector[] {
  const chunks = r.chance(0.5) ? 1 : r.range(2, 4);
  const out: GeneratedVector[] = [];
  if (kind === "smart") {
    const ctx = smartContext(r);
    for (let i = 0; i < chunks; i++) {
      const c = smartChunk(r, ctx);
      out.push({
        kind,
        ...c,
        tags: [...c.tags, chunks === 1 ? "one-chunk" : "several-chunks"],
        proposal: name,
        chunk: i,
      });
    }
  } else {
    const ctx = classicContext(r);
    for (let i = 0; i < chunks; i++) {
      const c = classicChunk(r, ctx);
      out.push({
        kind,
        ...c,
        tags: [...c.tags, chunks === 1 ? "one-chunk" : "several-chunks"],
        proposal: name,
        chunk: i,
      });
    }
  }
  return out;
}

/** What the differential test feeds to every implementation: `proposals` proposals, many chunks. */
export function differentialCases(
  seed: string,
  proposals: number,
  digests: number,
): GeneratedVector[] {
  const r = new Rng(seed);
  const out: GeneratedVector[] = [];
  for (let i = 0; i < proposals; i++) {
    out.push(...proposalCase(r, `d${i}`, r.chance(0.6) ? "smart" : "classic"));
  }
  for (let i = 0; i < digests; i++) out.push({ kind: "digest", ...digestCase(r) });
  out.push(...orderCases(seed));
  return out;
}

const pad = (n: number, width: number): string => String(n).padStart(width, "0");

/** Proposals recorded on the test network (packages/core/test-data), whose answers were recorded with them. */
function recorded(): GeneratedVector[] {
  const read = (name: string): unknown =>
    JSON.parse(readFileSync(repoPath("packages", "core", "test-data", name), "utf8"));
  const out: GeneratedVector[] = [];
  for (const name of ["smart-ed25519.json", "smart-delegated.json", "varial-test-b.json"]) {
    const p = read(name) as { ruleIds: number[]; accountEntry: string };
    out.push({
      kind: "smart",
      input: { passphrase: PASSPHRASES.testnet, ruleIds: p.ruleIds, accountEntry: p.accountEntry },
      tags: [`recorded-${name}`],
    });
  }
  const classic = read("classic.json") as { passphrase: string; proposals: { xdr: string }[] };
  classic.proposals.forEach((p, i) => {
    out.push({
      kind: "classic",
      input: { passphrase: classic.passphrase, envelope: p.xdr },
      tags: [`recorded-classic.json-${i}`],
    });
  });
  return out;
}

/** The few cases that are written out because they are the ones an implementation gets wrong. */
function curated(r: Rng): GeneratedVector[] {
  const out: GeneratedVector[] = [...recorded()];
  const smartCtx = smartContext(r);
  const add = (c: Built<SmartInput>, extra: string[] = []): void => {
    out.push({
      kind: "smart",
      input: c.input,
      tags: [...c.tags, ...extra],
    });
  };
  // Every scenario of the smart kind at least once, in a fixed order.
  for (const s of [...new Set(SCENARIOS)]) add(smartChunk(r, smartCtx, s));
  for (const unreadable of UNREADABLE) {
    add(smartChunk(r, smartCtx, "unreadable", { unreadable }));
  }
  for (const amountKind of AMOUNT_KINDS)
    add(smartChunk(r, smartCtx, "amount-types", { amountKind }));
  for (const differs of DIFFERS) add(smartChunk(r, smartCtx, "batch-differs", { differs }));
  for (let tokenDecimals = 0; tokenDecimals <= 18; tokenDecimals++) {
    add(smartChunk(r, smartCtx, "transfer", { tokenDecimals }));
  }
  // Refusals: a rule id count that is not the number of contexts; credentials that name no account.
  const base = smartChunk(r, smartCtx, "transfer");
  add({ ...base, input: { ...base.input, ruleIds: [...base.input.ruleIds, 0] } }, [
    "refused-too-many-rule-ids",
  ]);
  add({ ...base, input: { ...base.input, ruleIds: [] } }, ["refused-no-rule-ids"]);
  const source = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: invocation(
      transfer(smartCtx.token, smartCtx.account, gAddress(r), sc.i128(5n)),
    ),
  }).toXDR("base64");
  out.push({
    kind: "smart",
    input: { passphrase: PASSPHRASES.testnet, ruleIds: [0], accountEntry: source },
    tags: ["refused-source-account-credentials"],
  });
  // A digest of a payload that is not 32 bytes, and a classic envelope that is not an envelope.
  out.push({
    kind: "digest",
    input: { account: cAddress(r), ruleIds: [0], payload: r.bytes(31).toString("hex") },
    tags: ["refused-short-payload"],
  });
  out.push({
    kind: "classic",
    input: { passphrase: PASSPHRASES.testnet, envelope: "AAAAAgAAAAB" },
    tags: ["refused-not-an-envelope"],
  });
  // Muxed payee ids at the edges in a classic payment, in the order the format documents.
  const classicCtx = classicContext(r);
  for (const id of [0n, 1n, U64_MAX]) {
    const built = buildClassicProposal({
      account: classicCtx.account,
      accountSequence: classicCtx.sequence.toString(),
      operations: [
        Operation.payment({
          destination: mAddress(r, id),
          asset: Asset.native(),
          amount: stroopsText(id === 0n ? 1n : STROOPS * 3n),
        }),
      ],
      networkPassphrase: PASSPHRASES.testnet,
      minTime: 0,
      maxTime: 1_900_000_000,
    });
    classicCtx.sequence += 1n;
    out.push({
      kind: "classic",
      input: { passphrase: PASSPHRASES.testnet, envelope: built.txXdr },
      tags: ["classic-muxed-edge", `muxed-id-${id === 0n ? "0" : id === 1n ? "1" : "max"}`],
    });
  }
  // The amount a classic payment can carry at most, and a zero one the SDK would refuse to build.
  const zero = new xdr.Operation({
    sourceAccount: null,
    body: xdr.OperationBody.payment(
      new xdr.PaymentOp({
        destination: xdr.MuxedAccount.keyTypeEd25519(StrKey.decodeEd25519PublicKey(gAddress(r))),
        asset: xdr.Asset.assetTypeNative(),
        amount: xdr.Int64.fromString("0"),
      }),
    ),
  });
  const zeroTx = buildClassicProposal({
    account: classicCtx.account,
    accountSequence: classicCtx.sequence.toString(),
    operations: [zero],
    networkPassphrase: PASSPHRASES.testnet,
    minTime: 0,
    maxTime: 1_900_000_000,
  });
  classicCtx.sequence += 1n;
  out.push({
    kind: "classic",
    input: { passphrase: PASSPHRASES.testnet, envelope: zeroTx.txXdr },
    tags: ["classic-amount-zero", "amount-zero"],
  });
  return out;
}

// ---------------------------------------------------------------- standing order rule changes

const entry = (k: string, v: xdr.ScVal): xdr.ScMapEntry =>
  new xdr.ScMapEntry({ key: sc.symbol(k), val: v });

/** Install parameters as the policy declares them; `change` swaps in a field of another kind or drops one. */
function orderParams(
  r: Rng,
  change: (fields: [string, xdr.ScVal][]) => [string, xdr.ScVal][],
): xdr.ScVal {
  const fields: [string, xdr.ScVal][] = [
    ["amount", sc.i128(r.big(40) + 1n)],
    ["first_due", sc.u64(BigInt(1_800_000_000 + r.range(0, 9_000_000)))],
    ["payee", sc.address(gAddress(r))],
    ["payments", xdr.ScVal.scvU32(r.range(1, 1000))],
    ["period_seconds", sc.u64(BigInt(r.range(60, 5_000_000)))],
  ];
  return xdr.ScVal.scvMap(change(fields).map(([k, v]) => entry(k, v)));
}

const same = (f: [string, xdr.ScVal][]): [string, xdr.ScVal][] => f;
const swap =
  (key: string, val: xdr.ScVal) =>
  (f: [string, xdr.ScVal][]): [string, xdr.ScVal][] =>
    f.map(([k, v]) => (k === key ? [k, val] : [k, v]));

function addRule(
  account: string,
  token: string,
  o: {
    readonly name?: xdr.ScVal;
    readonly ends?: xdr.ScVal;
    readonly policies: readonly [string, xdr.ScVal][];
    readonly shape?: "args-4" | "policies-vec";
  },
): Call {
  const scope = xdr.ScVal.scvVec([sc.symbol("CallContract"), sc.address(token)]);
  const policies =
    o.shape === "policies-vec"
      ? xdr.ScVal.scvVec(o.policies.map(([a]) => sc.address(a)))
      : xdr.ScVal.scvMap(
          o.policies.map(([a, v]) => new xdr.ScMapEntry({ key: sc.address(a), val: v })),
        );
  const args = [
    scope,
    o.name ?? xdr.ScVal.scvString("rent"),
    o.ends ?? xdr.ScVal.scvVoid(),
    xdr.ScVal.scvVec([]),
    policies,
  ];
  return {
    contract: account,
    function: "add_context_rule",
    args: o.shape === "args-4" ? args.slice(0, 4) : args,
  };
}

const removeRule = (account: string, id: xdr.ScVal): Call => ({
  contract: account,
  function: "remove_context_rule",
  args: [id],
});

/**
 * Rule changes that add or remove a standing order, well formed and not: both checkers read the same
 * line from the bytes of each, by shape, whatever code the policy runs. Drawn from a generator of
 * their own so the cases before them in the file do not move.
 */
export function orderCases(seed: string): GeneratedVector[] {
  const r = new Rng(`${seed}-orders`);
  const ctx = smartContext(r);
  const { account, token } = ctx;
  const policy = cAddress(r);
  const ok = (): xdr.ScVal => orderParams(r, same);
  const out: GeneratedVector[] = [];
  const add = (root: Call, tag: string): void => {
    const tags = ["order-change", tag];
    const choices = entryChoices(r, tags);
    out.push({
      kind: "smart",
      input: {
        passphrase: r.pick(passphrases),
        ruleIds: ruleIdsFor(r, countContexts(root)),
        accountEntry: entryOf(account, root, choices),
      },
      tags,
    });
  };
  add(addRule(account, token, { policies: [[policy, ok()]] }), "order-add");
  add(
    addRule(account, token, {
      ends: xdr.ScVal.scvU32(r.range(1_000_000, 90_000_000)),
      policies: [[policy, ok()]],
    }),
    "order-add-with-end",
  );
  add(
    addRule(account, token, {
      policies: [[policy, orderParams(r, (f) => swap("payee", sc.address(cAddress(r)))(f))]],
    }),
    "order-add-contract-payee",
  );
  add(
    addRule(account, token, {
      policies: [[policy, orderParams(r, swap("payee", sc.address(mAddress(r, U64_MAX))))]],
    }),
    "order-add-muxed-payee-max-id",
  );
  add(
    addRule(account, token, {
      policies: [
        [
          policy,
          orderParams(r, (f) =>
            swap(
              "amount",
              sc.i128((1n << 127n) - 1n),
            )(
              swap(
                "period_seconds",
                sc.u64(U64_MAX),
              )(swap("first_due", sc.u64(0n))(swap("payments", xdr.ScVal.scvU32(U32_MAX))(f))),
            ),
          ),
        ],
      ],
    }),
    "order-add-extreme-values",
  );
  add(
    addRule(account, token, {
      policies: [
        [policy, ok()],
        [cAddress(r), xdr.ScVal.scvVoid()],
        [cAddress(r), ok()],
      ],
    }),
    "order-add-three-policies",
  );
  add(removeRule(account, xdr.ScVal.scvU32(r.range(0, 40))), "order-remove");
  add(
    {
      contract: account,
      function: "execute",
      args: [],
      subs: [
        removeRule(account, xdr.ScVal.scvU32(7)),
        addRule(account, token, { policies: [[policy, ok()]] }),
      ],
    },
    "order-changes-under-execute",
  );
  add(
    addRule(account, token, {
      policies: [[policy, orderParams(r, (f) => f.filter(([k]) => k !== "first_due"))]],
    }),
    "order-malformed-field-missing",
  );
  add(
    addRule(account, token, {
      policies: [[policy, orderParams(r, (f) => [...f, ["memo", xdr.ScVal.scvU32(1)]])]],
    }),
    "order-malformed-extra-field",
  );
  add(
    addRule(account, token, {
      policies: [[policy, orderParams(r, swap("payments", sc.u64(5n)))]],
    }),
    "order-malformed-payments-u64",
  );
  add(
    addRule(account, token, {
      policies: [[policy, orderParams(r, swap("amount", sc.u128(5n)))]],
    }),
    "order-malformed-amount-u128",
  );
  add(
    addRule(account, token, {
      policies: [[policy, orderParams(r, swap("payee", sc.symbol("someone")))]],
    }),
    "order-malformed-payee-symbol",
  );
  add(
    addRule(account, token, {
      policies: [
        [
          policy,
          orderParams(r, (f) => f.map(([k, v]) => (k === "payments" ? ["amount", v] : [k, v]))),
        ],
      ],
    }),
    "order-malformed-duplicate-key",
  );
  add(
    addRule(account, token, { name: sc.symbol("rent"), policies: [[policy, ok()]] }),
    "order-name-not-a-string",
  );
  add(
    addRule(account, token, { ends: sc.u64(9n), policies: [[policy, ok()]] }),
    "order-end-not-u32",
  );
  add(removeRule(account, sc.u64(3n)), "order-malformed-remove-id");
  add(
    addRule(account, token, { policies: [[policy, ok()]], shape: "args-4" }),
    "order-add-four-arguments",
  );
  add(
    addRule(account, token, { policies: [[policy, ok()]], shape: "policies-vec" }),
    "order-policies-not-a-map",
  );
  add(
    { ...addRule(account, token, { policies: [[policy, ok()]] }), contract: cAddress(r) },
    "order-add-on-another-contract",
  );
  add(
    { ...removeRule(account, xdr.ScVal.scvU32(2)), contract: cAddress(r) },
    "order-remove-on-another-contract",
  );
  return out;
}

// ---------------------------------------------------------------- changes to the treasury

const hexOf = (b: Uint8Array | string): string => Buffer.from(b).toString("hex");
const u32 = (n: number): xdr.ScVal => xdr.ScVal.scvU32(n);
const vec = (...items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items);

/** A value built for the contract and the words the reading must give for it. */
interface Said {
  readonly sc: xdr.ScVal;
  readonly text: string;
}

const signerDelegated = (a: string): Said => ({
  sc: vec(sc.symbol("Delegated"), sc.address(a)),
  text: `del:${a}`,
});

const signerExternal = (verifier: string, key: Uint8Array): Said => ({
  sc: vec(sc.symbol("External"), sc.address(verifier), xdr.ScVal.scvBytes(Buffer.from(key))),
  text: `ext:${verifier}:${hexOf(key)}`,
});

const listOf = (items: readonly Said[]): Said => ({
  sc: xdr.ScVal.scvVec(items.map((i) => i.sc)),
  text: items.length === 0 ? "-" : items.map((i) => i.text).join(","),
});

const scopeDefault: Said = { sc: vec(sc.symbol("Default")), text: "default" };
const scopeCall = (c: string): Said => ({
  sc: vec(sc.symbol("CallContract"), sc.address(c)),
  text: `call:${c}`,
});

const mapOf = (fields: [string, xdr.ScVal][]): xdr.ScVal =>
  xdr.ScVal.scvMap(fields.map(([k, v]) => entry(k, v)));

const idsText = (xs: readonly number[]): string => (xs.length === 0 ? "-" : xs.join(","));

/** The account's own rule struct, as a policy setter is handed it. */
function ruleStruct(o: {
  readonly id: number;
  readonly scope: Said;
  readonly name: string;
  readonly until: number | undefined;
  readonly signers: readonly Said[];
  readonly signerIds: readonly number[];
  readonly policies: readonly string[];
  readonly policyIds: readonly number[];
}): Said {
  return {
    sc: mapOf([
      ["context_type", o.scope.sc],
      ["id", u32(o.id)],
      ["name", xdr.ScVal.scvString(o.name)],
      ["policies", xdr.ScVal.scvVec(o.policies.map(sc.address))],
      ["policy_ids", xdr.ScVal.scvVec(o.policyIds.map(u32))],
      ["signer_ids", xdr.ScVal.scvVec(o.signerIds.map(u32))],
      ["signers", listOf(o.signers).sc],
      ["valid_until", o.until === undefined ? xdr.ScVal.scvVoid() : u32(o.until)],
    ]),
    text: `rule:${o.id}:${o.scope.text}:${hexOf(o.name)}:${o.until ?? "-"}:${listOf(o.signers).text}:${idsText(o.signerIds)}:${o.policies.length === 0 ? "-" : o.policies.join(",")}:${idsText(o.policyIds)}`,
  };
}

const accountCall = (account: string, fn: string, args: xdr.ScVal[], subs?: Call[]): Call => ({
  contract: account,
  function: fn,
  args,
  ...(subs ? { subs } : {}),
});

/** A smart entry whose root is a contract creation holding the calls as sub-invocations. */
function entryUnderCreation(
  account: string,
  calls: readonly Call[],
  e: EntryChoices,
  r: Rng,
): string {
  const creation = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
    new xdr.CreateContractArgs({
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(account).toScAddress(),
          salt: r.bytes(32),
        }),
      ),
      executable: xdr.ContractExecutable.contractExecutableWasm(r.bytes(32)),
    }),
  );
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(account).toScAddress(),
        nonce: xdr.Int64.fromString(e.nonce.toString()),
        signatureExpirationLedger: e.expiry,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: creation,
      subInvocations: calls.map(invocation),
    }),
  }).toXDR("base64");
}

/**
 * Changes to the treasury itself: the kinds the product drafts and the shapes around them a checker
 * must not read. Each case names the line the reading must give, written from the values it was
 * built from. Drawn from a generator of their own so the cases before them do not move.
 */
export function governanceCases(seed: string): GeneratedVector[] {
  const r = new Rng(`${seed}-governance`);
  const ctx = smartContext(r);
  const { account, token } = ctx;
  const thresholdPolicy = TESTNET_CONTRACTS.thresholdPolicy;
  const weightedPolicy = TESTNET_CONTRACTS.weightedThresholdPolicy;
  const limitPolicy = TESTNET_CONTRACTS.spendingLimitPolicy;
  const orderPolicy = standingOrderPolicy(TESTNET) as string;
  const verifier = TESTNET_CONTRACTS.ed25519Verifier;
  const out: GeneratedVector[] = [];
  const add = (root: Call, tag: string, governance: string): void => {
    const tags = ["governance-change", tag];
    const choices = entryChoices(r, tags);
    out.push({
      kind: "smart",
      input: {
        passphrase: r.pick(passphrases),
        ruleIds: ruleIdsFor(r, countContexts(root)),
        accountEntry: entryOf(account, root, choices),
      },
      tags,
      governance,
    });
  };
  const edSigner = (): Said => signerExternal(verifier, r.bytes(32));
  const passkey = (): Said => signerExternal(TESTNET_CONTRACTS.webauthnVerifier, r.bytes(77));
  const delSigner = (): Said => signerDelegated(gAddress(r));
  const ruleId = (): number => r.range(0, 40);

  // Signers.
  for (const [tag, make] of [
    ["add-signer-ed25519", edSigner],
    ["add-signer-passkey", passkey],
    ["add-signer-delegated", delSigner],
  ] as const) {
    const s = make();
    const id = ruleId();
    add(accountCall(account, "add_signer", [u32(id), s.sc]), tag, `add-signer|${id}|${s.text}`);
  }
  {
    const signers = [edSigner(), passkey(), delSigner()];
    const id = ruleId();
    add(
      accountCall(account, "batch_add_signer", [u32(id), listOf(signers).sc]),
      "add-signers",
      `add-signers|${id}|${listOf(signers).text}`,
    );
    add(
      accountCall(account, "batch_add_signer", [u32(id), listOf([]).sc]),
      "add-signers-empty",
      `add-signers|${id}|-`,
    );
    const signerId = r.range(0, 12);
    add(
      accountCall(account, "remove_signer", [u32(id), u32(signerId)]),
      "remove-signer",
      `remove-signer|${id}|${signerId}`,
    );
  }
  // Expiry, name, removal.
  {
    const id = ruleId();
    const until = r.range(1_000_000, 90_000_000);
    const name = "payroll \u00e9";
    add(
      accountCall(account, "update_context_rule_valid_until", [u32(id), u32(until)]),
      "set-expiry",
      `set-expiry|${id}|${until}`,
    );
    add(
      accountCall(account, "update_context_rule_valid_until", [u32(id), xdr.ScVal.scvVoid()]),
      "set-expiry-none",
      `set-expiry|${id}|-`,
    );
    add(
      accountCall(account, "update_context_rule_name", [u32(id), xdr.ScVal.scvString(name)]),
      "rename-rule",
      `rename-rule|${id}|${hexOf(name)}`,
    );
    add(accountCall(account, "remove_context_rule", [u32(id)]), "remove-rule", `remove-rule|${id}`);
    add(
      accountCall(account, "remove_context_rule", [u32(id)]),
      "standing-order-cancel",
      `remove-rule|${id}`,
    );
  }
  // New rules with every kind of scope, and every pinned policy.
  const thresholdParams = (n: number): Said => ({
    sc: mapOf([["threshold", u32(n)]]),
    text: `threshold:${n}`,
  });
  const limitParams = (amount: bigint, period: number): Said => ({
    sc: mapOf([
      ["period_ledgers", u32(period)],
      ["spending_limit", sc.i128(amount)],
    ]),
    text: `limit:${amount}:${period}`,
  });
  const weightedParams = (threshold: number, signers: Said[], weights: number[]): Said => ({
    sc: mapOf([
      [
        "signer_weights",
        xdr.ScVal.scvMap(
          signers.map((s, i) => new xdr.ScMapEntry({ key: s.sc, val: u32(weights[i] as number) })),
        ),
      ],
      ["threshold", u32(threshold)],
    ]),
    text: `weighted:${threshold}:${signers.length === 0 ? "-" : signers.map((s, i) => `${s.text}=${weights[i]}`).join("+")}`,
  });
  const orderParamsSaid = (): Said => {
    const to = gAddress(r);
    const amount = r.big(40) + 1n;
    const period = BigInt(r.range(60, 5_000_000));
    const payments = r.range(1, 1000);
    const firstDue = BigInt(1_800_000_000 + r.range(0, 9_000_000));
    return {
      sc: mapOf([
        ["amount", sc.i128(amount)],
        ["first_due", sc.u64(firstDue)],
        ["payee", sc.address(to)],
        ["payments", u32(payments)],
        ["period_seconds", sc.u64(period)],
      ]),
      text: `order:${to}:${amount}:${period}:${payments}:${firstDue}`,
    };
  };
  const newRule = (
    scope: Said,
    name: string,
    until: number | undefined,
    signers: Said[],
    policies: [string, Said][],
  ): { call: Call; text: string } => ({
    call: accountCall(account, "add_context_rule", [
      scope.sc,
      xdr.ScVal.scvString(name),
      until === undefined ? xdr.ScVal.scvVoid() : u32(until),
      listOf(signers).sc,
      xdr.ScVal.scvMap(
        policies.map(([a, p]) => new xdr.ScMapEntry({ key: sc.address(a), val: p.sc })),
      ),
    ]),
    text: `add-rule|${scope.text}|${hexOf(name)}|${until ?? "-"}|${listOf(signers).text}|${policies.length === 0 ? "-" : policies.map(([a, p]) => `${a}=${p.text}`).join(",")}`,
  });
  {
    const rule = newRule(
      scopeDefault,
      "governance",
      undefined,
      [edSigner(), passkey()],
      [[thresholdPolicy, thresholdParams(2)]],
    );
    add(rule.call, "add-rule-threshold", rule.text);
  }
  {
    const signers = [edSigner(), delSigner(), passkey()];
    const rule = newRule(
      scopeCall(token),
      "payroll",
      r.range(1_000_000, 90_000_000),
      [],
      [
        [weightedPolicy, weightedParams(3, signers, [1, 2, 3])],
        [limitPolicy, limitParams((1n << 100n) + 7n, r.range(1, 5_000_000))],
      ],
    );
    add(rule.call, "add-rule-weighted-and-limit", rule.text);
  }
  {
    const hash = r.bytes(32);
    const created: Said = {
      sc: vec(sc.symbol("CreateContract"), xdr.ScVal.scvBytes(hash)),
      text: `create:${hexOf(hash)}`,
    };
    const deploy = newRule(created, "deploy", undefined, [edSigner()], []);
    add(deploy.call, "add-rule-create-contract", deploy.text);
    const owner = cAddress(r);
    const tag = "salt-1";
    const ref = newRule(
      {
        sc: vec(
          sc.symbol("CreateContractExternalRef"),
          sc.address(owner),
          xdr.ScVal.scvString(tag),
        ),
        text: `ref:${owner}:${hexOf(tag)}`,
      },
      "ref",
      undefined,
      [],
      [],
    );
    add(ref.call, "add-rule-create-external-ref", ref.text);
  }
  {
    const order = newRule(
      scopeCall(token),
      "rent",
      undefined,
      [],
      [[orderPolicy, orderParamsSaid()]],
    );
    add(order.call, "standing-order-create", order.text);
  }
  // Policies added to and removed from a rule.
  for (const [tag, policy, make] of [
    ["add-policy-threshold", thresholdPolicy, () => thresholdParams(r.range(1, 9))],
    ["add-policy-limit", limitPolicy, () => limitParams(r.big(60) + 1n, r.range(1, 5_000_000))],
    ["add-policy-order", orderPolicy, orderParamsSaid],
    [
      "add-policy-weighted",
      weightedPolicy,
      () => weightedParams(2, [edSigner(), delSigner()], [1, 1]),
    ],
  ] as const) {
    const id = ruleId();
    const p = make();
    add(
      accountCall(account, "add_policy", [u32(id), sc.address(policy), p.sc]),
      tag,
      `add-policy|${id}|${policy}|${p.text}`,
    );
  }
  {
    const id = ruleId();
    const policyId = r.range(0, 9);
    add(
      accountCall(account, "remove_policy", [u32(id), u32(policyId)]),
      "remove-policy",
      `remove-policy|${id}|${policyId}`,
    );
  }
  // Thresholds and limits go through the account's execute, which makes the same call again as its
  // sub-invocation: that one is not reported twice.
  const liveRule = (id: number, signers: Said[]): Said =>
    ruleStruct({
      id,
      scope: scopeCall(token),
      name: "payroll",
      until: r.range(1_000_000, 90_000_000),
      signers,
      signerIds: signers.map((_, i) => i),
      policies: [thresholdPolicy],
      policyIds: [0],
    });
  const setThreshold = (policy: string, n: number, rule: Said, who: string, subs = true): Call =>
    accountCall(
      account,
      "execute",
      [sc.address(policy), sc.symbol("set_threshold"), vec(u32(n), rule.sc, sc.address(who))],
      subs
        ? [
            {
              contract: policy,
              function: "set_threshold",
              args: [u32(n), rule.sc, sc.address(who)],
            },
          ]
        : [],
    );
  {
    const rule = liveRule(ruleId(), [edSigner(), edSigner()]);
    const n = r.range(1, 5);
    add(
      setThreshold(thresholdPolicy, n, rule, account),
      "set-threshold",
      `set-threshold|${thresholdPolicy}|${n}|${account}|${rule.text}`,
    );
    add(
      setThreshold(weightedPolicy, n, rule, account),
      "set-threshold-weighted",
      `set-threshold|${weightedPolicy}|${n}|${account}|${rule.text}`,
    );
    add(
      setThreshold(thresholdPolicy, n, rule, account, false),
      "set-threshold-without-sub-invocation",
      `set-threshold|${thresholdPolicy}|${n}|${account}|${rule.text}`,
    );
    // A sub-invocation that is not the declared call is a call of its own, and is not read.
    add(
      {
        ...setThreshold(thresholdPolicy, n, rule, account, false),
        subs: [
          {
            contract: thresholdPolicy,
            function: "set_threshold",
            args: [u32(n + 1), rule.sc, sc.address(account)],
          },
        ],
      },
      "set-threshold-sub-invocation-differs",
      `set-threshold|${thresholdPolicy}|${n}|${account}|${rule.text};notread|${thresholdPolicy}|set_threshold`,
    );
    const elsewhere = cAddress(r);
    add(
      setThreshold(thresholdPolicy, n, rule, elsewhere),
      "set-threshold-other-account",
      `set-threshold|${thresholdPolicy}|${n}|${elsewhere}|${rule.text}`,
    );
  }
  {
    const rule = liveRule(ruleId(), [edSigner()]);
    const amount = r.big(70) + 1n;
    const args = [sc.i128(amount), rule.sc, sc.address(account)];
    add(
      accountCall(
        account,
        "execute",
        [sc.address(limitPolicy), sc.symbol("set_spending_limit"), vec(...args)],
        [{ contract: limitPolicy, function: "set_spending_limit", args }],
      ),
      "set-limit",
      `set-limit|${limitPolicy}|${amount}|${account}|${rule.text}`,
    );
  }
  // The weight of one signer of a weighted policy goes through execute as well.
  {
    const rule = liveRule(ruleId(), [edSigner(), edSigner()]);
    const who = edSigner();
    const weight = r.range(1, 9);
    const weightCall = (policy: string, args: xdr.ScVal[]): Call =>
      accountCall(
        account,
        "execute",
        [sc.address(policy), sc.symbol("set_signer_weight"), vec(...args)],
        [{ contract: policy, function: "set_signer_weight", args }],
      );
    const args = [who.sc, u32(weight), rule.sc, sc.address(account)];
    add(
      weightCall(weightedPolicy, args),
      "set-signer-weight",
      `set-weight|${weightedPolicy}|${who.text}|${weight}|${account}|${rule.text}`,
    );
    // The plain threshold policy has no such setter, and a weight that is not a u32 is not read.
    add(
      weightCall(thresholdPolicy, args),
      "set-signer-weight-wrong-policy",
      `notread|${account}|execute`,
    );
    add(
      weightCall(weightedPolicy, [who.sc, sc.i128(BigInt(weight)), rule.sc, sc.address(account)]),
      "set-signer-weight-wrong-shape",
      `notread|${account}|execute`,
    );
  }
  // What a stored summary can lie about: the same call with another key or another threshold in
  // the bytes. The reading names what the bytes say.
  {
    const honest = edSigner();
    const forged = edSigner();
    const id = ruleId();
    add(
      accountCall(account, "add_signer", [u32(id), honest.sc]),
      "summary-differs-signer-key-honest",
      `add-signer|${id}|${honest.text}`,
    );
    add(
      accountCall(account, "add_signer", [u32(id), forged.sc]),
      "summary-differs-signer-key-forged",
      `add-signer|${id}|${forged.text}`,
    );
    const rule = liveRule(id, [honest]);
    add(
      setThreshold(thresholdPolicy, 2, rule, account),
      "summary-differs-threshold-honest",
      `set-threshold|${thresholdPolicy}|2|${account}|${rule.text}`,
    );
    add(
      setThreshold(thresholdPolicy, 1, rule, account),
      "summary-differs-threshold-forged",
      `set-threshold|${thresholdPolicy}|1|${account}|${rule.text}`,
    );
  }
  // Calls and contracts that are not read.
  const other = cAddress(r);
  add(
    accountCall(account, "upgrade", [xdr.ScVal.scvBytes(r.bytes(32))]),
    "unknown-function-on-account",
    `notread|${account}|upgrade`,
  );
  add(
    { contract: other, function: "set_admin", args: [sc.address(gAddress(r))] },
    "unknown-function-on-other-contract",
    `notread|${other}|set_admin`,
  );
  {
    const unknownPolicy = cAddress(r);
    const rule = newRule(scopeDefault, "x", undefined, [], [[unknownPolicy, thresholdParams(1)]]);
    add(rule.call, "unknown-policy-contract-in-new-rule", `notread|${account}|add_context_rule`);
    add(
      accountCall(account, "add_policy", [
        u32(1),
        sc.address(unknownPolicy),
        thresholdParams(1).sc,
      ]),
      "unknown-policy-contract-added",
      `notread|${account}|add_policy`,
    );
    add(
      setThreshold(unknownPolicy, 1, liveRule(3, [edSigner()]), account),
      "unknown-policy-contract-set-threshold",
      `notread|${account}|execute`,
    );
  }
  {
    // An execute that declares a function the pinned policy has no setter of.
    const rule = liveRule(3, [edSigner()]);
    add(
      accountCall(
        account,
        "execute",
        [
          sc.address(thresholdPolicy),
          sc.symbol("set_admin"),
          vec(u32(1), rule.sc, sc.address(account)),
        ],
        [],
      ),
      "execute-unknown-function-on-policy",
      `notread|${account}|execute`,
    );
  }
  // Arguments that are not the shape the contract declares.
  add(
    accountCall(account, "add_signer", [sc.u64(3n), edSigner().sc]),
    "malformed-rule-id",
    `notread|${account}|add_signer`,
  );
  add(
    accountCall(account, "add_signer", [u32(3), vec(sc.symbol("Delegated"))]),
    "malformed-signer",
    `notread|${account}|add_signer`,
  );
  add(
    accountCall(account, "add_signer", [u32(3), vec(sc.symbol("External"), sc.address(verifier))]),
    "malformed-signer-key-missing",
    `notread|${account}|add_signer`,
  );
  add(
    accountCall(account, "remove_signer", [u32(3)]),
    "malformed-remove-signer-arguments",
    `notread|${account}|remove_signer`,
  );
  add(
    accountCall(account, "add_policy", [
      u32(2),
      sc.address(thresholdPolicy),
      mapOf([
        ["threshold", u32(2)],
        ["memo", u32(1)],
      ]),
    ]),
    "malformed-threshold-parameters-extra-field",
    `notread|${account}|add_policy`,
  );
  add(
    accountCall(account, "add_policy", [
      u32(2),
      sc.address(limitPolicy),
      mapOf([
        ["period_ledgers", u32(5)],
        ["spending_limit", sc.i64(5n)],
      ]),
    ]),
    "malformed-limit-parameters-wrong-type",
    `notread|${account}|add_policy`,
  );
  {
    const rule = liveRule(3, [edSigner()]);
    add(
      accountCall(
        account,
        "execute",
        [
          sc.address(thresholdPolicy),
          sc.symbol("set_threshold"),
          vec(sc.i128(2n), rule.sc, sc.address(account)),
        ],
        [],
      ),
      "malformed-threshold-not-u32",
      `notread|${account}|execute`,
    );
    const broken = mapOf([
      ["context_type", scopeDefault.sc],
      ["id", u32(1)],
    ]);
    add(
      accountCall(
        account,
        "execute",
        [
          sc.address(thresholdPolicy),
          sc.symbol("set_threshold"),
          vec(u32(2), broken, sc.address(account)),
        ],
        [],
      ),
      "malformed-rule-struct",
      `notread|${account}|execute`,
    );
  }
  // Several changes in one entry with a payment among them, and a call under a contract creation.
  {
    const a = edSigner();
    const b = delSigner();
    const to = gAddress(r);
    const amount = 5n + r.big(30);
    add(
      accountCall(
        account,
        "execute",
        [],
        [
          accountCall(account, "add_signer", [u32(1), a.sc]),
          transfer(token, account, to, sc.i128(amount)),
          accountCall(account, "remove_signer", [u32(1), u32(4)]),
          accountCall(
            account,
            "add_signer",
            [u32(2), b.sc],
            [accountCall(account, "remove_context_rule", [u32(9)])],
          ),
        ],
      ),
      "several-changes-and-a-payment",
      `notread|${account}|execute;add-signer|1|${a.text};remove-signer|1|4;add-signer|2|${b.text};remove-rule|9`,
    );
  }
  {
    const tags = ["governance-change", "contract-creation"];
    const choices = entryChoices(r, tags);
    const s = edSigner();
    const call = accountCall(account, "add_signer", [u32(1), s.sc]);
    out.push({
      kind: "smart",
      input: {
        passphrase: r.pick(passphrases),
        ruleIds: [0, 0],
        accountEntry: entryUnderCreation(account, [call], choices, r),
      },
      tags,
      governance: `notread|host|create;add-signer|1|${s.text}`,
    });
  }
  return out;
}

const rawKey = (r: Rng): string => StrKey.encodeEd25519PublicKey(r.bytes(32));

interface OptionsSaid {
  readonly source?: string;
  readonly inflation?: string;
  readonly clear?: string;
  readonly set?: string;
  readonly master?: string;
  readonly low?: string;
  readonly med?: string;
  readonly high?: string;
  readonly home?: string;
  readonly signer?: string;
}

const optionsLine = (o: OptionsSaid): string =>
  `set-options|${o.source ?? "-"}|inflation:${o.inflation ?? "-"}|clear:${o.clear ?? "-"}|set:${o.set ?? "-"}|master:${o.master ?? "-"}|low:${o.low ?? "-"}|med:${o.med ?? "-"}|high:${o.high ?? "-"}|home:${o.home ?? "-"}|signer:${o.signer ?? "-"}`;

/**
 * Classic transactions that change the account or are not payments: the operations of the
 * product's own multisig changes and the ones around them, each with the line the reading must give.
 */
export function governanceClassicCases(seed: string): GeneratedVector[] {
  const r = new Rng(`${seed}-governance-classic`);
  const ctx = classicContext(r);
  const out: GeneratedVector[] = [];
  const add = (operations: xdr.Operation[], tag: string, governance: string): void => {
    const passphrase = r.pick(passphrases);
    const built = buildClassicProposal({
      account: ctx.account,
      accountSequence: ctx.sequence.toString(),
      operations,
      networkPassphrase: passphrase,
      minTime: 0,
      maxTime: r.range(1_800_000_000, 2_100_000_000),
      baseFee: "100",
    });
    ctx.sequence += 1n;
    out.push({
      kind: "classic",
      input: { passphrase, envelope: built.txXdr },
      tags: ["governance-change", tag],
      governance,
    });
  };
  const key = rawKey(r);
  add(
    [Operation.setOptions({ signer: { ed25519PublicKey: key, weight: 2 } })],
    "add-signer",
    optionsLine({ signer: `${key}:2` }),
  );
  const gone = rawKey(r);
  add(
    [Operation.setOptions({ signer: { ed25519PublicKey: gone, weight: 0 } })],
    "remove-signer",
    optionsLine({ signer: `${gone}:0` }),
  );
  add(
    [Operation.setOptions({ masterWeight: 0, lowThreshold: 1, medThreshold: 2, highThreshold: 3 })],
    "thresholds-and-master",
    optionsLine({ master: "0", low: "1", med: "2", high: "3" }),
  );
  add(
    [Operation.setOptions({ masterWeight: 255, highThreshold: 255 })],
    "thresholds-at-the-edge",
    optionsLine({ master: "255", high: "255" }),
  );
  const pre = r.bytes(32);
  add(
    [Operation.setOptions({ signer: { preAuthTx: pre, weight: 1 } })],
    "add-pre-authorised-transaction-signer",
    optionsLine({ signer: `${StrKey.encodePreAuthTx(pre)}:1` }),
  );
  const hashX = r.bytes(32);
  add(
    [Operation.setOptions({ signer: { sha256Hash: hashX, weight: 1 } })],
    "add-hash-signer",
    optionsLine({ signer: `${StrKey.encodeSha256Hash(hashX)}:1` }),
  );
  const signedPayload = new xdr.SignerKeyEd25519SignedPayload({
    ed25519: r.bytes(32),
    payload: r.bytes(12),
  });
  const signedPayloadText = StrKey.encodeSignedPayload(signedPayload.toXDR());
  add(
    [Operation.setOptions({ signer: { ed25519SignedPayload: signedPayloadText, weight: 4 } })],
    "add-signed-payload-signer",
    optionsLine({ signer: `${signedPayloadText}:4` }),
  );
  const dest = rawKey(r);
  add(
    [
      Operation.setOptions({
        inflationDest: dest,
        homeDomain: "example.org",
        setFlags: 1,
        clearFlags: 2,
      }),
    ],
    "inflation-destination-home-domain-flags",
    optionsLine({ inflation: dest, home: hexOf("example.org"), set: "1", clear: "2" }),
  );
  const source = ctx.account;
  add(
    [
      Operation.setOptions({ source, lowThreshold: 4 }),
      Operation.bumpSequence({ source, bumpTo: "7" }),
    ],
    "operation-sources",
    `${optionsLine({ source, low: "4" })};bump-sequence|${source}|7`,
  );
  add(
    [Operation.setOptions({ lowThreshold: 1 }), Operation.bumpSequence({ bumpTo: "123456789012" })],
    "bump-sequence",
    `${optionsLine({ low: "1" })};bump-sequence|-|123456789012`,
  );
  // Payments and account creations are not changes; everything else that is not read says so.
  const to = rawKey(r);
  add(
    [
      Operation.payment({ destination: to, asset: Asset.native(), amount: "10" }),
      Operation.createAccount({ destination: rawKey(r), startingBalance: "5" }),
    ],
    "payments-only",
    "-",
  );
  add(
    [
      Operation.payment({ destination: to, asset: Asset.native(), amount: "10" }),
      Operation.manageData({ name: "k", value: "v" }),
      Operation.changeTrust({ asset: new Asset("USD", rawKey(r)) }),
      Operation.accountMerge({ destination: rawKey(r) }),
      Operation.inflation(),
      Operation.setOptions({ lowThreshold: 9 }),
    ],
    "operations-not-read",
    `notread|op|managedata;notread|op|changetrust;notread|op|accountmerge;notread|op|inflation;${optionsLine({ low: "9" })}`,
  );
  add(
    [
      Operation.pathPaymentStrictSend({
        sendAsset: Asset.native(),
        sendAmount: "5",
        destination: to,
        destAsset: new Asset("USD", rawKey(r)),
        destMin: "1",
        path: [],
      }),
    ],
    "path-payment-not-read",
    "notread|op|pathpaymentstrictsend",
  );
  return out;
}

/** Everything in the published file, in order: curated cases, then seeded ones. */
export function publishedCases(seed: string): GeneratedVector[] {
  const r = new Rng(seed);
  const out = curated(r);
  for (let i = 0; i < 30; i++) out.push({ kind: "digest", ...digestCase(r) });
  for (let i = 0; i < 24; i++) out.push(...proposalCase(r, `s${pad(i, 2)}`, "smart"));
  for (let i = 0; i < 18; i++) out.push(...proposalCase(r, `c${pad(i, 2)}`, "classic"));
  out.push(...orderCases(seed));
  out.push(...governanceCases(seed), ...governanceClassicCases(seed));
  return out;
}

/** Number the cases and fill in the answers the reference gives. */
export function toVectors(cases: readonly GeneratedVector[]): Vector[] {
  const counts: Record<string, number> = {};
  return cases.map((c) => {
    counts[c.kind] = (counts[c.kind] ?? 0) + 1;
    const tags = [...new Set(c.tags)];
    const expected = referenceAnswer(c.kind, c.input);
    if (c.governance !== undefined && expected.governance !== c.governance) {
      throw new Error(
        `${c.tags.join(" ")}: the governance reading is ${expected.governance}, the case was built to give ${c.governance}`,
      );
    }
    return {
      id: `${c.kind}-${pad(counts[c.kind] as number, 3)}`,
      kind: c.kind,
      ...(c.proposal === undefined ? {} : { proposal: c.proposal, chunk: c.chunk as number }),
      tags,
      input: c.input,
      expected,
    };
  });
}
