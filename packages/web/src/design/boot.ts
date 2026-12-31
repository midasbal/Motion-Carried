import {
  applyChoices,
  choicesFor,
  choicesQuery,
  DESIGN_EVENT,
  DESIGN_KEYS,
  type DesignChoices,
  type DesignEnv,
  previewOn,
  SESSION_KEY,
  STORAGE_KEY,
} from "./options.js";

/** Runs a read or a write of browser storage: a browser that refuses it (private mode, a full store) is not an error. */
function guarded<T>(fn: () => T, otherwise: T): T {
  try {
    return fn();
  } catch {
    return otherwise;
  }
}

function readEnv(): DesignEnv {
  return {
    previewBuild: import.meta.env.VITE_DESIGN_PREVIEW === "on",
    search: window.location.search,
    stored: guarded(() => window.localStorage.getItem(STORAGE_KEY), null),
    sessionOn: guarded(() => window.sessionStorage.getItem(SESSION_KEY) === "1", false),
  };
}

/**
 * The first thing the app does, before anything is drawn: the document wears the choices
 * (the defaults, except while the preview is on). Returns whether the preview is on, so the
 * switcher is asked for only then.
 */
export function startDesign(): { readonly preview: boolean; readonly choices: DesignChoices } {
  const env = readEnv();
  const preview = previewOn(env);
  if (preview && new URLSearchParams(env.search).get("design") === "1") {
    guarded(() => window.sessionStorage.setItem(SESSION_KEY, "1"), undefined);
  }
  const choices = choicesFor(env);
  applyChoices(choices, document.documentElement);
  return { preview, choices };
}

/** The choices the document wears now. */
export function wornChoices(): DesignChoices {
  const out: Record<string, string> = {};
  for (const key of DESIGN_KEYS) {
    out[key] = document.documentElement.getAttribute(`data-d-${key}`) ?? "";
  }
  return out as DesignChoices;
}

/**
 * Wears new choices without a reload, keeps them in storage and in the address (the history gets no
 * entry), and tells the hero, which draws its own field.
 */
export function wearChoices(c: DesignChoices): void {
  applyChoices(c, document.documentElement);
  guarded(() => window.localStorage.setItem(STORAGE_KEY, choicesQuery(c, false)), undefined);
  guarded(() => {
    const url = new URL(window.location.href);
    for (const key of ["design", ...DESIGN_KEYS]) url.searchParams.delete(key);
    for (const [k, v] of new URLSearchParams(choicesQuery(c))) url.searchParams.set(k, v);
    window.history.replaceState(window.history.state, "", url);
  }, undefined);
  window.dispatchEvent(new CustomEvent(DESIGN_EVENT, { detail: c }));
}
