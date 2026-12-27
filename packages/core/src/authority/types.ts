// The shapes of the authority map and the signer-loss drill. Everything here is plain data: no
// bigint, no Uint8Array, so a map or a drill can be printed as JSON as it is.
import type { SharedAddress } from "../accounts/one-person.js";
import type { GovernFinding } from "../govern/types.js";

export type MapSignerKind =
  /** An Ed25519 key (a classic key, or an Ed25519 key behind the shared verifier). */
  | "key"
  | "passkey"
  /** A key checked by a verifier contract that is not the Ed25519 or the WebAuthn one. */
  | "verifier-key"
  | "delegated-account"
  | "delegated-contract"
  /** Classic: a hash(x) signer, which can only be satisfied by revealing a preimage. */
  | "hash"
  /** Classic: a pre-authorized transaction, good for one transaction only. */
  | "pre-authorized"
  | "other";

/** One signer of the treasury, whatever rule or threshold it appears in. */
export interface MapSigner {
  /** A G address for a classic account; `signerId` text for a smart treasury. */
  readonly id: string;
  readonly label: string;
  readonly kind: MapSignerKind;
  /** The G address whose key stands for this signer, when the chain says so. A passkey has none. */
  readonly address?: string;
  /** False when the signer cannot give an ordinary approval: it counts for nothing in any group. */
  readonly canApprove: boolean;
  /** Why it cannot approve, or why it deserves a second look (an unreviewed verifier, a contract). */
  readonly note?: string;
}

/** A signer inside one route, with the weight its approval carries (1 where the route counts approvals). */
export interface RouteMember {
  readonly id: string;
  readonly weight: number;
}

export type AuthorityRouteStatus =
  /** Can authorize now, if enough of its signers agree. */
  | "usable"
  /** Can never authorize anything as it stands (ended, no signers, a threshold out of reach). */
  | "unusable"
  /** A policy this product cannot read decides: never counted, never guessed. */
  | "unknown";

/** A spending limit as the policy stores it. */
export interface RouteSpendLimit {
  /** Base units, as text (an amount can pass 2^53). */
  readonly amount: string;
  /** The amount in token units with its symbol when the token's decimals are known, else base units. */
  readonly display: string;
  readonly periodLedgers: number;
  /** The period in words, about five seconds a ledger. */
  readonly period: string;
  /**
   * What the period has already spent under this limit, read from the policy by the code the payout
   * preflight uses. Absent when it could not be read; `spentWhy` then says so.
   */
  readonly spent?: {
    /** Base units, as text. */
    readonly amount: string;
    /** In token units with the symbol when known. */
    readonly display: string;
    /** What is left under the limit now, never below zero. */
    readonly leftDisplay: string;
    /** The ledger the figure is as of. */
    readonly ledger: number;
  };
  readonly spentWhy?: string;
}

/** What a standing order's rule lets anyone send, as the policy reports it. */
export interface RouteOrder {
  readonly token: string;
  readonly payee: string;
  /** Base units, as text. */
  readonly amount: string;
  /** The amount in token units with its symbol when the decimals are known, else base units. */
  readonly display: string;
  readonly periodSeconds: string;
  readonly payments: number;
  readonly paymentsLeft: number;
  /** The close time from which the next payment may be sent, seconds, as text. */
  readonly nextDue: string;
  /** "anyone may send exactly X to P, no sooner than every N, M left, ...", the sentence everywhere else uses. */
  readonly text: string;
}

/**
 * One way to get something authorized: a context rule of a smart treasury, or one threshold of a
 * classic account. A rule that covers several capabilities (a Default rule) is one route that
 * several capabilities list.
 */
export interface AuthorityRoute {
  /** `rule:<id>` for a smart treasury, `threshold:<low|medium|high>` for a classic account. */
  readonly id: string;
  readonly title: string;
  readonly ruleId?: number;
  /** What the rule covers, in words (a smart treasury). */
  readonly scope?: string;
  readonly status: AuthorityRouteStatus;
  /** Why it is unusable or unknown. */
  readonly why?: string;
  /** What it asks for, in a sentence. */
  readonly requirement: string;
  /** The total weight (or the number of approvals) that must be reached; null when it cannot be read. */
  readonly need: number | null;
  /** Whether `need` counts weight (classic, weighted rules) or approvals. */
  readonly unit: "weight" | "approvals";
  readonly members: readonly RouteMember[];
  /** Last ledger the rule is valid for; null when it never ends. Always null for a classic account. */
  readonly validUntil: number | null;
  /** Absent means no limit. */
  readonly limit?: RouteSpendLimit;
  /** The capabilities this route grants. */
  readonly grants: readonly string[];
  /** Shared keys among its signers, only where there are any. */
  readonly people?: RoutePeople;
  readonly notes: readonly string[];
  /** Set for a standing order's rule: nobody signs for it, anyone may send the payment it allows. */
  readonly order?: RouteOrder;
  /** The fewest signers that can meet it alone (null when it cannot be met). */
  readonly fewest: number | null;
  readonly groups: readonly (readonly string[])[];
  readonly groupCount: number;
  readonly groupsExact: boolean;
  readonly aloneKeys: readonly string[];
}

/** The existing one-person check on a route, for the slots that share a key. */
export interface RoutePeople {
  readonly shared: readonly SharedAddress[];
  /** The fewest people who can meet it, counting every slot a person holds; null for a weighted route. */
  readonly fewestPeople: number | null;
  /** One person holds enough slots to meet it alone while it names more than one approval. */
  readonly alone: boolean;
}

export type AuthorityCapabilityKind =
  | "governance"
  | "move-token"
  | "batch"
  | "call-contract"
  | "deploy"
  | "any-call"
  | "payments"
  | "signers"
  | "low"
  /** A payment anyone may send under a standing order: no signature is asked for it. */
  | "standing-order";

/** Something the treasury's signers can get done, and who can do it. */
export interface AuthorityCapability {
  readonly id: string;
  readonly title: string;
  readonly kind: AuthorityCapabilityKind;
  /** AuthorityRoute ids that grant it, usable or not. */
  readonly routes: readonly string[];
  /** Some usable route has no spending limit (only for what moves tokens). */
  readonly unlimited: boolean;
  /**
   * False when a route this product cannot read could also grant it. Then the groups and the
   * single keys are at least what the readable routes give, and no key's loss is certain to stop it.
   */
  readonly complete: boolean;
  /** At least one usable route exists. */
  readonly possible: boolean;
  /** The fewest signers in any group that can do it; null when nobody can. */
  readonly fewest: number | null;
  /** The groups of that size, up to 12 of them. */
  readonly groups: readonly (readonly string[])[];
  /** How many groups of that size there are; a lower bound unless `groupsExact`. */
  readonly groupCount: number;
  readonly groupsExact: boolean;
  /** Signers whose key can do it alone (counting every slot the same key holds). */
  readonly aloneKeys: readonly string[];
  /** Signers whose loss alone stops it, as far as the readable routes go. */
  readonly lossStopsKeys: readonly string[];
}

/** A signer and the capabilities it matters for. */
export interface AuthorityKeyFact {
  readonly id: string;
  readonly label: string;
  readonly capabilities: readonly string[];
}

/** What a classic account's threshold decides, with the operations that fall under it. */
export interface ThresholdRow {
  readonly category: "low" | "medium" | "high";
  readonly threshold: number;
  /** Weight actually asked for (a threshold of 0 still asks for one signature). */
  readonly required: number;
  readonly operations: readonly string[];
}

/** What a treasury can pay out of one token without anyone signing for each payment: the limit plus every order. */
export interface SpendingPower {
  readonly token: string;
  readonly text: string;
}

export interface AuthorityMap {
  readonly kind: "classic" | "smart";
  readonly account: string;
  /** Smart treasury: the ledger the rules were judged at. */
  readonly ledger?: number;
  /** Smart treasury with standing orders: what it can pay out of each token they pay, per period. */
  readonly spendingPower?: readonly SpendingPower[];
  readonly signers: readonly MapSigner[];
  readonly routes: readonly AuthorityRoute[];
  readonly capabilities: readonly AuthorityCapability[];
  /** Classic account: the three thresholds. */
  readonly thresholds?: readonly ThresholdRow[];
  /** Every single key that can do something alone. */
  readonly aloneKeys: readonly AuthorityKeyFact[];
  /** Every single key whose loss stops something. */
  readonly lossStops: readonly AuthorityKeyFact[];
  /** Said once, in plain words: what the map could not read. */
  readonly notes: readonly string[];
}

// ---------------------------------------------------------------- the drill

export interface DrillLostKey {
  readonly id: string;
  readonly label: string;
  /** Lost because it is the same key as one that was named. */
  readonly sameKeyAs?: string;
}

export interface DrillCapability {
  readonly id: string;
  readonly title: string;
  /** Somebody could do it before any key was lost. */
  readonly wasPossible: boolean;
  /** `unknown`: no readable route is met, but a route this product cannot read might be. */
  readonly status: "remains" | "gone" | "unknown";
  readonly why: string;
}

export interface DrillRecovery {
  readonly possible: boolean;
  readonly reason: string;
}

/** A change to one smart rule, as the draft proposes it. */
export interface DraftOp {
  readonly kind: "remove-signer" | "add-signer" | "set-threshold";
  readonly ruleId: number;
  /** A signer id, for remove-signer and add-signer. */
  readonly signer?: string;
  readonly threshold?: number;
}

/** What the existing govern planner would build, as a dry run. Nothing is signed, proposed or sent. */
export interface RecoveryDraft {
  /** `ready`: the planner built it. `refused`: the planner refused it. `empty`: no rule could be drafted. */
  readonly status: "ready" | "refused" | "empty";
  /** One line per call (smart) or operation (classic), as the planner words them. */
  readonly steps: readonly string[];
  readonly findings: readonly GovernFinding[];
  readonly critical: boolean;
  readonly refused: readonly string[];
  /** What the draft leaves undone, in plain words. */
  readonly notes: readonly string[];
  /** Classic: the change given to the planner. */
  readonly classic?: {
    readonly removeSigners: readonly string[];
    readonly addSigners: readonly { readonly key: string; readonly weight: number }[];
    readonly masterWeight?: number;
    readonly thresholds?: {
      readonly low?: number;
      readonly medium?: number;
      readonly high?: number;
    };
  };
  /** Smart: the calls given to the planner, and the rule that authorizes them. */
  readonly smart?: { readonly via: number; readonly ops: readonly DraftOp[] };
}

export interface Drill {
  readonly lost: readonly DrillLostKey[];
  /** Names that match no signer of the treasury. */
  readonly notFound: readonly string[];
  readonly capabilities: readonly DrillCapability[];
  /** Ids of the capabilities that remain, are gone, or cannot be told. */
  readonly remains: readonly string[];
  readonly gone: readonly string[];
  readonly unknown: readonly string[];
  readonly recovery: DrillRecovery;
  /** The plain sentences a person reads. */
  readonly summary: readonly string[];
  /** Present when recovery is possible and the lost keys sit in something the planner can change. */
  readonly draft?: RecoveryDraft;
}

/** Losing one key, summarised. */
export interface KeyDrillRow {
  readonly id: string;
  readonly label: string;
  /** Other signers that are the same key (lost with it). */
  readonly sameKey: readonly string[];
  /** Capabilities that were possible and are gone without this key. */
  readonly stops: readonly string[];
  readonly unknown: readonly string[];
  readonly recoveryPossible: boolean;
}

export interface EachKeyDrill {
  readonly rows: readonly KeyDrillRow[];
  /** Signers whose loss alone stops something. */
  readonly stoppers: readonly string[];
  /** Signers whose loss alone ends the treasury's ability to change itself. */
  readonly freezers: readonly string[];
}

/** A replacement key the recovery draft adds in the same change. */
export interface ReplacementKey {
  /** A G address. */
  readonly key: string;
  /** Classic only; a smart treasury's plain threshold rules count approvals, not weight. Default 1. */
  readonly weight?: number;
}

export interface DrillOptions {
  /**
   * Lower a threshold that the remaining signers could never meet. Without it nothing is lowered:
   * a classic change that leaves a threshold out of reach is refused, and a smart rule that would be
   * stuck is reported and left alone.
   */
  readonly allowLowering?: boolean;
  readonly replaceWith?: readonly ReplacementKey[];
}
