import { StrKey, type xdr } from "@stellar/stellar-sdk";

/**
 * Human-readable meaning of the error codes the OpenZeppelin smart account, its
 * policies and verifiers can return, plus the generic host errors seen in
 * simulations. Codes come from stellar-contracts 0.8.0 (accounts package).
 */
export interface ExplainedError {
  readonly kind: "contract" | "host" | "unknown";
  readonly code?: number;
  readonly name: string;
  readonly message: string;
  readonly origin?: string;
}

interface Entry {
  readonly name: string;
  readonly origin: string;
  readonly message: string;
}

const e = (name: string, origin: string, message: string): Entry => ({ name, origin, message });

const ACCOUNT = "smart account";
const ORDER = "standing order policy";
const CONTRACT_ERRORS: ReadonlyMap<number, Entry> = new Map([
  [
    3000,
    e("ContextRuleNotFound", ACCOUNT, "The chosen context rule does not exist on this account."),
  ],
  [
    3002,
    e(
      "UnvalidatedContext",
      ACCOUNT,
      "No selected rule accepts this call. The rule may have expired, the policies refused it, or the call is not covered by the rule.",
    ),
  ],
  [3003, e("ExternalVerificationFailed", ACCOUNT, "A signature failed verification.")],
  [3004, e("NoSignersAndPolicies", ACCOUNT, "A rule needs at least one signer or one policy.")],
  [3005, e("PastValidUntil", ACCOUNT, "The expiry of the rule is already in the past.")],
  [3006, e("SignerNotFound", ACCOUNT, "That signer is not part of the rule.")],
  [3007, e("DuplicateSigner", ACCOUNT, "That signer is already part of the rule.")],
  [3008, e("PolicyNotFound", ACCOUNT, "That policy is not installed on the rule.")],
  [3009, e("DuplicatePolicy", ACCOUNT, "That policy is already installed on the rule.")],
  [3010, e("TooManySigners", ACCOUNT, "A rule can hold at most 15 signers.")],
  [3011, e("TooManyPolicies", ACCOUNT, "A rule can hold at most 5 policies.")],
  [3012, e("MathOverflow", ACCOUNT, "An internal counter overflowed.")],
  [3013, e("KeyDataTooLarge", ACCOUNT, "The external signer key data is too large.")],
  [
    3014,
    e(
      "ContextRuleIdsLengthMismatch",
      ACCOUNT,
      "The number of rule ids does not match the number of authorization contexts in the call.",
    ),
  ],
  [3015, e("NameTooLong", ACCOUNT, "The rule name is too long.")],
  [
    3016,
    e(
      "UnauthorizedSigner",
      ACCOUNT,
      "A signer in the signature set is not part of any selected rule.",
    ),
  ],
  [
    3017,
    e(
      "DelegatedSignerIsContextContract",
      ACCOUNT,
      "A delegated signer is the contract being called, which is not allowed.",
    ),
  ],
  [3018, e("SelfDelegatedSigner", ACCOUNT, "The account cannot be a delegated signer of itself.")],
  [
    3110,
    e("SignaturePayloadInvalid", "webauthn verifier", "The signed payload has the wrong length."),
  ],
  [
    3111,
    e("ClientDataTooLong", "webauthn verifier", "The passkey client data is longer than 1 KB."),
  ],
  [3112, e("JsonParseError", "webauthn verifier", "The passkey client data is not valid JSON.")],
  [
    3113,
    e("TypeFieldInvalid", "webauthn verifier", "The passkey client data type is not webauthn.get."),
  ],
  [
    3114,
    e(
      "ChallengeInvalid",
      "webauthn verifier",
      "The passkey challenge does not match the digest being authorized.",
    ),
  ],
  [
    3115,
    e("AuthDataFormatInvalid", "webauthn verifier", "The passkey authenticator data is malformed."),
  ],
  [3116, e("PresentBitNotSet", "webauthn verifier", "The passkey did not report user presence.")],
  [
    3117,
    e("VerifiedBitNotSet", "webauthn verifier", "The passkey did not report user verification."),
  ],
  [
    3118,
    e(
      "BackupEligibilityAndStateNotSet",
      "webauthn verifier",
      "The passkey backup flags are inconsistent.",
    ),
  ],
  [3119, e("KeyDataInvalid", "webauthn verifier", "The passkey key data is malformed.")],
  [3300, e("NotInstalled", ORDER, "No standing order is stored for this treasury and rule.")],
  [3301, e("AlreadyInstalled", ORDER, "This rule already holds a standing order.")],
  [
    3302,
    e("OnlyCallContractAllowed", ORDER, "A standing order works only on a rule for one token."),
  ],
  [3303, e("NotAllowed", ORDER, "The standing order does not allow this call.")],
  [
    3304,
    e(
      "WrongPayee",
      ORDER,
      "The payment goes to someone other than the order's payee (a memo id counts).",
    ),
  ],
  [3305, e("WrongAmount", ORDER, "The payment is not exactly the order's amount.")],
  [3306, e("InvalidOrder", ORDER, "The order's terms are not acceptable to the contract.")],
  [3307, e("RuleHasSigners", ORDER, "A standing order's rule must have no signers.")],
  [3308, e("RuleHasOtherPolicies", ORDER, "A standing order must be the only policy of its rule.")],
  [3309, e("Finished", ORDER, "The standing order has made all of its payments.")],
  [3310, e("NotDue", ORDER, "The standing order's next payment is not due yet.")],
  [
    3311,
    e(
      "OncePerLedger",
      ORDER,
      "A standing order payment was already made by this treasury in this ledger: try again in the next ledger.",
    ),
  ],
  [3312, e("MathOverflow", ORDER, "A number in the standing order overflowed.")],
  [
    3313,
    e(
      "BeyondEntryLifetimeLimit",
      ORDER,
      "The network cannot keep the order's stored entry alive for that long: shorten the period or the wait for the first payment.",
    ),
  ],
  [
    3200,
    e(
      "SmartAccountNotInstalled",
      "threshold policy",
      "The threshold policy is not installed on this rule.",
    ),
  ],
  [
    3201,
    e(
      "InvalidThreshold",
      "threshold policy",
      "The threshold is zero or larger than the number of signers.",
    ),
  ],
  [
    3202,
    e(
      "NotAllowed",
      "threshold policy",
      "Not enough signers approved. The threshold of the rule is not met.",
    ),
  ],
  [
    3203,
    e(
      "AlreadyInstalled",
      "threshold policy",
      "The threshold policy is already installed on this rule.",
    ),
  ],
  [
    3210,
    e(
      "SmartAccountNotInstalled",
      "weighted threshold policy",
      "The weighted threshold policy is not installed on this rule.",
    ),
  ],
  [
    3211,
    e(
      "InvalidThreshold",
      "weighted threshold policy",
      "The weighted threshold is zero or larger than the total weight.",
    ),
  ],
  [3212, e("MathOverflow", "weighted threshold policy", "The signer weights overflowed.")],
  [
    3213,
    e(
      "NotAllowed",
      "weighted threshold policy",
      "The approving signers do not reach the weighted threshold.",
    ),
  ],
  [
    3214,
    e(
      "AlreadyInstalled",
      "weighted threshold policy",
      "The weighted threshold policy is already installed on this rule.",
    ),
  ],
  [
    3220,
    e(
      "SmartAccountNotInstalled",
      "spending limit policy",
      "The spending limit policy is not installed on this rule.",
    ),
  ],
  [
    3221,
    e(
      "SpendingLimitExceeded",
      "spending limit policy",
      "This payment would exceed the spending limit for the current period.",
    ),
  ],
  [
    3222,
    e(
      "InvalidLimitOrPeriod",
      "spending limit policy",
      "The spending limit or its period is not valid.",
    ),
  ],
  [
    3223,
    e(
      "NotAllowed",
      "spending limit policy",
      "The spending limit policy only allows token transfers.",
    ),
  ],
  [
    3225,
    e(
      "AlreadyInstalled",
      "spending limit policy",
      "The spending limit policy is already installed on this rule.",
    ),
  ],
  [3226, e("LessThanZero", "spending limit policy", "The amount is negative.")],
  [
    3227,
    e(
      "OnlyCallContractAllowed",
      "spending limit policy",
      "A spending limit can only be installed on a rule that targets one contract.",
    ),
  ],
  [3228, e("MathOverflow", "spending limit policy", "The spending totals overflowed.")],
  [
    3230,
    e(
      "NotInstalled",
      "social recovery policy",
      "The social recovery policy is not installed on this rule.",
    ),
  ],
  [
    3238,
    e(
      "NotAllowed",
      "social recovery policy",
      "The social recovery policy does not allow this call.",
    ),
  ],
  [
    3240,
    e(
      "NotInstalled",
      "recipient guard policy",
      "The recipient guard policy is not installed on this rule.",
    ),
  ],
  [
    3243,
    e(
      "NotAllowed",
      "recipient guard policy",
      "The recipient guard policy does not allow this call.",
    ),
  ],
  [
    3245,
    e(
      "RecipientNotAllowed",
      "recipient guard policy",
      "This recipient is not on the allowed list.",
    ),
  ],
]);

const HOST_ERRORS: ReadonlyMap<string, string> = new Map([
  [
    "Auth, InvalidAction",
    "Authorization failed. A required signature or delegated entry is missing, a signer is not allowed by the selected rule, or a policy refused. The network does not say which, so check the signer set against the rule.",
  ],
  [
    "Auth, ExistingValue",
    "This authorization was already used (its nonce is consumed). A signed entry can be submitted only once.",
  ],
  [
    "Auth, InvalidInput",
    "The authorization entry is not acceptable: it may have expired, or its expiry is further away than the network allows.",
  ],
  [
    "Object, InvalidInput",
    "A value was malformed. For signature sets this usually means a map with duplicate keys or keys in the wrong order, or a corrupted signature.",
  ],
  [
    "Context, InvalidAction",
    "The call was refused by the contract environment. For a new account this is usually a signer set above the 15 signer limit or an invalid constructor argument.",
  ],
  [
    "Crypto, InvalidInput",
    "A signature did not verify. It may be corrupted, made by another key, or made over a different digest (for example after the expiry changed).",
  ],
]);

const CONTRACT_RE = /Error\(Contract, #(\d+)\)(?: raised by (C[A-Z2-7]{55}))?/;
const HOST_RE =
  /Error\((Auth|Object|Context|Crypto|Value|Budget|Storage|WasmVm|Events|Account), (\w+)\)/;

/**
 * The batch payout contract's own error codes (contracts/batch/src/lib.rs). They are
 * small numbers, so they collide with the codes of other contracts such as tokens;
 * they are only named as batch codes when the raising contract is known to be one.
 */
const BATCH_ERRORS: ReadonlyMap<number, Entry> = new Map([
  [1, e("EmptyBatch", "batch payout contract", "The batch has no payments.")],
  [
    2,
    e(
      "BatchTooLarge",
      "batch payout contract",
      "The batch has more payments than one call may carry (50).",
    ),
  ],
  [
    3,
    e("InvalidAmount", "batch payout contract", "A payment in the batch is not a positive amount."),
  ],
]);

/** Contracts whose codes are listed in CONTRACT_ERRORS: the account, the policies and the verifiers. */
const KNOWN_CODE_FLOOR = 3000;

/** Where in a failed simulation a contract error was raised. */
export interface ContractErrorSite {
  readonly code: number;
  /** The contract whose frame logged the error, when the event names one. */
  readonly contractId?: string;
}

/**
 * The innermost contract error recorded in the diagnostic events of a failed
 * simulation. The host logs an error where it is raised, then only adds generic
 * host errors (Auth, InvalidAction) as the failure unwinds through `__check_auth`
 * and the calls above it. So the first contract error in event order is the one
 * raised at the deepest call, and a later contract error means a caller replaced
 * the cause with its own code; the root cause is the first.
 */
export function contractErrorSite(
  events: readonly xdr.DiagnosticEvent[],
): ContractErrorSite | undefined {
  for (const ev of events) {
    for (const topic of ev.event.body.v0.topics) {
      if (topic.type === "scvError" && topic.error.type === "sceContract") {
        const id = ev.event.contractId;
        return {
          code: topic.error.contractCode,
          ...(id ? { contractId: StrKey.encodeContract(id.value) } : {}),
        };
      }
    }
  }
  return undefined;
}

/**
 * The innermost contract error of a failed simulation, as text `explainError`
 * understands: `Error(Contract, #N)`, followed by ` raised by C...` when the event
 * names the contract, which lets small codes be told apart by their origin. The
 * host reports a refusal inside an account's `__check_auth` only as a generic Auth
 * error; the real code (a policy refusal such as 3221, say) is in the events.
 */
export function contractErrorFromEvents(
  events: readonly xdr.DiagnosticEvent[],
): string | undefined {
  const site = contractErrorSite(events);
  if (!site) return undefined;
  return `Error(Contract, #${site.code})${site.contractId ? ` raised by ${site.contractId}` : ""}`;
}

/** The contract error code in an error text, matched exactly, or undefined. */
export function contractCodeOf(text: string): number | undefined {
  const c = CONTRACT_RE.exec(text);
  return c?.[1] === undefined ? undefined : Number(c[1]);
}

/**
 * The code the network's built-in account check reports, with no contract named, when a classic
 * account used as a Delegated signer is not satisfied (observed: an under-threshold set of keys).
 */
const HOST_ACCOUNT_AUTH_CODE = 5;

export interface ExplainOptions {
  /** Batch payout contracts of the treasury; codes 1 to 3 raised by one of them are named as batch codes. */
  readonly batchContracts?: readonly string[];
  /** Smart accounts of the call: the host logs its built-in classic account refusal (code 5) in their frame. */
  readonly accounts?: readonly string[];
}

/** Explain an error message from a simulation or a transaction result. */
export function explainError(text: string, opts: ExplainOptions = {}): ExplainedError {
  const c = CONTRACT_RE.exec(text);
  if (c?.[1] !== undefined) {
    const code = Number(c[1]);
    const raisedBy = c[2];
    const known = CONTRACT_ERRORS.get(code);
    if (known) {
      return {
        kind: "contract",
        code,
        name: known.name,
        origin: known.origin,
        message: known.message,
      };
    }
    const batch = BATCH_ERRORS.get(code);
    if (batch && code < KNOWN_CODE_FLOOR) {
      if (raisedBy !== undefined && opts.batchContracts?.includes(raisedBy)) {
        return {
          kind: "contract",
          code,
          name: batch.name,
          origin: batch.origin,
          message: batch.message,
        };
      }
      if (raisedBy !== undefined) {
        return {
          kind: "contract",
          code,
          name: "Unknown",
          message: `Contract error ${code} raised by ${raisedBy}. The batch payout contract uses this code for "${batch.name}": ${batch.message} Check that the contract is the treasury's batch contract; other contracts use this code for other errors.`,
        };
      }
    }
    if (
      code === HOST_ACCOUNT_AUTH_CODE &&
      (raisedBy === undefined || opts.accounts?.includes(raisedBy))
    ) {
      return {
        kind: "contract",
        code,
        name: "ClassicSignaturesTooLight",
        origin: "network",
        message:
          "A classic account used as a signer was refused: the keys that signed for it do not reach its medium threshold, or a key is not one of its signers. Collect enough signatures for that account, or check its signers and thresholds.",
      };
    }
    return {
      kind: "contract",
      code,
      name: "Unknown",
      message: `Contract error ${code}. It is not one of the account, policy or verifier codes this product knows.`,
    };
  }
  const h = HOST_RE.exec(text);
  if (h?.[1] !== undefined && h[2] !== undefined) {
    const key = `${h[1]}, ${h[2]}`;
    const message = HOST_ERRORS.get(key);
    return {
      kind: "host",
      name: key,
      message: message ?? `The network refused the call (${key}).`,
    };
  }
  return { kind: "unknown", name: "Unknown", message: text.split("\n")[0] ?? text };
}
