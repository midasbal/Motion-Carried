import {
  parsePasskeySignerText,
  passkeyFingerprint,
  readSmartState,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import type { Browser, Tab } from "./browser.js";
import { carriedOk, LIVE_PASSPHRASE } from "./carried-driver.js";
import { confirmationAnswers, signedExport } from "./signing-pages.js";
import { network, noteFaucetCall, server } from "./support.js";
import { addVirtualAuthenticator } from "./virtual-authenticator.js";

/**
 * What the web sets that run on passkeys share: a four-passkey treasury made on the creation page,
 * a tab that holds exactly one signer's passkey, the typed confirmation, the approvals on the
 * proposal page, the execution by the command line, and a count of the ceremonies the virtual
 * authenticator answers. Every key stays in the browser's virtual authenticator.
 */

const tid = (name: string): string => `[data-testid="${name}"]`;
const json = JSON.stringify;

/** Passkey ceremonies the virtual authenticator answered: registrations and assertions. */
export interface Ceremonies {
  readonly registrations: number;
  readonly assertions: number;
}

/** Counts what the browser's virtual authenticators answer, from the DevTools events. */
export function watchCeremonies(browser: Browser): {
  readonly mark: () => Ceremonies;
  readonly since: (from: Ceremonies) => Ceremonies;
} {
  let registrations = 0;
  let assertions = 0;
  browser.cdp.on("WebAuthn.credentialAdded", () => {
    registrations++;
  });
  browser.cdp.on("WebAuthn.credentialAsserted", () => {
    assertions++;
  });
  const now = (): Ceremonies => ({ registrations, assertions });
  return {
    mark: now,
    since: (from) => {
      const n = now();
      return {
        registrations: n.registrations - from.registrations,
        assertions: n.assertions - from.assertions,
      };
    },
  };
}

export const ceremonyText = (c: Ceremonies): string =>
  `${c.registrations} registration${c.registrations === 1 ? "" : "s"} and ${c.assertions} assertion${c.assertions === 1 ? "" : "s"}`;

export interface PasskeyTreasury {
  readonly treasury: string;
  readonly signerLines: readonly string[];
  /** What the main tab's authenticator holds: the three passkeys registered on the creation page. */
  readonly credentials: readonly Record<string, unknown>[];
}

/** The creation page with the signers typed in and a limit, the way a person fills it. */
async function confirmPlan(t: Tab): Promise<string> {
  await t.waitEnabled(tid("create-check"), 10_000);
  await t.click(tid("create-check"));
  await t.waitForOrRetry<boolean>(
    `!!document.querySelector(${json(tid("create-plan"))}) || (document.querySelector(${json(tid("create-message"))})?.textContent ?? '').length > 0`,
    "the page to show the plan or refuse it",
    120_000,
  );
  if (!(await t.waitForSelector(tid("create-plan"), 1000)))
    throw new Error(`no plan: ${await t.text(tid("create-message"))}`);
  const text = await t.text(tid("create-plan"));
  const code = /code, ([0-9a-f]{8}), to create/.exec(text)?.[1];
  if (!code) throw new Error("the plan asks for no code");
  await t.fill(tid("create-typed"), code);
  await t.click(tid("create-yes"));
  return text;
}

/**
 * From an empty browser: three passkeys registered on the creation page, the fourth made in another
 * browser context and brought as its signer line, and a four-signer treasury created in full mode.
 */
export async function createPasskeyTreasury(o: {
  readonly origin: string;
  readonly browser: Browser;
  readonly tab: Tab;
  readonly authenticator: string;
}): Promise<PasskeyTreasury & { readonly plan: string }> {
  const { origin, browser, tab: t } = o;
  await t.goto(`${origin}/create`);
  await t.waitReady();
  await t.waitForSelector(tid("create-add-passkey"));
  const count = (): Promise<number> =>
    t.evaluate<number>(
      `document.querySelector(${json(tid("create-signers"))}).value.split('\\n').filter(Boolean).length`,
    );
  for (const name of ["ana", "ben", "cy"]) {
    const before = await count();
    await t.fill(tid("create-passkey-name"), name);
    await t.click(tid("create-add-passkey"));
    await t.waitFor<boolean>(
      `document.querySelector(${json(tid("create-signers"))}).value.split('\\n').filter(Boolean).length > ${before}`,
      `the passkey ${name} to be registered and listed`,
      60_000,
    );
  }
  const elsewhere = await browser.newIsolatedTab();
  await addVirtualAuthenticator(elsewhere);
  await elsewhere.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await elsewhere.goto(`${origin}/passkey`);
  await elsewhere.waitForSelector(tid("passkey-register"));
  await elsewhere.fill('input[name="name"]', "dee");
  await elsewhere.click(tid("passkey-register"));
  if (!(await elsewhere.waitForSelector(tid("signer-line"), 30_000)))
    throw new Error(await elsewhere.text(tid("passkey-result")));
  const backup = await elsewhere.value(tid("signer-line"));
  const mine = await t.evaluate<string>(
    `document.querySelector(${json(tid("create-signers"))}).value`,
  );
  await t.fill(tid("create-signers"), `${mine.trim()}\n${backup}`);
  await t.fill(tid("create-limit"), "100");
  const signerLines = (
    await t.evaluate<string>(`document.querySelector(${json(tid("create-signers"))}).value`)
  )
    .split("\n")
    .filter(Boolean);
  const plan = await confirmPlan(t);
  if (!/Mode: FULL/.test(plan))
    throw new Error(`the plan is not a full setup: ${plan.slice(0, 300)}`);
  await t.waitEnabled(tid("create-go"), 10_000);
  await t.click(tid("create-go"));
  noteFaucetCall();
  await t.waitFor<boolean>(
    `!!document.querySelector(${json(tid("create-result"))}) || document.querySelector(${json(tid("create-stopped"))}) !== null`,
    "the page to finish the creation",
    540_000,
  );
  const state = await t.evaluate<string>(
    `document.querySelector(${json(tid("create-result"))})?.dataset.state ?? 'stopped'`,
  );
  if (state !== "finished")
    throw new Error(
      `the creation did not finish: ${await t.text(tid("create-message"))} ${await t.text(tid("create-stopped")).catch(() => "")}`,
    );
  const treasury = (await t.text(tid("create-account"))).trim();
  const held = await t.send<{ credentials: Record<string, unknown>[] }>("WebAuthn.getCredentials", {
    authenticatorId: o.authenticator,
  });
  if (held.credentials.length !== 3)
    throw new Error(`the authenticator holds ${held.credentials.length} credentials, not 3`);
  return { treasury, signerLines, credentials: held.credentials, plan };
}

/** A browser context holding exactly the passkey of the n-th signer line. */
export async function asOne(browser: Browser, world: PasskeyTreasury, n: number): Promise<Tab> {
  const id = Buffer.from(parsePasskeySignerText(world.signerLines[n] ?? "").keyData.slice(65));
  const found = world.credentials.find((c) =>
    Buffer.from(String(c.credentialId), "base64").equals(id),
  );
  if (!found) throw new Error(`no credential for signer ${n + 1}`);
  const x = await browser.newIsolatedTab();
  const auth = await addVirtualAuthenticator(x);
  await x.send("WebAuthn.addCredential", { authenticatorId: auth, credential: found });
  await x.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  return x;
}

/**
 * What the page's own passkey page leaves in a browser that registered the n-th signer's passkey
 * there: the remembered line. A context made by `asOne` holds only the credential, so a page that
 * offers a passkey button only for a passkey "held in this browser" does not offer it until this is set.
 */
export async function rememberHere(t: Tab, world: PasskeyTreasury, n: number): Promise<void> {
  await t.evaluate(
    `localStorage.setItem('motion-carried.passkeys', JSON.stringify([{ name: 'mine', line: ${JSON.stringify(world.signerLines[n] ?? "")}, host: location.hostname }]))`,
  );
}

/** The eight character fingerprint of the n-th signer's key: the one label every page gives that passkey. */
export const passkeyHex8 = (world: PasskeyTreasury, n: number): string =>
  passkeyFingerprint(parsePasskeySignerText(world.signerLines[n] ?? "").keyData);

/** Choose the n-th signer in the select named `name` on the page. */
export async function pickSigner(
  t: Tab,
  selectName: string,
  world: PasskeyTreasury,
  n: number,
): Promise<void> {
  const hex8 = passkeyHex8(world, n);
  const picked = await t.evaluate<boolean>(
    `(() => {
      const s = document.querySelector('select[name=${json(selectName)}]');
      const o = [...(s?.options ?? [])].find((x) => x.textContent.includes(${json(`passkey ${hex8}`)}));
      if (!s || !o) return false;
      s.value = o.value;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  if (!picked) throw new Error(`the proposer list has no passkey ${hex8}`);
}

/** Answer the typed confirmation inside `scope`: the id or code it asks for, the tails of first payees, the tick. */
export async function answerConfirmation(
  t: Tab,
  scope: string,
  code: string,
  tails: readonly string[] = [],
): Promise<void> {
  const names = await t.evaluate<string[]>(
    `[...document.querySelectorAll(${json(`${scope} input[name^="confirm-"]`)})].map((e) => e.name)`,
  );
  for (const a of confirmationAnswers(names, code, tails)) {
    const selector = `${scope} input[name="${a.name}"]`;
    if ("check" in a) await t.click(selector);
    else await t.fill(selector, a.type);
  }
}

/**
 * Waits until the approve section's result line says an approval was posted. The section arms again
 * once the proposal has been read after the approval, so a wait on its "done" state can miss it: the
 * line stays, and an error state stops the wait.
 */
export async function waitApproved(
  t: Tab,
  section: string,
  what: string,
  timeoutMs: number,
): Promise<void> {
  const answer = await t.waitFor<string>(
    `(() => {
      const line = document.querySelector(${json(`${section} ${tid("approve-result")}`)})?.textContent ?? '';
      if (/^Approved/.test(line.trim())) return 'ok';
      if (document.querySelector(${json(section)})?.dataset.state === 'error')
        return 'STOP:' + line.slice(0, 300);
      return false;
    })()`,
    what,
    timeoutMs,
  );
  if (answer.startsWith("STOP:")) throw new Error(`${what}: the page said ${answer.slice(5)}`);
}

/**
 * The proposal page of `id`, approved by the signer whose passkey this tab holds: the typed id, the
 * passkey, and the wait until the approval is recorded.
 */
export async function approveOnPage(
  t: Tab,
  origin: string,
  id: string,
  /** When given, receives one line for each passkey request the page made: what it asked for. */
  asked?: string[],
): Promise<string> {
  if (asked)
    await t.send("Page.addScriptToEvaluateOnNewDocument", { source: RECORD_PASSKEY_REQUESTS });
  await t.goto(`${origin}/proposal/${id}`);
  await t.waitReady("main[data-state]", 120_000);
  const section = tid("approve");
  await t.waitFor<boolean>(
    `document.querySelector(${json(section)})?.dataset.state === 'idle'`,
    "the approve section",
    90_000,
  );
  const text = await t.text(section);
  const code =
    /Type the proposal's short id (\S+), (?:the one in the heading of this page|the start of the fingerprint on this page), to approve/.exec(
      text,
    )?.[1];
  const tails = [...text.matchAll(/never paid (G[A-Z2-7]{55})/g)].map((m) => m[1] ?? "");
  await answerConfirmation(t, section, code ?? id.slice(0, 12), tails);
  await t.waitEnabled(`${section} ${tid("approve-passkey")}`, 10_000);
  await t.click(`${section} ${tid("approve-passkey")}`);
  await waitApproved(t, section, "the passkey's approval", 240_000);
  if (asked) asked.push(...(await t.evaluate<string[]>("window.__passkeyRequests ?? []")));
  return text;
}

/** Runs before the page's own code: notes each `navigator.credentials.get` the page makes (the challenge's first bytes and how many passkeys were allowed). */
const RECORD_PASSKEY_REQUESTS = `(() => {
  window.__passkeyRequests = [];
  const get = navigator.credentials.get.bind(navigator.credentials);
  navigator.credentials.get = (o) => {
    const c = o?.publicKey?.challenge;
    const hex = c ? [...new Uint8Array(c.buffer ?? c)].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('') : '';
    window.__passkeyRequests.push('challenge ' + hex + ' of ' + (c ? (c.byteLength ?? c.length) : 0) + ' bytes, ' + (o?.publicKey?.allowCredentials?.length ?? 'any') + ' passkeys allowed');
    return get(o);
  };
})()`;

/** The keystore the sets execute with: one funded key that is not a signer, imported by name. */
export async function importExecutor(keys: string, secret: string): Promise<void> {
  await carriedOk(
    ["key", "import", "executor", "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
    { stdin: [secret, LIVE_PASSPHRASE] },
  );
}

/**
 * Execute a ready proposal on its own page with the paste path: the page prepares the transaction,
 * a local key stands in for the wallet and signs exactly the export, and the page checks and sends
 * it. Repeats for each chunk until the pool shows the proposal executed. Returns the hashes of the
 * chunks the page lists.
 */
export async function executeOnPage(
  t: Tab,
  origin: string,
  id: string,
  executor: Keypair,
): Promise<string[]> {
  const section = tid("execute");
  for (let round = 0; round < 6; round++) {
    await t.goto(`${origin}/proposal/${id}`);
    await t.waitReady("main[data-state]", 120_000);
    const status = await t.text(tid("status"));
    if (/executed/.test(status) && !/partially/.test(status)) break;
    await t.waitFor<boolean>(
      `document.querySelector(${json(section)})?.dataset.state === 'idle'`,
      "the execute section",
      120_000,
    );
    await t.fill(`${section} input[name="executor"]`, executor.publicKey());
    const code =
      /Type the proposal's short id (\S+), (?:the one in the heading of this page|the start of the fingerprint on this page), to execute/.exec(
        await t.text(section),
      )?.[1];
    if (!code) throw new Error("the execute section does not print the short id it asks for");
    await t.fill(`${section} input[name="confirm-id"]`, code);
    await t.waitEnabled(`${section} ${tid("execute-paste")}`, 10_000);
    await t.click(`${section} ${tid("execute-paste")}`);
    const exported = await t.waitFor<string>(
      `document.querySelector(${json(`${section} ${tid("paste-export")}`)})?.value || false`,
      "the transaction to sign",
      120_000,
    );
    await t.fill(
      `${section} textarea[name="paste-signed"]`,
      signedExport(exported, network.passphrase, executor),
    );
    await t.waitEnabled(`${section} ${tid("paste-submit")}`, 10_000);
    await t.click(`${section} ${tid("paste-submit")}`);
    await t.waitFor<boolean>(
      `document.querySelector(${json(section)})?.dataset.state === 'done'`,
      "the page to send the chunk",
      240_000,
    );
  }
  await t.goto(`${origin}/proposal/${id}`);
  await t.waitReady("main[data-state]", 120_000);
  const chunks = await t.text(tid("chunks"));
  const hashes = [...chunks.matchAll(/\b[0-9a-f]{64}\b/g)].map((m) => m[0]);
  if (hashes.length === 0 || !/executed/.test(await t.text(tid("status"))))
    throw new Error(`the page does not show the proposal executed: ${chunks.slice(0, 300)}`);
  return hashes;
}

export const rulesOnChain = async (account: string) =>
  (await readSmartState(server, network, account, TESTNET_READ_SOURCE, TESTNET_POLICIES, {})).rules;

/**
 * Draft a change on a govern panel inside `scope` of the open page, type the change id and post it
 * with the proposer's passkey. Returns the proposal's id and the text of the draft.
 */
export async function postDrafted(
  t: Tab,
  scope = "",
): Promise<{ id: string; draft: string; tails: number }> {
  const at = (sel: string): string => `${scope} ${sel}`.trim();
  await t.waitEnabled(at(tid("govern-check")), 30_000);
  await t.click(at(tid("govern-check")));
  await t.waitForOrRetry<boolean>(
    `!!document.querySelector(${json(at(tid("govern-draft")))}) || !!document.querySelector(${json(at(tid("govern-refused")))}) || (document.querySelector(${json(at(tid("govern-result")))})?.textContent ?? '').length > 0`,
    "the page to draft the change or refuse it",
    120_000,
  );
  if (!(await t.waitForSelector(at(tid("govern-draft")), 1000))) {
    const said =
      (await t.text(at(tid("govern-refused"))).catch(() => "")) ||
      (await t.text(at(tid("govern-result"))).catch(() => ""));
    throw new Error(`no draft: ${said}`);
  }
  const draft = await t.text(at(tid("govern-draft")));
  const code = /Type (?:the change id )?([^\s,]+),?[^.]*? to post/.exec(draft)?.[1];
  if (!code) throw new Error(`the draft asks for no typed id: ${draft.slice(0, 300)}`);
  // A standing order's payee the treasury never paid is typed back like a payout's: its last characters.
  const tails = [...draft.matchAll(/never paid (G[A-Z2-7]{55})/g)].map((m) => m[1] ?? "");
  await answerConfirmation(t, at(tid("govern-draft")), code, tails);
  await t.waitEnabled(at(tid("govern-passkey")), 10_000);
  await t.click(at(tid("govern-passkey")));
  const linked = await t.waitForSelector(at(tid("govern-link")), 90_000);
  if (!linked)
    throw new Error(
      `nothing was posted: ${(await t.text(at(tid("govern-result")))).slice(0, 400)}`,
    );
  const id = await t.evaluate<string>(
    `document.querySelector(${json(at(tid("govern-link")))}).getAttribute('href').split('/').pop()`,
  );
  return { id, draft, tails: tails.length };
}
