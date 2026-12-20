// The authority map of a classic multisig account: three thresholds, the operations under each, and
// the signers with their weights. Whether a threshold can be met comes from the shared lockout
// arithmetic in `classic/authority.ts`.
import { canSign, lockoutOf, need, signingWeight } from "../classic/authority.js";
import type {
  ClassicAccountInfo,
  ClassicSignerInfo,
  ThresholdCategory,
} from "../classic/threshold.js";
import { capabilityOf, completeRoute, holdersOf, keyFacts, type RouteSeed } from "./facts.js";
import type {
  AuthorityCapabilityKind,
  AuthorityMap,
  AuthorityRoute,
  MapSigner,
  MapSignerKind,
  RouteMember,
  ThresholdRow,
} from "./types.js";

/**
 * Which operations fall under which threshold, as the network decides it (the same rule
 * `operationCategory` applies to a transaction). `operations` names the operation kinds, spelled
 * as the SDK spells them; a test builds one of each and checks it against `operationCategory`.
 */
export const CLASSIC_OPERATIONS: readonly {
  readonly category: ThresholdCategory;
  readonly text: string;
  readonly operations: readonly string[];
}[] = [
  {
    category: "low",
    text: "authorize or revoke another account's trust line to an asset this account issues",
    operations: ["allowTrust", "setTrustLineFlags"],
  },
  { category: "low", text: "bump the sequence number", operations: ["bumpSequence"] },
  {
    category: "low",
    text: "claim a claimable balance",
    operations: ["claimClaimableBalance"],
  },
  { category: "low", text: "inflation (no longer does anything)", operations: ["inflation"] },
  {
    category: "medium",
    text: "payments and path payments",
    operations: ["payment", "pathPaymentStrictReceive", "pathPaymentStrictSend"],
  },
  {
    category: "medium",
    text: "offers, trust lines, new accounts and data entries",
    operations: ["manageSellOffer", "changeTrust", "createAccount", "manageData"],
  },
  {
    category: "medium",
    text: "smart contract calls, extending and restoring contract entries",
    operations: ["invokeHostFunction", "extendFootprintTtl", "restoreFootprint"],
  },
  {
    category: "medium",
    text: "account options that touch no signer, threshold or weight (home domain, flags)",
    operations: ["setOptionsOther"],
  },
  {
    category: "high",
    text: "change signers, thresholds or the weight of the account's own key",
    operations: ["setOptionsAuthority"],
  },
  { category: "high", text: "merge the account into another", operations: ["accountMerge"] },
];

const KINDS: Record<string, MapSignerKind> = {
  ed25519_public_key: "key",
  sha256_hash: "hash",
  preauth_tx: "pre-authorized",
};

const CAPABILITIES: Record<
  ThresholdCategory,
  { readonly id: string; readonly kind: AuthorityCapabilityKind; readonly title: string }
> = {
  medium: {
    id: "payments",
    kind: "payments",
    title: "Approve payments and other ordinary operations (the medium threshold)",
  },
  high: {
    id: "signers",
    kind: "signers",
    title: "Change signers and thresholds (the high threshold)",
  },
  low: { id: "low", kind: "low", title: "Low operations (the low threshold)" },
};

function signerOf(
  s: ClassicSignerInfo,
  accountId: string,
  labelOf: (key: string) => string,
): MapSigner {
  const own = s.key === accountId;
  const kind = KINDS[s.type] ?? "other";
  const approves = canSign(s) && s.weight > 0;
  return {
    id: s.key,
    label: `${labelOf(s.key)}${own ? " (the account's own key)" : ""}`,
    kind,
    ...(kind === "key" ? { address: s.key } : {}),
    canApprove: approves,
    ...(canSign(s)
      ? s.weight === 0
        ? { note: "its weight is 0, so its approval counts for nothing" }
        : {}
      : { note: "cannot approve a payment: only an Ed25519 key can sign an ordinary approval" }),
  };
}

function thresholdRoute(
  category: ThresholdCategory,
  account: ClassicAccountInfo,
  total: number,
  stopped: boolean,
  members: readonly RouteMember[],
): RouteSeed {
  const value = account.thresholds[category];
  const required = need(value);
  const cap = CAPABILITIES[category];
  return {
    id: `threshold:${category}`,
    title: `The ${category} threshold`,
    status: stopped ? ("unusable" as const) : ("usable" as const),
    ...(stopped
      ? {
          why: `it needs weight ${required} but the signers that can approve add up to ${total}`,
        }
      : {}),
    requirement: `a total weight of ${required} (the signers that can approve add up to ${total})`,
    need: required,
    unit: "weight" as const,
    members,
    validUntil: null,
    grants: [cap.id],
    notes: value === 0 ? ["A threshold of 0 still asks for one signature."] : [],
  };
}

/** The authority map of a classic account. `labelOf` names a key (the address by default). */
export function classicAuthorityMap(
  account: ClassicAccountInfo,
  labelOf: (key: string) => string = (key) => key,
): AuthorityMap {
  const signers = [...account.signers]
    .sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key))
    .map((s) => signerOf(s, account.id, labelOf));
  const members = account.signers
    .filter((s) => canSign(s) && s.weight > 0)
    .map((s) => ({ id: s.key, weight: s.weight }))
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));
  const lock = lockoutOf(account.signers, account.thresholds);
  const holders = holdersOf(signers);
  const stopped: Record<ThresholdCategory, boolean> = {
    low: lock.low,
    medium: lock.payments,
    high: lock.signers,
  };
  const order: ThresholdCategory[] = ["medium", "high", "low"];
  const routes: AuthorityRoute[] = order.map((c) =>
    completeRoute(thresholdRoute(c, account, lock.total, stopped[c], members), holders),
  );
  const capabilities = order.map((c, i) =>
    capabilityOf(CAPABILITIES[c], [routes[i] as AuthorityRoute], holders),
  );
  const thresholds: ThresholdRow[] = order.map((c) => ({
    category: c,
    threshold: account.thresholds[c],
    required: need(account.thresholds[c]),
    operations: CLASSIC_OPERATIONS.filter((o) => o.category === c).map((o) => o.text),
  }));
  const cannot = signers.filter((s) => !s.canApprove).length;
  return {
    kind: "classic",
    account: account.id,
    signers,
    routes,
    capabilities,
    thresholds,
    aloneKeys: keyFacts(signers, capabilities, (c) => c.aloneKeys),
    lossStops: keyFacts(signers, capabilities, (c) => c.lossStopsKeys),
    notes:
      cannot === 0
        ? []
        : [
            `Signers that cannot give an ordinary approval (${cannot} of ${signers.length}) are left out of every group; the signers that can approve add up to weight ${signingWeight(account.signers)}.`,
          ],
  };
}
