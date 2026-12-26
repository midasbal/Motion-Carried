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

/** The two packs kept with the app, as static files. */
export const REFERENCE_PACKS = {
  honest: {
    file: "/reference/audit-pack.json",
    line: "an honest pack: Verify says it holds",
  },
  changed: {
    file: "/reference/audit-pack-one-payee-changed.json",
    line: "the same pack with one payee changed: Verify says where",
  },
} as const;

export type ReferencePack = keyof typeof REFERENCE_PACKS;

export interface ReferenceLink {
  readonly href: string;
  /** True when the page is on the hosted site rather than in this copy of the app. */
  readonly hosted: boolean;
  readonly label: string;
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
