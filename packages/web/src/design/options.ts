/**
 * The look of the site as the choices still open: a palette and the hero's field. (The type pairing,
 * the wordmark, the headline entrance and the hand-drawn detail were settled and are fixed in the
 * styles.) Every choice is one attribute on the document element, and all of the look is in
 * `tokens.css` and `hero.css` under those attributes, so a choice switches live with no reload.
 *
 * The choices are kept in the address and in browser storage, but only while the design preview is
 * on (a preview build, or an address with `?design=1`). Everywhere else the site wears the defaults
 * below and reads neither. Once the owner has chosen, the defaults become the choice and the whole
 * of `src/design/switcher.tsx` goes in one change (this file and the CSS stay).
 *
 * Nothing here reads the page by itself: `boot.ts` hands it the address and the stores.
 */

export const DESIGN_KEYS = ["palette", "field"] as const;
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
  palette: {
    label: "Palette",
    options: [
      { id: "paper", name: "Paper", idea: "Light paper, near-black ink, one deep ink-blue." },
      { id: "ivory", name: "Ivory", idea: "Warm ivory in three steps, charcoal ink, one oxblood." },
      {
        id: "stone",
        name: "Stone",
        idea: "Greige ground in three quiet steps, deep forest green.",
      },
      {
        id: "porcelain",
        name: "Porcelain",
        idea: "Cool porcelain, deep navy, a brass detail in the hand-drawn marks.",
      },
      {
        id: "champagne",
        name: "Champagne",
        idea: "A deep warm near-black, bone ink, one champagne.",
      },
      {
        id: "bottle",
        name: "Bottle",
        idea: "A very dark bottle green, pale ink, one muted copper.",
      },
    ],
  },
  field: {
    label: "Field",
    options: [
      {
        id: "points",
        name: "Points",
        idea: "One fine point of ink for every bit of the signed bytes.",
      },
      {
        id: "halftone",
        name: "Halftone",
        idea: "A printed dot for every hex digit, its size set by the digit's value.",
      },
      {
        id: "ledger",
        name: "Ledger",
        idea: "A hairline for every hex digit, its length set by the digit's value, like a ledger's ruling.",
      },
      {
        id: "particles",
        name: "Particles",
        idea: "Fine ink particles at three depths, placed by the bytes and drifting at different speeds.",
      },
      {
        id: "characters",
        name: "Characters",
        idea: "One small monospaced hex digit for every nibble of the signed bytes.",
      },
    ],
  },
};

export type DesignChoices = Readonly<Record<DesignKey, string>>;

/** What the site wears with no choice made: the owner's starting palette and the field the work recommends. */
export const DEFAULT_CHOICES: DesignChoices = {
  palette: "paper",
  field: "points",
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

/** The attribute the document element carries for a choice, as CSS reads it: `data-d-palette` and so on. */
export const attributeOf = (key: DesignKey): string => `data-d-${key}`;

/** Writes the choices as attributes on an element: the look is made from these alone. */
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

/** The choices to wear: the defaults, unless the preview is on. */
export const choicesFor = (env: DesignEnv): DesignChoices =>
  previewOn(env) ? parseChoices(env.search, env.stored) : DEFAULT_CHOICES;

/** The event the hero listens for, to change its field without a reload. */
export const DESIGN_EVENT = "motion-carried:design";
