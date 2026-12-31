/**
 * The reference treasury and its packs: values committed with the app, not settings of a build. The
 * treasury is a real one on the test network whose history lives in the hosted pool, so a copy of
 * the app that is not the hosted site points to the hosted site's page for it.
 */

/** The hosted site: where the reference treasury's history can be read. */
export const REFERENCE_SITE = "https://motion-carried.vercel.app";

/** The reference treasury's address, or undefined while there is none. */
export const REFERENCE_TREASURY: string | undefined =
  "CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H";

/** The reference treasury's payout proposal: a real transfer, executed, that the pool holds with its approvals. */
export const REFERENCE_PAYOUT_PROPOSAL =
  "00188b1a0f6afad7783ba359d4b457d2dcfcab47526c68be3527e2a5ff5c0cd2";

/** The payee of the reference payout: an existing test network account, offered as the suggested payee on every page that asks for one. */
export const REFERENCE_PAYEE = "GD3DWQHHLCLDEDK3MJXAREIR6HZI3P7JNOU4PSV5AHXQFQI6UK5WECK4";

/** The amount and the label offered with the suggested payee. */
export const SUGGESTED_AMOUNT = "1.5";
export const SUGGESTED_LABEL = "First payout";

/** The ledger the smart reference treasury was created in; its chain checks need the RPC to still hold it. */
export const SMART_REFERENCE_CREATED_LEDGER = 6459626;

/** True for the smart reference treasury: a real treasury on the test network whose passkeys were discarded. */
export const isReferenceTreasury = (address: string): boolean =>
  REFERENCE_TREASURY !== undefined && address === REFERENCE_TREASURY;

/** True for either reference treasury, the smart one and the classic one: read-only examples, no signer can act. */
export const isExampleTreasury = (address: string): boolean =>
  isReferenceTreasury(address) || address === CLASSIC_REFERENCE_TREASURY;

/** Why the pool keeps no books for the classic reference treasury, in one sentence. */
export const CLASSIC_REFERENCE_BOOKS_LINE =
  "The pool keeps no books for this account: it is a classic multisig made with the command line and never registered with the pool, and Horizon keeps its whole history, so its audit pack is checked against Horizon on the first page instead.";

/** Said where a list of proposals would be on the classic reference: the hosted pool never held them, and where they are instead. */
export const CLASSIC_REFERENCE_PROPOSALS_LINE =
  'The hosted pool holds no proposals for this account: it was made with the command line and never registered with the pool. Its three payouts are in its audit pack, and each transaction is linked on the first page under "Its transactions".';

/** The line at the top of the reference treasury's pages, and on its proposals. */
export const EXAMPLE_LINE =
  "This is a read-only example. The passkeys that approved its history were discarded, so no action that needs a signer can be completed here.";

/** Why a control that needs a signer is off on the reference treasury. */
export const EXAMPLE_REASON =
  "Off on the read-only example: its passkeys were discarded, so nothing that needs a signer can be completed.";

/**
 * The same two lines in the words of the classic reference, whose signers were keys of a multisig
 * account and never passkeys; the smart reference keeps its own lines.
 */
export const CLASSIC_EXAMPLE_LINE =
  "This is a read-only example. The keys that approved its history were discarded, so no action that needs a signer can be completed here.";
export const CLASSIC_EXAMPLE_REASON =
  "Off on the read-only example: its keys were discarded, so nothing that needs a signer can be completed.";

/** The example line for a treasury: the classic reference's own words, or the smart reference's. */
export const exampleLineFor = (address: string | undefined): string =>
  address === CLASSIC_REFERENCE_TREASURY ? CLASSIC_EXAMPLE_LINE : EXAMPLE_LINE;

/** The reason a signer control is off, for a treasury. */
export const exampleReasonFor = (address: string | undefined): string =>
  address === CLASSIC_REFERENCE_TREASURY ? CLASSIC_EXAMPLE_REASON : EXAMPLE_REASON;

/** What a change drafted on the read-only example can and cannot do: it is read, never posted. */
export const EXAMPLE_PREVIEW_REASON =
  "Preview only on the read-only example: you can draft a change and read exactly what it would do, but its passkeys were discarded, so nobody can sign it and it is never posted.";

/** Why the faucet button is off on the reference treasury: funding needs no signer, paying out of it does. */
export const EXAMPLE_FUND_REASON =
  "Off on the read-only example: funding it needs no signer, but nobody can pay out of it, so more test XLM sent here would only be locked up. Make your own treasury to fund one you can use.";

/**
 * The classic reference treasury: a 2 of 3 multisig account on the test network, made with the
 * product's own command line, whose three payouts (two of them fund new accounts) went through
 * proposals approved by two signers each. Its signing keys were discarded. Horizon keeps a classic account's whole history, so the
 * packs of it can be re-checked against the chain whenever they are opened.
 */
export const CLASSIC_REFERENCE_TREASURY =
  "GA5LIQHQSHWOCHZTBKGFKG7KUNLQUX7N4HHBE5OZD2IZM7SW2TJV3XRF";

/** The transactions of the classic reference treasury, in order, with what each one did. */
export const CLASSIC_REFERENCE_TRANSACTIONS: readonly { hash: string; what: string }[] = [
  {
    hash: "0f3f818c7a15a0bebdbaf804bde6a1295291bb136d37dc07f9efbb20fae44148",
    what: "the account is created and funded by the test network's faucet",
  },
  {
    hash: "27e20e715c1f5d5196b5a36fa790f80aff8d9fe70006c7608e0190ed841eacb9",
    what: "it becomes a 2 of 3 multisig",
  },
  {
    hash: "f86a87dfcc29c2137a1e6e199e0643adc96334ed11efa31891a1bf12ecea4f37",
    what: "payment 1: 2500 XLM, approved by two signers",
  },
  {
    hash: "435eeb29cbead5cc14cc387577fb28e97339fc04b2a0ecf5e92e8f94b71327f2",
    what: "payment 2: 800.5 XLM, approved by two other signers",
  },
  {
    hash: "6aeb39eec792b128138369afa465793fc9564471f8cefd61f6d5a28dd28b2a8e",
    what: "payment 3: 150 XLM, approved by two signers",
  },
];

/**
 * The packs kept with the app, as static files. The first pair is of the classic reference treasury
 * and is the one to try: it never ages. The second pair is of the smart reference treasury, whose
 * chain checks read the public Soroban RPC.
 */
export const REFERENCE_PACKS = {
  honest: {
    file: "/reference/audit-pack-classic.json",
    line: "an honest pack: Verify says it holds",
    says: "Every line of its books is rechecked against the chain.",
  },
  changed: {
    file: "/reference/audit-pack-classic-one-payee-changed.json",
    line: "the same pack with one payee changed: Verify says where",
    says: "The line that differs from the chain is named.",
  },
  "smart-honest": {
    file: "/reference/audit-pack.json",
    line: "the smart treasury's honest pack",
    says: "Its arithmetic and its signatures verify.",
  },
  "smart-changed": {
    file: "/reference/audit-pack-one-payee-changed.json",
    line: "the smart treasury's pack with one payee changed",
    says: "The changed payee is named while the chain can still be read.",
  },
} as const;

/** The one sentence in the disclosure that holds the smart pair once its chain checks can no longer be made. */
export const SMART_PACKS_SHELF_LIFE =
  "Kept as a record: the smart treasury's chain checks read the public Soroban RPC, whose history no longer reaches back to this treasury's creation, so these packs now say \"cannot check\" and the changed one no longer fails; the arithmetic and signatures still verify.";

/** Whether the smart pair's chain checks can still be made: the oldest ledger the RPC reports is not newer than the treasury's creation. */
export const smartPacksCheckable = (oldestLedger: number): boolean =>
  oldestLedger <= SMART_REFERENCE_CREATED_LEDGER;

export type ReferencePack = keyof typeof REFERENCE_PACKS;

const PACK_PARAM = "pack";

/** The names of the four committed packs, as the Verify page's address names them (`/verify?pack=honest`). */
export const REFERENCE_PACK_NAMES = Object.keys(REFERENCE_PACKS) as readonly ReferencePack[];

/** The Verify page's address for one committed pack: opening it checks that pack at once. */
export const packVerifyPath = (which: ReferencePack): string => `/verify?${PACK_PARAM}=${which}`;

/** Which committed pack an address query (the part of a URL from the question mark) names, by name only; anything else is none. */
export function packFromSearch(search: string): ReferencePack | undefined {
  const name = new URLSearchParams(search).get(PACK_PARAM);
  return REFERENCE_PACK_NAMES.find((n) => n === name);
}

export interface ReferenceLink {
  readonly href: string;
  /** True when the page is on the hosted site rather than in this copy of the app. */
  readonly hosted: boolean;
  readonly label: string;
  /** A short line for under the button when the page it opens is on the hosted site, said once and kept out of the label. */
  readonly explain?: string;
}

/**
 * Where "Open the reference treasury" goes from the site the page is served from: inside the app on
 * the hosted site, to the hosted site's page for it from any other copy (its history is in the
 * hosted pool, which a local pool does not have). Undefined while there is no reference treasury.
 */
export function referenceLink(
  origin: string,
  treasury: string | undefined = REFERENCE_TREASURY,
): ReferenceLink | undefined {
  if (treasury === undefined || treasury === "") return undefined;
  const path = `/treasury/${encodeURIComponent(treasury)}`;
  if (origin === REFERENCE_SITE) {
    return { href: path, hosted: false, label: "Open the reference treasury" };
  }
  return {
    href: `${REFERENCE_SITE}${path}`,
    hosted: true,
    label: "Open the reference treasury on the hosted site (its history lives in the hosted pool)",
  };
}

const WATCH_PARAM = "watch";
const WATCH_VALUE = "lying-pool";

/** The address query that opens the lying pool section on a proposal page, for the link on the first page. */
export const WATCH_QUERY = `${WATCH_PARAM}=${WATCH_VALUE}`;

/** Whether an address query (the part of a URL from the question mark) asks for the lying pool section to be open. */
export const watchRequested = (search: string): boolean =>
  new URLSearchParams(search).get(WATCH_PARAM) === WATCH_VALUE;

/**
 * Where "Watch the device refuse a lying pool" goes from the site the page is served from: the
 * reference payout proposal's page with the section open, on the hosted site (whose pool holds it)
 * or, from any other copy, on the hosted site's page for it.
 */
export function watchRefusalLink(origin: string): ReferenceLink | undefined {
  if (REFERENCE_TREASURY === undefined) return undefined;
  const path = `/proposal/${REFERENCE_PAYOUT_PROPOSAL}?${WATCH_QUERY}`;
  const label = "Now let the pool lie";
  return origin === REFERENCE_SITE
    ? { href: path, hosted: false, label }
    : {
        href: `${REFERENCE_SITE}${path}`,
        hosted: true,
        label,
        explain: "Opens the hosted site's page, whose pool holds this proposal.",
      };
}
