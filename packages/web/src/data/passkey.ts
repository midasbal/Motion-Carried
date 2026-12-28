import {
  type PasskeyCredential,
  parsePasskeySignerText,
  passkeyLongCheck,
  passkeySignerText,
  plain,
  type SignerNames,
  toHex,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import { signingRefusal } from "./signing.js";

/**
 * Registering a passkey on this site and turning it into the line the command line takes as a
 * signer. Everything kept is public (a public key and a credential id), so it can be shown again.
 */

export interface PasskeyMaker {
  /** The host name the new passkey is bound to. */
  readonly rpId: string;
  /** The page's origin. */
  readonly origin: string;
  create(name: string): Promise<PasskeyCredential>;
}

export interface RegisteredLine {
  readonly name: string;
  readonly line: string;
  /** The eight character name: what a passkey is called in plans and labels. */
  readonly fingerprint: string;
  /** The longer check to read to its owner on another channel: display only. */
  readonly check: string;
  /** The whole key data in hex: what a remembered name is keyed on. */
  readonly keyDataHex: string;
  readonly host: string;
}

/** The part of browser storage the page uses. */
export interface ListStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const KEY = "motion-carried.passkeys";

/** What a signer line says about its key: the name, the longer check and the whole key data. */
function detailsOf(line: string): Pick<RegisteredLine, "fingerprint" | "check" | "keyDataHex"> {
  const { keyData, fingerprint } = parsePasskeySignerText(line);
  return { fingerprint, check: passkeyLongCheck(keyData), keyDataHex: toHex(keyData) };
}

/** The lines registered in this browser for this host; anything that does not read back is left out. */
export function rememberedPasskeys(store: ListStore, host: string): RegisteredLine[] {
  let rows: unknown;
  try {
    rows = JSON.parse(store.getItem(KEY) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row: Partial<RegisteredLine> | null) => {
    if (row?.host !== host || typeof row.line !== "string" || typeof row.name !== "string")
      return [];
    try {
      return [{ name: plain(row.name), line: row.line, ...detailsOf(row.line), host }];
    } catch {
      return [];
    }
  });
}

/** Said when this page is not one the product accepts approvals from, before a passkey is made for it. */
export function unacceptedSite(app: AppEnv, origin: string): string | undefined {
  if (app.acceptedSites.includes(origin)) return undefined;
  return `Approvals made on ${plain(origin)} are not accepted by the hosted pool or the command line. Register on one of: ${app.acceptedSites.join(", ")}.`;
}

export async function registerPasskeyLine(
  app: AppEnv,
  maker: PasskeyMaker,
  store: ListStore,
  name: string,
): Promise<RegisteredLine> {
  const refused = signingRefusal(app) ?? unacceptedSite(app, maker.origin);
  if (refused) throw new Error(refused);
  const label = plain(name.trim()) || "signer";
  const credential = await maker.create(label);
  const line = passkeySignerText(credential);
  const made: RegisteredLine = {
    name: label,
    line,
    ...detailsOf(line),
    host: maker.rpId,
  };
  try {
    const all = JSON.parse(store.getItem(KEY) ?? "[]") as unknown;
    store.setItem(KEY, JSON.stringify([...(Array.isArray(all) ? all : []), made]));
  } catch {
    // Storage is a convenience: the line is on the screen either way.
  }
  return made;
}

/** The two things a person does with the line, as commands to copy. */
export function passkeyCommands(line: string): { readonly create: string; readonly add: string } {
  return {
    create: `npm run carried -- treasury create smart --signer alice --signer bob --signer ${line} --governance-threshold 2 --limit 1000 --key alice`,
    add: `npm run carried -- govern add-signer TREASURY --signer ${line} --key alice`,
  };
}

/** The names this browser holds for passkeys it registered on this host, for the one signer label every screen uses. */
export function signerNamesHere(store: ListStore | undefined, host: string): SignerNames {
  if (store === undefined) return {};
  return {
    byKeyData: new Map(rememberedPasskeys(store, host).map((p) => [p.keyDataHex, p.name])),
  };
}
