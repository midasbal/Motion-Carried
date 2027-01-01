import {
  AccountNotFound,
  assetTitle,
  buildAuthorityMap,
  type ChainReaders,
  checkAccount,
  createHorizon,
  loadClassicAccount,
  loadClassicDetails,
  MAINNET,
  type NetworkConfig,
  plain,
  ReadRefused,
  readAuthorityInput,
  renderAuthorityMap,
  renderCheck,
  renderStatement,
  signerAccountsExist,
} from "@motion-carried/core";
import { loadBooks, openBooksEnv } from "@motion-carried/indexer";
import { StrKey } from "@stellar/stellar-sdk";
import { authorityWords, ReadStopped } from "./treasury.js";

/**
 * The inspect page reads the main network and nothing else: Horizon only, no pool, no Soroban RPC,
 * no key and no storage, whatever network the app itself is built for. The handle is made here from
 * the main network's own address; `horizonUrl` exists so a test can stand its own server in.
 */

/** How long the books are read from Horizon before the read stops and says how far it got. */
export const INSPECT_BOOKS_SECONDS = 30;

/** The address in the part of a link after the #; what cannot be decoded is passed on as it is and fails the address check. */
export function addressFromHash(hash: string): string {
  const raw = hash.replace(/^#/, "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export type InspectTarget =
  | { readonly kind: "classic"; readonly address: string }
  | { readonly kind: "smart"; readonly address: string }
  | { readonly kind: "invalid"; readonly sentence: string };

/** What was typed or linked, as an account the page can read, or the one sentence that says why not. */
export function inspectTarget(typed: string): InspectTarget {
  const address = typed.trim();
  if (address === "") {
    return { kind: "invalid", sentence: "Give an account address: a G address or a C address." };
  }
  if (StrKey.isValidEd25519PublicKey(address)) return { kind: "classic", address };
  if (StrKey.isValidContract(address)) return { kind: "smart", address };
  if (StrKey.isValidMed25519PublicKey(address)) {
    return {
      kind: "invalid",
      sentence:
        "That is a muxed address (M...). Give the account behind it, the G address, instead.",
    };
  }
  return {
    kind: "invalid",
    sentence:
      "That is not an account address: it must be a G address (classic) or a C address (smart account), copied whole.",
  };
}

/** What one page reads through: the main network's Horizon, the books' view of it, and the clock. */
export interface InspectEnv {
  readonly network: NetworkConfig;
  readonly readers: ChainReaders;
  readonly now: () => number;
}

/** The main network's Horizon. `horizonUrl` is for tests only. */
export function inspectEnv(
  horizonUrl: string = MAINNET.horizonUrl,
  now: () => number = () => Math.floor(Date.now() / 1000),
): InspectEnv {
  const network: NetworkConfig = { ...MAINNET, horizonUrl };
  return { network, readers: { horizon: createHorizon(network) }, now };
}

const horizonOf = (env: InspectEnv) => {
  if (!env.readers.horizon) throw new ReadRefused("No Horizon handle was made.");
  return env.readers.horizon;
};

const isMissing = (e: unknown): boolean =>
  (e as { response?: { status?: number } }).response?.status === 404 ||
  e instanceof AccountNotFound ||
  (e as { name?: string }).name === "NotFoundError";

export const MISSING_SENTENCE =
  "This account does not exist on the main network (it was never created, or it was merged). There are no signers to map, nothing to check and no books to prove.";

export interface InspectAccount {
  readonly exists: boolean;
  /** One plain sentence: that it exists, or why there is nothing to show. */
  readonly text: string;
}

/** Whether the account is on the main network. Every other section runs only when it is. */
export async function loadInspectAccount(
  env: InspectEnv,
  address: string,
): Promise<InspectAccount> {
  try {
    await loadClassicAccount(horizonOf(env), address);
    return { exists: true, text: "This account exists on the main network." };
  } catch (e) {
    if (isMissing(e)) return { exists: false, text: MISSING_SENTENCE };
    throw e;
  }
}

/** Who controls the account, in the words of `carried authority`, and each rule and signer said in a sentence. */
export interface InspectAuthority {
  readonly text: string;
  /** Empty when the account does not exist: `text` then says why. */
  readonly rules: readonly { readonly title: string; readonly says: string }[];
  readonly signers: readonly string[];
}

export async function loadInspectAuthorityView(
  env: InspectEnv,
  address: string,
): Promise<InspectAuthority> {
  try {
    const input = await readAuthorityInput(env.readers, env.network, address, true);
    const map = buildAuthorityMap(input);
    return {
      text: renderAuthorityMap(map, env.network.name, { subject: "account" }),
      ...authorityWords(map),
    };
  } catch (e) {
    if (isMissing(e)) return { text: MISSING_SENTENCE, rules: [], signers: [] };
    throw e;
  }
}

/** Who controls the account, in the words of `carried authority`. */
export async function loadInspectAuthority(env: InspectEnv, address: string): Promise<string> {
  return (await loadInspectAuthorityView(env, address)).text;
}

export interface InspectCheck {
  /** The check in the words of `carried check`: its first line is `Account G...`. */
  readonly text: string;
  readonly critical: number;
  readonly warnings: number;
  readonly notes: number;
}

/** What the classic account check finds, in the words of `carried check`. */
export async function loadInspectCheck(env: InspectEnv, address: string): Promise<InspectCheck> {
  const horizon = horizonOf(env);
  const info = await loadClassicAccount(horizon, address);
  const exists = await signerAccountsExist(horizon, info);
  const report = checkAccount(info, exists, await loadClassicDetails(horizon, address));
  const count = (s: string): number => report.findings.filter((f) => f.severity === s).length;
  return {
    text: renderCheck(report),
    critical: count("critical"),
    warnings: count("warning"),
    notes: count("info"),
  };
}

export interface InspectBooks {
  readonly proven: boolean;
  /** The first sentence: whether the books are proved against the chain. Never a pass for what is not proved. */
  readonly headline: string;
  /** Why not, when it is not: said before the statement. */
  readonly why: readonly string[];
  /** The assets and what each proof says. */
  readonly proofs: readonly string[];
  /** The statement in the words of `carried books`. */
  readonly statement: string;
  readonly source: string;
  /** The read stopped at the time limit before the chain's latest ledger. */
  readonly stopped: boolean;
}

/** Said when the statement does not open at the account's creation. */
export const NO_CREATION_SENTENCE =
  "Horizon keeps only part of the past, so for an account whose first ledgers are gone its opening balance is not known. Nothing is proved without it, and the numbers below are shown as not proved.";

/**
 * The account's books proved from zero from Horizon alone, as `carried books ADDRESS --direct` does
 * on the main network, but not looking up who approved each payment. A read that runs out of time
 * says where it stopped and is not a proof.
 */
export async function loadInspectBooks(
  env: InspectEnv,
  address: string,
  control: { readonly signal: AbortSignal; readonly report: (text: string) => void },
  seconds: number = INSPECT_BOOKS_SECONDS,
): Promise<InspectBooks> {
  const books = await openBooksEnv(env.network, env.now, undefined, false);
  const loaded = await loadBooks(books, address, {
    readers: env.readers,
    direct: true,
    approvers: false,
    seconds,
    stoppedAdvice: `For a longer read, run: carried books ${address} --network mainnet --timeout 300`,
    progress: (through, chain) => {
      if (control.signal.aborted) throw new ReadStopped();
      control.report(`Read the chain through ledger ${through} of ${chain}.`);
    },
  });
  if (control.signal.aborted) throw new ReadStopped();
  const { statement } = loaded;
  const why: string[] = [];
  const stopped = statement.notes.some((n) => n.startsWith("The read of the chain stopped"));
  if (!statement.proven) {
    if (statement.opening.kind !== "creation") why.push(NO_CREATION_SENTENCE);
    if (stopped) {
      why.push(
        `The read stopped after ${seconds} seconds, so a balance that changed later is not proved. The notes of the statement say how to read for longer.`,
      );
    }
  }
  return {
    proven: statement.proven,
    headline: statement.proven
      ? "Proved: every asset listed adds up to the balance Horizon reports."
      : statement.opening.kind === "unknown"
        ? "The books cannot be proved because the history is incomplete: see what each asset says below."
        : "Not proved: see what each asset says below.",
    why,
    proofs: statement.assets.map((a) => plain(`${assetTitle(a)}: ${a.proof.status}`)),
    statement: renderStatement(statement, 15),
    source: plain(loaded.source),
    stopped,
  };
}

/** What the page says about a smart account: it is never read, and nothing about its policies is guessed. */
export const SMART_SENTENCE =
  "This is a smart account (a C address). Reading one needs the Soroban RPC, which this page does not call, and the product has no registry of policy contracts on the main network, so its rules and its policies are unknown here. The page does not guess them. A classic account (a G address) is read in full.";
