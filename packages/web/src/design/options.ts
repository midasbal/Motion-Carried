/**
 * The look of the site as the one choice still open: the design of the recompute card on the first
 * page. (The palette, the type pairing, the wordmark, the headline entrance, the hand-drawn detail
 * and the hero's field were chosen and are fixed in the styles.) The choice is one attribute on the
 * document element, `data-d-card`, which the card reads, so it switches live with no reload.
 *
 * The choice is kept in the address and in browser storage, but only while the design preview is
 * on (a preview build, or an address with `?design=1`). Everywhere else the site wears the default
 * below and reads neither. Once the owner has chosen, the default becomes the choice and the whole
 * of `src/design/switcher.tsx` goes in one change (this file and the CSS stay).
 *
 * Nothing here reads the page by itself: `boot.ts` hands it the address and the stores.
 */

export const DESIGN_KEYS = ["card"] as const;
export type DesignKey = (typeof DESIGN_KEYS)[number];

export interface DesignOption {
  readonly id: string;
  /** What the control shows. */
  readonly name: string;
  /** One line on what the option is. */
  readonly idea: string;
}

export interface DesignGroup {
  readonly label: string;
  readonly options: readonly DesignOption[];
}

export const DESIGN_OPTIONS: Readonly<Record<DesignKey, DesignGroup>> = {
  card: {
    label: "Card",
    options: [
      {
        id: "slip",
        name: "Slip",
        idea: "A notched, perforated slip that lies tilted in the scene and settles flat as you scroll to it, with the check's result as one large figure.",
      },
      {
        id: "minutes",
        name: "Minutes",
        idea: "The motion's minutes: each finding set as a sentence, the result as the large closing line, signed by this device.",
      },
      {
        id: "print",
        name: "Print",
        idea: "A certificate with the digest drawn as a fine engraved pattern, so one changed byte draws another picture.",
      },
    ],
  },
};

export type DesignChoices = Readonly<Record<DesignKey, string>>;

/** What the site wears with no choice made: the owner's choice of card for now. */
export const DEFAULT_CHOICES: DesignChoices = {
  card: "print",
};

export const STORAGE_KEY = "motion-carried.design";
export const SESSION_KEY = "motion-carried.design-on";

const known = (key: DesignKey, id: string | null | undefined): id is string =>
  id !== null && id !== undefined && DESIGN_OPTIONS[key].options.some((o) => o.id === id);

/** The choices an address and a stored line give, each wrong or missing one replaced by its default; the address wins. */
export function parseChoices(search: string, stored: string | null): DesignChoices {
  const fromStore = new URLSearchParams(stored ?? "");
  const fromAddress = new URLSearchParams(search);
  const out: Record<string, string> = {};
  for (const key of DESIGN_KEYS) {
    const a = fromAddress.get(key);
    const s = fromStore.get(key);
    out[key] = known(key, a) ? a : known(key, s) ? s : DEFAULT_CHOICES[key];
  }
  return out as DesignChoices;
}

/** The choices as a query, with the `design=1` that turns the preview on when `withDesign`. */
export function choicesQuery(c: DesignChoices, withDesign = true): string {
  const q = new URLSearchParams();
  if (withDesign) q.set("design", "1");
  for (const key of DESIGN_KEYS) q.set(key, c[key]);
  return q.toString();
}

const nameOf = (key: DesignKey, id: string): string =>
  DESIGN_OPTIONS[key].options.find((o) => o.id === id)?.name ?? id;

/** One line naming the choices, with the address that shows them. */
export function choicesLine(c: DesignChoices, origin: string): string {
  const names = DESIGN_KEYS.map((k) => `${DESIGN_OPTIONS[k].label}: ${nameOf(k, c[k])}`).join(", ");
  return `${names} (${origin}/?${choicesQuery(c)})`;
}

/** The attribute the document element carries for a choice, as the card reads it: `data-d-card`. */
export const attributeOf = (key: DesignKey): string => `data-d-${key}`;

/** Writes the choices as attributes on an element. */
export function applyChoices(c: DesignChoices, root: Element): void {
  for (const key of DESIGN_KEYS) root.setAttribute(attributeOf(key), c[key]);
}

/** What `boot.ts` reads from the page. */
export interface DesignEnv {
  /** True on a preview build (the flag the deploy's environment sets). */
  readonly previewBuild: boolean;
  /** The address's query string. */
  readonly search: string;
  /** The stored choices line, or null. */
  readonly stored: string | null;
  /** Whether this tab turned the preview on earlier. */
  readonly sessionOn: boolean;
}

/** True when the preview is on: a preview build, an address with `design=1`, or a tab that had one. */
export const previewOn = (env: DesignEnv): boolean =>
  env.previewBuild || new URLSearchParams(env.search).get("design") === "1" || env.sessionOn;

/** The choices to wear: the default, unless the preview is on. */
export const choicesFor = (env: DesignEnv): DesignChoices =>
  previewOn(env) ? parseChoices(env.search, env.stored) : DEFAULT_CHOICES;

/** The event the hero and the card listen for, to change without a reload. */
export const DESIGN_EVENT = "motion-carried:design";
