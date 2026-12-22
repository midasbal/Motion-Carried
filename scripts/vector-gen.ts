import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildClassicProposal } from "@motion-carried/core";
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

/** Everything in the published file, in order: curated cases, then seeded ones. */
export function publishedCases(seed: string): GeneratedVector[] {
  const r = new Rng(seed);
  const out = curated(r);
  for (let i = 0; i < 30; i++) out.push({ kind: "digest", ...digestCase(r) });
  for (let i = 0; i < 24; i++) out.push(...proposalCase(r, `s${pad(i, 2)}`, "smart"));
  for (let i = 0; i < 18; i++) out.push(...proposalCase(r, `c${pad(i, 2)}`, "classic"));
  out.push(...orderCases(seed));
  return out;
}

/** Number the cases and fill in the answers the reference gives. */
export function toVectors(cases: readonly GeneratedVector[]): Vector[] {
  const counts: Record<string, number> = {};
  return cases.map((c) => {
    counts[c.kind] = (counts[c.kind] ?? 0) + 1;
    const tags = [...new Set(c.tags)];
    return {
      id: `${c.kind}-${pad(counts[c.kind] as number, 3)}`,
      kind: c.kind,
      ...(c.proposal === undefined ? {} : { proposal: c.proposal, chunk: c.chunk as number }),
      tags,
      input: c.input,
      expected: referenceAnswer(c.kind, c.input),
    };
  });
}
