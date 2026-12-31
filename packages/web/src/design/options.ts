/**
 * The look of the site as a set of choices: a palette, a type pairing, a wordmark and the hero's
 * variants. Every choice is one attribute on the document element, and all of the look is in
 * `tokens.css` and `hero.css` under those attributes, so a choice switches live with no reload.
 *
 * The choices are kept in the address and in browser storage, but only while the design preview is
 * on (a preview build, or an address with `?design=1`). Everywhere else the site wears the defaults
 * below and reads neither. Once the owner has chosen, the defaults become the choice and the whole
 * of `src/design/switcher.tsx` goes in one change (this file and the CSS stay).
 *
 * Nothing here reads the page by itself: `boot.ts` hands it the address and the stores.
 */

export const DESIGN_KEYS = ["palette", "type", "mark", "field", "enter", "hand"] as const;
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
      { id: "ledger", name: "Ledger", idea: "Warm near-black, bone paper, one stamp vermilion." },
      { id: "inkwell", name: "Inkwell", idea: "Blue-black ink, cool paper, one pale highlighter." },
      { id: "paper", name: "Paper", idea: "Light paper, near-black ink, one deep ink-blue." },
      { id: "graphite", name: "Graphite", idea: "Neutral graphite, one brass." },
    ],
  },
  type: {
    label: "Type",
    options: [
      {
        id: "grotesk",
        name: "Heavy grotesk",
        idea: "Archivo, Hanken Grotesk, JetBrains Mono: a heavy, tightly set grotesk.",
      },
      {
        id: "editorial",
        name: "Editorial serif",
        idea: "Fraunces, Public Sans, DM Mono: a ledger and statute book feel.",
      },
      {
        id: "serif",
        name: "Quiet serif",
        idea: "Instrument Serif, Geist, Geist Mono: calm, spacious, light.",
      },
      {
        id: "condensed",
        name: "Condensed",
        idea: "Big Shoulders Display, Instrument Sans, Martian Mono: signage and stamps.",
      },
    ],
  },
  mark: {
    label: "Wordmark",
    options: [
      { id: "underline", name: "Underline", idea: "A thin accent line under Carried." },
      { id: "accent", name: "Colour", idea: "Carried in the accent colour." },
      { id: "weights", name: "Two weights", idea: "Motion heavy, Carried light." },
      { id: "stamp", name: "Stamp", idea: "Carried set in a thin box, like a stamp." },
    ],
  },
  field: {
    label: "Field",
    options: [
      {
        id: "points",
        name: "Points",
        idea: "One point of light for every bit of the signed bytes.",
      },
      {
        id: "characters",
        name: "Characters",
        idea: "One small monospaced hex digit for every nibble of the signed bytes.",
      },
    ],
  },
  enter: {
    label: "Entrance",
    options: [
      { id: "words", name: "Words", idea: "Word by word, out of a blur." },
      { id: "rise", name: "Rise", idea: "Line by line, rising out of a mask." },
      { id: "sides", name: "Sides", idea: "The heading from the right, the text from the left." },
    ],
  },
  hand: {
    label: "Hand",
    options: [
      { id: "on", name: "On", idea: "The underline and the arrow with its note." },
      { id: "off", name: "Off", idea: "Plain." },
    ],
  },
};

export type DesignChoices = Readonly<Record<DesignKey, string>>;

/** What the site wears with no choice made: the combination the work recommends. */
export const DEFAULT_CHOICES: DesignChoices = {
  palette: "ledger",
  type: "grotesk",
  mark: "underline",
  field: "points",
  enter: "rise",
  hand: "on",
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
