import { readFileSync } from "node:fs";
import {
  address,
  asTxSigner,
  createHorizon,
  createSmartProposal,
  DEFAULT_ALLOWED_ORIGINS,
  draftOf,
  i128,
  invokeAsSource,
  loadClassicAccount,
  openProposal,
  PoolClient,
  passkeyOriginsWith,
  policiesMap,
  prepareSorobanTransaction,
  readAccountRules,
  readContract,
  scopeScVal,
  sendSoroban,
  signerScVal,
  signProposer,
  TESTNET_CONTRACTS,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  thresholdParams,
  vec,
  voidVal,
  waitForTransaction,
  xdrString,
} from "@motion-carried/core";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { contentSecurityPolicy, webOrigins } from "../web-config.js";
import {
  type AppServer,
  type Browser,
  findChrome,
  freePort,
  launchBrowser,
  serveApp,
  type Tab,
} from "./browser.js";
import { carried, carriedOk, LIVE_PASSPHRASE } from "./carried-driver.js";
import { assertPayingKeysNotStored } from "./key-scan.js";
import { startPool, stopPools } from "./localpool.js";
import {
  approveOnPage,
  asOne,
  ceremonyText,
  type PasskeyTreasury,
  pickSigner,
  postDrafted,
  rulesOnChain,
  watchCeremonies,
} from "./passkey-web.js";
import { repoPath } from "./repo.js";
import { scratchDir } from "./scratch.js";
import { confirmationAnswers } from "./signing-pages.js";
import { submitClassic } from "./submit.js";
import {
  allOnChain,
  createAccounts,
  creationXlm,
  explorer,
  finish,
  funded,
  nativeBalance,
  network,
  noteFaucetCall,
  sendNative,
  server,
  setup,
  skip,
  step,
  XLM,
} from "./support.js";
import { addVirtualAuthenticator } from "./virtual-authenticator.js";
import { buildWebApp } from "./web-app.js";

/**
 * A new person's walk through the golden path with inputs of their own, in a real headless Chrome
 * with virtual passkey authenticators, on the test network, against a local pool. Not the suggested
 * values: three signers with a governance threshold of 2 and a payout threshold of 2, a weekly limit
 * with seven decimals, a payout of an amount with seven decimals to a payee the treasury never paid,
 * a long label with awkward characters, wrong amounts typed into the payout page, approvals from two
 * other browsers that each hold one passkey, an execution with a key the page makes (no wallet), and
 * a standing order proposed, approved, executed and paid from the pages. Each step is timed and the
 * passkey ceremonies are counted.
 *
 * Needs a Chrome or Chromium: CHROME_PATH, or the puppeteer cache (see browser.ts).
 */
const TITLE = "a new person's walk through the golden path, with inputs of their own";

const chrome = findChrome();
if (!chrome) {
  skip(
    "a new person's walk through the golden path with their own inputs",
    "no Chrome or Chromium binary: set CHROME_PATH to one, or install Chrome for Testing into the puppeteer cache, and run it again",
  );
  finish(TITLE);
}

const LIMIT = "250.1234567";
const AMOUNT = "1.2345678";
const AMOUNT_STROOPS = 12_345_678n;
const LABEL =
  'Q4 "ops" <b>rent</b> & payroll; 付款 Ünïcode ∑ 🚀 with a long tail that goes on and on to make the line awkward to fit';

const scratch = scratchDir("web-walk");
const appPort = await freePort();
const origin = `http://localhost:${appPort}`;
const pool = await startPool(scratch.dir, {
  env: { POOL_ALLOWED_ORIGINS: [...DEFAULT_ALLOWED_ORIGINS, origin].join(",") },
});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const root = await funded("standard");
const payee = Keypair.random();
const orderPayee = Keypair.random();
// A second token the treasury is made to pay: an asset a throwaway issuer makes, its contract, a payee with a trustline.
const issuer = Keypair.random();
const tokenPayee = Keypair.random();
const TOKEN = new Asset("WALK", issuer.publicKey());
const TOKEN_LIMIT = "5.5";
const TOKEN_AMOUNT = "1.5";
const TOKEN_AMOUNT_STROOPS = 15_000_000n;
const tokenContract = TOKEN.contractId(network.passphrase);
/** A proposal of the walk's own treasury (its payouts are executed by the time the width claim runs, so the open list is empty). */
let walkProposal: string | undefined;
let app: AppServer | undefined;
let browser: Browser | undefined;
let tab: Tab | undefined;
let authenticator: string | undefined;
let counter: ReturnType<typeof watchCeremonies> | undefined;
let world: (PasskeyTreasury & { plan: string }) | undefined;
let treasury = "";
let orderRule = 0;
const json = JSON.stringify;
const tid = (name: string): string => `[data-testid="${name}"]`;
const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing: an earlier setup failed`);
  return value;
};
const seconds = (since: number): string => `${((Date.now() - since) / 1000).toFixed(1)} s`;
const timings: string[] = [];

/** Wait until the books section has answered, whatever it said: the page is usable before that. */
const settledBooks = (t: Tab): Promise<boolean> =>
  t.waitFor<boolean>(
    `['ready', 'error', 'unavailable'].includes(document.querySelector(${json(tid("books"))})?.dataset.state)`,
    "the books section",
    240_000,
  );

async function confirmCreate(t: Tab): Promise<string> {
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
 * The requests the tab has sent to the faucet, from the browser's own network events (a page cannot
 * lose them, unlike its resource timing buffer of 250 entries). Any address counts: a treasury's
 * faucet button asks for the contract address, a page-made paying key for a G address.
 */
const faucetRequests = (t: Tab): number =>
  t.requests.filter((r) => /friendbot/i.test(r.url)).length;

/** Execute a ready proposal on its page with the key the page makes: the typed short id, then one faucet request. */
async function executeWithPageKey(t: Tab, id: string): Promise<string[]> {
  const section = tid("execute");
  const before = faucetRequests(t);
  await t.goto(`${origin}/proposal/${id}`);
  await t.waitReady("main[data-state]", 120_000);
  await t.waitFor<boolean>(
    `document.querySelector(${json(section)})?.dataset.state === 'idle'`,
    "the execute section",
    120_000,
  );
  if (faucetRequests(t) !== before) throw new Error("the page asked the faucet before the button");
  const asked =
    /Type the proposal's short id (\S+), (?:the one in the heading of this page|the start of the fingerprint on this page), to execute/.exec(
      await t.text(section),
    )?.[1];
  if (!asked) throw new Error("the execute section prints no short id");
  await t.fill(`${section} input[name="confirm-id"]`, asked);
  const button = `${section} ${tid("execute-page-key")}`;
  await t.waitEnabled(button, 10_000);
  await t.click(button);
  noteFaucetCall();
  await t.waitFor<boolean>(
    `document.querySelector(${json(section)})?.dataset.state === 'done'`,
    "the page to send the proposal",
    420_000,
  );
  let hashes: string[] = [];
  for (let i = 0; i < 40 && hashes.length === 0; i++) {
    const chunks = await t.text(tid("chunks"));
    if (/landed|executed/.test(chunks))
      hashes = [...chunks.matchAll(/\b[0-9a-f]{64}\b/g)].map((m) => m[0]);
    if (hashes.length === 0) await sleep(2000);
  }
  if (hashes.length === 0) throw new Error("the page shows no landed chunk");
  await allOnChain(hashes);
  return hashes;
}

/** Propose a payout on its page as the first signer, with the page's own confirmations; returns the proposal's id. */
async function proposeOnPage(opts: {
  readonly line: string;
  readonly label: string;
  readonly payeeAddress: string;
  readonly amountText: string;
  /** Choose this token in the page's "Pay in" list first. */
  readonly pickToken?: string;
}): Promise<{ id: string; proposed: string }> {
  const { line, label, payeeAddress, amountText, pickToken } = opts;
  const w = need(world, "the treasury");
  const started = Date.now();
  const x = await asOne(need(browser, "the browser"), w, 0);
  await x.goto(`${origin}/propose/${treasury}`);
  await x.waitSettled("main[data-state]", 120_000);
  await x.waitForSelector(tid("propose"), 120_000);
  await pickSigner(x, "signer", w, 0);
  await x.fill('input[name="label"]', label);
  await x.fill('textarea[name="payees"]', line);
  if (pickToken) await choosePayIn(x, pickToken);
  await x.waitEnabled(tid("propose-check"), 10_000);
  await x.click(tid("propose-check"));
  const state = await x.waitFor<string>(
    `(() => { const d = document.querySelector(${json(tid("propose-draft"))}); if (d) return d.dataset.state; const s = document.querySelector(${json(tid("propose"))}); return s?.dataset.state === 'error' ? 'error' : false; })()`,
    "the page to draft the payout",
    120_000,
  );
  if (state !== "ready")
    throw new Error(
      `the payout is "${state}": ...${(await x.text(tid("propose"))).replace(/\s+/g, " ").slice(-700)}`,
    );
  const facts = await x.text(tid("confirm-facts"));
  if (!facts.includes(payeeAddress) || !facts.includes(amountText))
    throw new Error(`the facts lack the payee or the amount: ${facts.slice(0, 500)}`);
  const shown = await x.text(tid("propose-draft"));
  const token = /Type (?:the change id )?([^\s,]+),?[^.]*? to post/.exec(shown)?.[1];
  const tails = [...shown.matchAll(/never paid (G[A-Z2-7]{55})/g)].map((m) => m[1] ?? "");
  if (tails.length !== 1) throw new Error(`${tails.length} first payees asked, not 1`);
  const names = await x.evaluate<string[]>(
    `[...document.querySelectorAll(${json(`${tid("propose-draft")} input[name^="confirm-"]`)})].map((e) => e.name)`,
  );
  for (const a of confirmationAnswers(names, token ?? "", tails)) {
    const selector = `${tid("propose-draft")} input[name="${a.name}"]`;
    if ("check" in a) await x.click(selector);
    else await x.fill(selector, a.type);
  }
  await x.waitEnabled(tid("propose-passkey"), 10_000);
  await x.click(tid("propose-passkey"));
  await x.waitFor<boolean>(
    `['done', 'error'].includes(document.querySelector(${json(tid("propose"))})?.dataset.state)`,
    "the page to finish posting",
    120_000,
  );
  const href = await x.evaluate<string>(
    `document.querySelector(${json(tid("propose-link"))})?.getAttribute('href') ?? ''`,
  );
  const id = /\/proposal\/([0-9a-f]{64})$/.exec(href)?.[1];
  if (!id)
    throw new Error(
      `the page links "${href}": ${(await x.text(tid("propose-result"))).slice(0, 300)}`,
    );
  return { id, proposed: seconds(started) };
}

/** Choose a token in the propose page's "Pay in" list. */
async function choosePayIn(x: Tab, label: string): Promise<void> {
  const ok = await x.evaluate<boolean>(
    `(() => {
      const s = document.querySelector(${json(tid("propose-token"))});
      const o = [...(s?.options ?? [])].find((e) => e.textContent.trim().split(' (')[0] === ${json(label)});
      if (!s || !o) return false;
      s.value = o.value;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  if (!ok) throw new Error(`the propose page offers no "${label}" to pay in`);
}

/** Approve with the passkeys of signers 2 and 3, each in a browser that holds only its own. */
async function approveWithOthers(id: string): Promise<string> {
  const w = need(world, "the treasury");
  const b = need(browser, "the browser");
  const out: string[] = [];
  for (const n of [1, 2]) {
    const t0 = Date.now();
    await approveOnPage(await asOne(b, w, n), origin, id);
    out.push(`signer ${n + 1} in ${seconds(t0)}`);
  }
  return out.join(", ");
}

try {
  await setup(
    "the web app is built for the local pool (lab off) and served on localhost with the hosted site's policy; Chrome starts with an empty profile; a payee account that has never been paid and the order's payee are made",
    async () => {
      const env = {
        ...process.env,
        VITE_POOL_URL: pool.url,
        VITE_NETWORK: "testnet",
        VITE_LAB: "off",
        VITE_PASSKEY_ORIGINS: origin,
      };
      const dist = scratch.path("app");
      await buildWebApp(dist, env);
      app = await serveApp(dist, contentSecurityPolicy(webOrigins(env)), appPort);
      browser = await launchBrowser(chrome);
      counter = watchCeremonies(browser);
      tab = await browser.newTab();
      await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await tab.send("Page.bringToFront");
      authenticator = await addVirtualAuthenticator(tab);
      const hash = await createAccounts(root, [payee, orderPayee]);
      const version = await browser.cdp.send<{ product: string }>("Browser.getVersion");
      return `${version.product} at ${origin}; ${explorer(hash)}`;
    },
  );

  await setup(
    "a second token is made for the treasury to pay: a throwaway issuer makes the asset WALK, its asset contract is deployed, and a payee holds a trustline to it",
    async () => {
      const made = await createAccounts(root, [issuer, tokenPayee]);
      const sorobanTx = async (source: Keypair, op: never) => {
        const account = await server.getAccount(source.publicKey());
        const tx = new TransactionBuilder(account, {
          fee: "1000000",
          networkPassphrase: network.passphrase,
        })
          .addOperation(op)
          .setTimeout(120)
          .build();
        // The one sender every Soroban transaction of this repository goes through.
        const { hash } = await sendSoroban(
          server,
          asTxSigner(source),
          await prepareSorobanTransaction(server, tx),
          network.passphrase,
        );
        const done = await waitForTransaction(server, hash);
        if (done.status !== "SUCCESS") throw new Error(`a setup transaction failed (${hash})`);
        return hash;
      };
      const deployed = await sorobanTx(
        issuer,
        Operation.createStellarAssetContract({ asset: TOKEN }) as never,
      );
      const horizon = createHorizon(network);
      const info = await loadClassicAccount(horizon, tokenPayee.publicKey());
      const trustTx = new TransactionBuilder(new Account(tokenPayee.publicKey(), info.sequence), {
        fee: "1000",
        networkPassphrase: network.passphrase,
      })
        .addOperation(Operation.changeTrust({ asset: TOKEN }))
        .setTimeout(120)
        .build();
      trustTx.sign(tokenPayee);
      const trust = (await submitClassic(horizon, trustTx)).hash;
      return `${tokenContract}: ${explorer(made)} ${explorer(deployed)} ${explorer(trust)}`;
    },
  );

  await step(
    "a treasury of three passkeys, governance 2, payout 2, with a weekly limit of 250.1234567 XLM, is made on the creation page by someone who has never seen it: two passkeys are made in this browser, the third in another, and the plan names the passkey prompts before the first one",
    async () => {
      const t = need(tab, "the browser tab");
      const b = need(browser, "the browser");
      const c = need(counter, "the ceremony counter");
      const started = Date.now();
      const before = c.mark();
      await t.goto(`${origin}/create`);
      await t.waitReady();
      await t.waitForSelector(tid("create-add-passkey"));
      const count = (): Promise<number> =>
        t.evaluate<number>(
          `document.querySelector(${json(tid("create-signers"))}).value.split('\\n').filter(Boolean).length`,
        );
      for (const name of ["ana", "ben"]) {
        const n = await count();
        await t.fill(tid("create-passkey-name"), name);
        await t.click(tid("create-add-passkey"));
        await t.waitFor<boolean>(
          `document.querySelector(${json(tid("create-signers"))}).value.split('\\n').filter(Boolean).length > ${n}`,
          `the passkey ${name} to be listed`,
          60_000,
        );
      }
      const elsewhere = await b.newIsolatedTab();
      const other = await addVirtualAuthenticator(elsewhere);
      await elsewhere.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await elsewhere.goto(`${origin}/passkey`);
      await elsewhere.waitForSelector(tid("passkey-register"));
      await elsewhere.fill('input[name="name"]', "cy");
      await elsewhere.click(tid("passkey-register"));
      if (!(await elsewhere.waitForSelector(tid("signer-line"), 30_000)))
        throw new Error(await elsewhere.text(tid("passkey-result")));
      const third = await elsewhere.value(tid("signer-line"));
      const mine = await t.evaluate<string>(
        `document.querySelector(${json(tid("create-signers"))}).value`,
      );
      await t.fill(tid("create-signers"), `${mine.trim()}\n${third}`);
      await t.fill(tid("create-governance"), "2");
      await t.fill(tid("create-payout"), "2");
      await t.fill(tid("create-limit"), LIMIT);
      if (
        !(await t.evaluate<boolean>(
          `/pay XLM only/.test(document.querySelector(${json(tid("create-tokens-say"))})?.textContent ?? '')`,
        ))
      )
        throw new Error(
          "the creation page does not say it pays XLM only before a second token is named",
        );
      await t.fill(tid("create-token"), `WALK:${issuer.publicKey()}`);
      await t.waitForSelector(tid("create-token-limit"), 10_000);
      await t.fill(tid("create-token-limit"), TOKEN_LIMIT);
      await t.evaluate(
        `(() => { const s = document.querySelector('select[name="period"]'); s.value = 'week'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`,
      );
      const signerLines = (
        await t.evaluate<string>(`document.querySelector(${json(tid("create-signers"))}).value`)
      )
        .split("\n")
        .filter(Boolean);
      if (signerLines.length !== 3) throw new Error(`${signerLines.length} signer lines, not 3`);
      const plan = await confirmCreate(t);
      if (!/Mode: FULL/.test(plan)) throw new Error(`not a full setup: ${plan.slice(0, 400)}`);
      if (!/payout WALK/.test(plan) || !/payout XLM/.test(plan))
        throw new Error(`the plan lacks a payout rule for each token: ${plan.slice(0, 700)}`);
      const prompts = await t.text(tid("create-prompts")).catch(() => "");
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
      treasury = (await t.text(tid("create-account"))).trim();
      const mainHeld = await t.send<{ credentials: Record<string, unknown>[] }>(
        "WebAuthn.getCredentials",
        { authenticatorId: need(authenticator, "the authenticator") },
      );
      const otherHeld = await elsewhere.send<{ credentials: Record<string, unknown>[] }>(
        "WebAuthn.getCredentials",
        { authenticatorId: other },
      );
      world = {
        treasury,
        signerLines,
        credentials: [...mainHeld.credentials, ...otherHeld.credentials],
        plan,
      };
      const rules = await rulesOnChain(treasury);
      const summary = rules.map((r) => ({
        id: r.id,
        name: r.name,
        policies: r.policies.map((p) =>
          p.kind === "threshold" ? `threshold ${p.threshold}` : p.kind,
        ),
      }));
      if (
        !rules.some((r) => r.name === "payout WALK") ||
        !rules.some((r) => r.name === "payout XLM")
      )
        throw new Error(`the treasury lacks a payout rule per token: ${json(summary)}`);
      if (rules.some((r) => r.id === 0))
        throw new Error(`the setup rule 0 is still on the treasury: ${json(summary)}`);
      const used = c.since(before);
      timings.push(`create ${seconds(started)}`);
      return `${treasury} created in ${seconds(started)}; ${ceremonyText(used)}; the page said before the first prompt: "${prompts.slice(0, 160)}"; rules on the chain ${json(summary)}`;
    },
  );

  await step(
    "the treasury page funds a new treasury from the faucet on one press, and says so",
    async () => {
      const t = need(tab, "the browser tab");
      const started = Date.now();
      await t.goto(`${origin}/treasury/${treasury}`);
      await t.waitReady("main[data-state]", 180_000);
      const usable = seconds(started);
      await settledBooks(t);
      timings.push(
        `fresh treasury page: every section but the books ready ${usable}, all sections settled ${seconds(started)}`,
      );
      const asked = faucetRequests(t);
      // The treasury, and the key the page makes to pay for keeping its balance entry alive.
      noteFaucetCall(2);
      await t.click(tid("treasury-fund"));
      await t.waitFor<boolean>(
        `/funded/.test(document.querySelector(${json(tid("treasury-fund-result"))})?.textContent ?? '')`,
        "the faucet to fund the treasury",
        120_000,
      );
      const said = await t.text(tid("treasury-fund-result"));
      // The request is counted from the browser's own network events, which a page cannot lose; the
      // page's resource timing buffer holds 250 entries and drops later ones once it is full, which
      // a treasury page that reads the chain for its books can reach.
      if (faucetRequests(t) - asked < 2)
        throw new Error("the faucet was not asked twice (the treasury, and the page's fee key)");
      if (!/Its balance entry was extended to 90 days/.test(said))
        throw new Error(`the funding did not say its balance entry was extended: ${said}`);
      const timing = await t.evaluate<string>(
        "(() => { const r = performance.getEntriesByType('resource'); return r.length + ' resource timing entries, ' + r.filter((e) => e.name.includes('friendbot')).length + ' for the faucet'; })()",
      );
      return `${said.slice(0, 260)}; treasury page ready in ${seconds(started)}; ${timing}`;
    },
  );

  await step(
    "wrong amounts typed on the payout page are refused in plain words and nothing is posted: eight decimals, a negative amount, zero, a payee that is not an address, and an amount above the weekly limit",
    async () => {
      const w = need(world, "the treasury");
      const x = await asOne(need(browser, "the browser"), w, 0);
      await x.goto(`${origin}/propose/${treasury}`);
      await x.waitSettled("main[data-state]", 120_000);
      await x.waitForSelector(tid("propose"), 120_000);
      await pickSigner(x, "signer", w, 0);
      const cases: [string, string][] = [
        ["eight decimals", `${payee.publicKey()},1.12345678`],
        ["negative", `${payee.publicKey()},-1`],
        ["zero", `${payee.publicKey()},0`],
        ["not an address", "GNOTANADDRESS,1"],
        ["above the limit", `${payee.publicKey()},250.1234568`],
      ];
      const said: string[] = [];
      const wanted: Record<string, RegExp> = {
        "eight decimals": /decimal|7 places|seven/i,
        negative: /negative|positive|more than|sign|amount/i,
        zero: /zero|more than|positive|amount/i,
        "not an address": /not a valid/i,
        "above the limit": /limit|room|exceed|spend/i,
      };
      for (const [name, line] of cases) {
        await x.fill('textarea[name="payees"]', line);
        await x.fill('input[name="label"]', "wrong input");
        await x.waitEnabled(tid("propose-check"), 10_000);
        await x.click(tid("propose-check"));
        const ended = await x.waitFor<string>(
          `(() => {
          const d = document.querySelector(${json(tid("propose-draft"))});
          const s = document.querySelector(${json(tid("propose"))});
          if (d) return 'draft:' + d.dataset.state;
          return s?.dataset.state === 'error' ? 'error' : false;
        })()`,
          `the page to answer the wrong input "${name}"`,
          120_000,
        );
        const shown = (await x.text(tid("propose"))).replace(/\s+/g, " ");
        if (ended === "draft:ready") {
          const postable = await x.evaluate<boolean>(
            `!!document.querySelector(${json(tid("propose-passkey"))}) && !document.querySelector(${json(tid("propose-passkey"))}).disabled`,
          );
          said.push(
            `${name}: DRAFT READY (${postable ? "postable after typing" : "not postable"}): ${shown.slice(0, 160)}`,
          );
        } else {
          const tail = shown.slice(-420);
          if (
            name !== "not an address" &&
            /is not a valid G, M or C address|there is no amount/.test(tail)
          )
            throw new Error(`the line for "${name}" was not read as a payee line: ...${tail}`);
          if (!wanted[name]?.test(tail))
            throw new Error(`the refusal for "${name}" does not say why: ...${tail}`);
          said.push(`${name}: ...${tail.slice(-230)}`);
        }
      }
      const ready = said.filter((s) => s.includes("DRAFT READY"));
      if (ready.length > 0) throw new Error(`the page drafted wrong input: ${ready.join(" | ")}`);
      return said.join(" || ");
    },
  );

  await step(
    "a payout of 1.2345678 XLM to a payee the treasury never paid, with a long awkward label, is proposed on the page by the first signer (the page asks for the last characters of the payee), approved by the other two signers each in a browser holding one passkey, and executed with a key the page makes: the payee gains exactly 1.2345678 XLM",
    async () => {
      const c = need(counter, "the ceremony counter");
      const before = c.mark();
      const { id, proposed } = await proposeOnPage({
        line: `${payee.publicKey()},${AMOUNT}`,
        label: LABEL,
        payeeAddress: payee.publicKey(),
        amountText: "1.2345678",
      });
      walkProposal = id;
      const approvals = await approveWithOthers(id);
      const payeeBefore = await nativeBalance(payee.publicKey());
      const t = need(tab, "the browser tab");
      const executing = Date.now();
      const hashes = await executeWithPageKey(t, id);
      const got = (await nativeBalance(payee.publicKey())) - payeeBefore;
      if (got !== AMOUNT_STROOPS)
        throw new Error(`the payee gained ${got} stroops, not ${AMOUNT_STROOPS}`);
      const kept = await assertPayingKeysNotStored(t, 1);
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 5).join(" | "));
      timings.push(`payout proposed ${proposed}, executed in ${seconds(executing)}`);
      return `proposed in ${proposed}; approvals ${approvals}; executed in ${seconds(executing)} (${hashes.map(explorer).join(" ")}); ${ceremonyText(c.since(before))}; the payee gained exactly ${AMOUNT} XLM; ${kept}`;
    },
  );

  await step(
    "the treasury page's books show the payout with its seven decimals and prove the statement against the chain",
    async () => {
      const t = need(tab, "the browser tab");
      const started = Date.now();
      await t.goto(`${origin}/treasury/${treasury}`);
      await t.waitReady("main[data-state]", 180_000);
      const usable = seconds(started);
      const books = tid("books");
      await settledBooks(t);
      timings.push(
        `established treasury page: every section but the books ready ${usable}, all sections settled ${seconds(started)}`,
      );
      const words = (await t.text(books)).replace(/\s+/g, " ");
      if (!/1\.2345678/.test(words))
        throw new Error(`the books do not show the payout: ${words.slice(0, 700)}`);
      return `books in ${seconds(started)}: ${words.slice(0, 320)}`;
    },
  );

  const tokenBalance = async (who: string): Promise<bigint> =>
    scValToNative(
      await readContract(server, network, TESTNET_READ_SOURCE, tokenContract, "balance", [
        address(who),
      ]),
    ) as bigint;

  await step(
    "the treasury is funded with its second token, WALK, which the issuer sends to the treasury's address, and the propose page offers to pay in XLM or WALK",
    async () => {
      const funding = 100n * 10_000_000n;
      const out = await invokeAsSource(server, network, issuer, {
        contract: tokenContract,
        function: "transfer",
        args: [address(issuer.publicKey()), address(treasury), i128(funding)],
      });
      if (out.status !== "SUCCESS") throw new Error(`the token transfer failed (${out.hash})`);
      if ((await tokenBalance(treasury)) !== funding)
        throw new Error("the treasury does not hold the token it was sent");
      const x = await asOne(need(browser, "the browser"), need(world, "the treasury"), 0);
      await x.goto(`${origin}/propose/${treasury}`);
      await x.waitSettled("main[data-state]", 120_000);
      await x.waitForSelector(tid("propose-token"), 60_000);
      const shown = await x.evaluate<string[]>(
        `[...document.querySelector(${json(tid("propose-token"))}).options].map((o) => o.textContent.trim())`,
      );
      const offered = shown.map((o) => o.split(" (")[0] ?? "");
      if (offered.join(",") !== "XLM,WALK") throw new Error(`the page offers ${shown.join(", ")}`);
      // Each name is unverified, so the contract that identifies the token stands beside it.
      if (!shown.every((o) => /\(C[A-Z2-7]{5}\.\.\.[A-Z2-7]{4}\)$/.test(o)))
        throw new Error(`a token is offered without its contract: ${shown.join(", ")}`);
      if (!/unverified/.test(await x.text("main")))
        throw new Error("the propose page does not say that a token's name is unverified");
      return `the treasury holds ${funding / 10_000_000n} WALK ${explorer(out.hash)}; the propose page offers ${offered.join(" and ")}`;
    },
  );

  await step(
    "a payout of 1.5 WALK is proposed on the propose page by choosing WALK in its list, approved by the other two signers and executed on the pages with a key the page makes: the payee gains exactly 1.5 WALK, and a payout above the 5.5 WALK limit is refused in words before anything is posted",
    async () => {
      const c = need(counter, "the ceremony counter");
      const before = c.mark();
      // Over the limit: refused at the check, nothing posted.
      const x = await asOne(need(browser, "the browser"), need(world, "the treasury"), 0);
      await x.goto(`${origin}/propose/${treasury}`);
      await x.waitSettled("main[data-state]", 120_000);
      await x.waitForSelector(tid("propose-token"), 60_000);
      await pickSigner(x, "signer", need(world, "the treasury"), 0);
      await choosePayIn(x, "WALK");
      await x.fill('textarea[name="payees"]', `${tokenPayee.publicKey()},5.5000001`);
      await x.fill('input[name="label"]', "over the WALK limit");
      await x.waitEnabled(tid("propose-check"), 10_000);
      await x.click(tid("propose-check"));
      const ended = await x.waitFor<string>(
        `(() => {
          const d = document.querySelector(${json(tid("propose-draft"))});
          const s = document.querySelector(${json(tid("propose"))});
          if (d) return 'draft:' + d.dataset.state;
          return s?.dataset.state === 'error' ? 'error' : false;
        })()`,
        "the page to answer a payout above the WALK limit",
        120_000,
      );
      const shown = (await x.text(tid("propose"))).replace(/\s+/g, " ");
      if (ended === "draft:ready" || !/limit|room|exceed|spend/i.test(shown.slice(-500)))
        throw new Error(
          `the page did not refuse the payout above the limit: ${ended} ...${shown.slice(-400)}`,
        );
      const { id, proposed } = await proposeOnPage({
        line: `${tokenPayee.publicKey()},${TOKEN_AMOUNT}`,
        label: "WALK payout",
        payeeAddress: tokenPayee.publicKey(),
        amountText: TOKEN_AMOUNT,
        pickToken: "WALK",
      });
      const approvals = await approveWithOthers(id);
      const payeeBefore = await tokenBalance(tokenPayee.publicKey());
      const t = need(tab, "the browser tab");
      const executing = Date.now();
      const hashes = await executeWithPageKey(t, id);
      const got = (await tokenBalance(tokenPayee.publicKey())) - payeeBefore;
      if (got !== TOKEN_AMOUNT_STROOPS)
        throw new Error(`the payee gained ${got} stroops of WALK, not ${TOKEN_AMOUNT_STROOPS}`);
      const kept = await assertPayingKeysNotStored(t, 1);
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 5).join(" | "));
      timings.push(`WALK payout proposed ${proposed}, executed in ${seconds(executing)}`);
      return `above the limit: ...${shown.slice(-200)}; proposed in ${proposed}; approvals ${approvals}; executed in ${seconds(executing)} (${hashes.map(explorer).join(" ")}); ${ceremonyText(c.since(before))}; the payee gained exactly ${TOKEN_AMOUNT} WALK; ${kept}`;
    },
  );

  /** The verify page's answer to a pack file, once it has finished. */
  const verifyOnPage = async (file: string): Promise<{ text: string; attest: boolean }> => {
    const t = need(tab, "the browser tab");
    await t.goto(`${origin}/verify`);
    await t.waitForSelector('input[type="file"]');
    const page = await t.send<{ root: { nodeId: number } }>("DOM.getDocument");
    const input = await t.send<{ nodeId: number }>("DOM.querySelector", {
      nodeId: page.root.nodeId,
      selector: 'input[type="file"]',
    });
    await t.send("DOM.setFileInputFiles", { files: [file], nodeId: input.nodeId });
    await t.waitFor<boolean>(
      `/(HOLDS|FAILED|cannot be checked|could not)/.test(document.querySelector(${json(tid("result"))})?.textContent ?? '')`,
      "the verify page to answer about the pack",
      180_000,
    );
    return {
      text: await t.text(tid("result")),
      attest: await t.evaluate<boolean>(`!!document.querySelector(${json(tid("attest"))})`),
    };
  };
  const cliEnv = { MOTION_CARRIED_PASSKEY_ORIGINS: origin };
  const where = ["--pool", pool.url];

  await step(
    "a treasury that took several dust transfers from one sender has an audit pack that holds on the verify page and on `carried audit verify`, with the dust folded into one row that carries the count",
    async () => {
      const hashes: string[] = [];
      for (let i = 0; i < 3; i++) hashes.push(await sendNative(root, treasury, BigInt(2000 + i)));
      await allOnChain(hashes);
      let file = "";
      let folded = 0;
      for (let tries = 0; tries < 12 && folded < 2; tries++) {
        file = scratch.path(`dust-audit-${tries}.json`);
        await carriedOk(["audit", "pack", treasury, ...where, "--out", file], { env: cliEnv });
        const pack = JSON.parse(readFileSync(file, "utf8")) as {
          statement: { assets: { lines: { movement: { id: string; folded?: number } }[] }[] };
        };
        folded = Math.max(
          0,
          ...pack.statement.assets.flatMap((a) =>
            a.lines
              .filter((l) => l.movement.id.startsWith("fold:"))
              .map((l) => l.movement.folded ?? 0),
          ),
        );
        if (folded < 2) await sleep(5000);
      }
      // The pool reads the chain in steps, so the three may be stored as one folded row of two and one plain row of the third.
      if (folded < 2)
        throw new Error(`the pack folds ${folded} transfers, not at least 2 of the 3 sent`);
      const cli = await carried(["audit", "verify", file, "--json", ...where], { env: cliEnv });
      const checks = (
        JSON.parse(cli.stdout) as { checks: { id: string; status: string; text: string }[] }
      ).checks;
      const bad = checks.filter((c) => c.status === "failed");
      if (cli.code !== 0)
        throw new Error(
          `exit ${cli.code}: ${bad
            .map((c) => `${c.id}: ${c.text}`)
            .join(" | ")
            .slice(0, 1500)}`,
        );
      const page = await verifyOnPage(file);
      if (/FAILED/.test(page.text) || !/HOLDS/.test(page.text))
        throw new Error(`the verify page said: ${page.text.slice(0, 1200)}`);
      return `the pack folds ${folded} of the 3 incoming transfers into one row; the command line and the verify page both say it holds; ${hashes.map(explorer).join(" ")}`;
    },
  );

  let outside:
    | {
        account: string;
        holder: Keypair;
        governance: Awaited<ReturnType<typeof readAccountRules>>[number];
      }
    | undefined;

  await step(
    "a governance proposal built outside the product, adding a rule that lets one signer move the limited token with no limit, is posted to the pool and the proposal page shows the critical limit-bypass warning before anyone approves",
    async () => {
      const PASS = LIVE_PASSPHRASE;
      const keys = scratch.path("keys");
      const big = await funded("creator");
      const holder = Keypair.random();
      const deployer = Keypair.random();
      await createAccounts(big, [holder, deployer], await creationXlm(big));
      for (const [name, secret] of [
        ["outside", holder.secret()],
        ["deployer2", deployer.secret()],
      ] as const)
        await carriedOk(
          ["key", "import", name, "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
          { stdin: [secret, PASS] },
        );
      await carriedOk(["key", "new", "bob", "--keys-dir", keys, "--passphrase-stdin"], {
        stdin: [PASS],
      });
      const args = [
        "treasury",
        "create",
        "smart",
        ...where,
        "--name",
        "outside proposals",
        "--signer",
        "outside",
        "--signer",
        "bob",
        "--governance-threshold",
        "2",
        "--payout-threshold",
        "2",
        "--limit",
        "10",
        "--no-extend",
        "--key",
        "deployer2",
        "--passphrase-stdin",
        "--keys-dir",
        keys,
      ];
      const plan = await carried([...args, "--json"], { env: cliEnv, stdin: [PASS] });
      const code = /--expect (\S+)/.exec(`${plan.stdout}${plan.stderr}`)?.[1];
      if (plan.code !== 2 || !code) throw new Error(`the plan run exited ${plan.code}`);
      const made = await carriedOk([...args, "--expect", code], {
        env: cliEnv,
        stdin: [PASS, PASS, PASS],
      });
      const account = made.account as string;
      const rules = await readAccountRules(
        server,
        network,
        TESTNET_POLICIES,
        account,
        holder.publicKey(),
      );
      const governance = rules.find((r) => /governance/i.test(r.name));
      if (!governance) throw new Error("the new treasury has no governance rule");
      const now = Math.floor(Date.now() / 1000);
      // The call is written out by hand: a new rule on the limited token with one signer and no policy at all.
      const drafted = openProposal(
        await createSmartProposal(server, network, {
          account,
          creator: holder.publicKey(),
          sourceAccount: holder.publicKey(),
          calls: [
            {
              contract: account,
              function: "add_context_rule",
              args: [
                scopeScVal({ kind: "call", contract: TESTNET_CONTRACTS.nativeAsset }),
                xdrString("one signer"),
                voidVal(),
                vec([signerScVal(governance.signers[0] as (typeof governance.signers)[number])]),
                policiesMap([]),
              ],
            },
          ],
          ruleIds: [governance.id],
          now,
          label: "built elsewhere",
          directory: TESTNET_POLICIES,
          units: { [TESTNET_CONTRACTS.nativeAsset]: { symbol: "XLM", decimals: 7 } },
        }),
        now,
      );
      await new PoolClient({
        baseUrl: pool.url,
        chain: false,
        passkey: passkeyOriginsWith([origin]),
      }).create(draftOf(drafted), signProposer(drafted, holder));
      const t = need(tab, "the browser tab");
      await t.goto(`${origin}/proposal/${drafted.id}`);
      await t.waitReady("main[data-state]", 180_000);
      const page = (await t.text("main")).replace(/\s+/g, " ");
      if (!/can move the same token as the limited rule/.test(page) || !/critical/i.test(page))
        throw new Error(
          `the proposal page shows no critical limit-bypass warning: ${page.slice(0, 900)}`,
        );
      outside = { account, holder, governance };
      const at = page.search(/critical/i);
      return `proposal ${drafted.id.slice(0, 12)} posted by a client of its own; the page says: ${page.slice(Math.max(0, at - 60), at + 260)}`;
    },
  );

  if (process.env.WALK_ORDER !== "off")
    await step(
      "a standing order of two payments of 1 XLM to a new payee is proposed on the treasury page, approved by two other browsers, executed with a key the page makes, and the page's Send button pays it once it is due: the payee gains exactly 1 XLM",
      async () => {
        const w = need(world, "the treasury");
        const started = Date.now();
        const x = await asOne(need(browser, "the browser"), w, 0);
        await x.goto(`${origin}/treasury/${treasury}`);
        await x.waitReady("main[data-state]", 180_000);
        await x.click(tid("order-new"));
        const form = tid("order-form");
        await x.waitForSelector(`${form} input[name="order-payee"]`, 30_000);
        await x.fill('input[name="order-payee"]', orderPayee.publicKey());
        await x.fill('input[name="order-amount"]', "1");
        await x.fill('input[name="order-every"]', "60s");
        await x.fill('input[name="order-payments"]', "2");
        await x.evaluate(
          `(() => { const s = document.querySelector('select[name="order-first-kind"]'); s.value = 'in'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`,
        );
        await x.fill('input[name="order-first"]', "3m");
        await x.fill('input[name="order-name"]', "rent");
        await x.waitForSelector(`${tid("new-order")} select[name="govern-signer"]`, 90_000);
        await pickSigner(x, "govern-signer", w, 0);
        const posted = await postDrafted(x, tid("new-order"));
        if (posted.tails !== 1) throw new Error(`${posted.tails} first payees asked, not 1`);
        const approvals = await approveWithOthers(posted.id);
        const t = need(tab, "the browser tab");
        const hashes = await executeWithPageKey(t, posted.id);
        const found = (await rulesOnChain(treasury)).find((r) => r.name === "rent");
        orderRule = need(found, "the order's rule").id;
        // Wait until the order is due, reading the page as a person does.
        const box = tid(`order-${orderRule}`);
        let due = false;
        for (let i = 0; i < 80 && !due; i++) {
          await t.goto(`${origin}/treasury/${treasury}`);
          await t.waitReady("main[data-state]", 120_000);
          await t.waitFor<boolean>(
            `document.querySelector(${json(tid("orders"))})?.getAttribute('data-state') === 'ready'`,
            "the orders section",
            60_000,
          );
          const status = await t.evaluate<string>(
            `document.querySelector(${json(box)})?.getAttribute('data-status') ?? ''`,
          );
          due = status === "due" || status === "overdue";
          if (!due) await sleep(10_000);
        }
        if (!due) throw new Error("the order was not due after the wait");
        const before = await nativeBalance(orderPayee.publicKey());
        noteFaucetCall();
        await t.click(`${box} ${tid("order-send")}`);
        await t.waitFor<boolean>(
          `!!document.querySelector(${json(`${box} ${tid("order-sent")}`)}) || !!document.querySelector(${json(`${box} ${tid("order-refused")}`)})`,
          "the page to send the payment or refuse it",
          240_000,
        );
        if (
          await t.evaluate<boolean>(
            `!!document.querySelector(${json(`${box} ${tid("order-refused")}`)})`,
          )
        )
          throw new Error(`refused: ${await t.text(`${box} ${tid("order-refused")}`)}`);
        const got = (await nativeBalance(orderPayee.publicKey())) - before;
        if (got !== XLM) throw new Error(`the order's payee gained ${got} stroops, not 1 XLM`);
        timings.push(`standing order proposed to paid ${seconds(started)}`);
        return `proposed, approved (${approvals}), executed (${hashes.map(explorer).join(" ")}) and paid from the page in ${seconds(started)}, of which the wait for the first due time is about 3 minutes`;
      },
    );

  await step(
    "a governance proposal built outside the product, adding a rule on the treasury itself that one signer can use, shows on its proposal page the critical warning that it needs fewer approvals than governance, and the sentence that says which key can then act alone and that nobody could before; the same sentence is in the confirmation the approver reads",
    async () => {
      const o = need(outside, "the treasury made by the outside-proposal claim");
      const now = Math.floor(Date.now() / 1000);
      const drafted = openProposal(
        await createSmartProposal(server, network, {
          account: o.account,
          creator: o.holder.publicKey(),
          sourceAccount: o.holder.publicKey(),
          calls: [
            {
              contract: o.account,
              function: "add_context_rule",
              args: [
                scopeScVal({ kind: "call", contract: o.account }),
                xdrString("solo governance"),
                voidVal(),
                vec([
                  signerScVal(o.governance.signers[0] as (typeof o.governance.signers)[number]),
                ]),
                policiesMap([{ policy: TESTNET_POLICIES.threshold, params: thresholdParams(1) }]),
              ],
            },
          ],
          ruleIds: [o.governance.id],
          now,
          label: "built elsewhere, weaker",
          directory: TESTNET_POLICIES,
          units: { [TESTNET_CONTRACTS.nativeAsset]: { symbol: "XLM", decimals: 7 } },
        }),
        now,
      );
      await new PoolClient({
        baseUrl: pool.url,
        chain: false,
        passkey: passkeyOriginsWith([origin]),
      }).create(draftOf(drafted), signProposer(drafted, o.holder));
      const t = need(tab, "the browser tab");
      await t.goto(`${origin}/proposal/${drafted.id}`);
      await t.waitReady("main[data-state]", 180_000);
      const decode = (await t.text(tid("decode"))).replace(/\s+/g, " ");
      if (
        !/critical/i.test(decode) ||
        !/needs 1 approval, fewer than the 2 the strongest rule/.test(decode)
      )
        throw new Error(`no critical warning about the weaker rule: ${decode.slice(0, 900)}`);
      const said = /After this change: .*?\(now: nobody alone\)\./.exec(decode)?.[0];
      if (!said || !/alone can change rules, signers and policies of the treasury/.test(said))
        throw new Error(`the sentence is missing or wrong: ${decode.slice(0, 900)}`);
      await t.waitFor<boolean>(
        `document.querySelector(${json(tid("approve"))})?.dataset.state === 'idle'`,
        "the approve section",
        120_000,
      );
      const facts = (await t.text(tid("confirm-facts")).catch(() => "")).replace(/\s+/g, " ");
      if (!/After this change: /.test(facts))
        throw new Error(`the confirmation facts do not carry the sentence: ${facts.slice(0, 600)}`);
      return `proposal ${drafted.id.slice(0, 12)}: "${said.slice(0, 260)}"`;
    },
  );

  await step(
    "the reference treasury's page says in one line near the top that it is a read-only example whose passkeys were discarded and points to Make your own; every action that needs a signer is off with that reason (propose a payout, propose a standing order, change approvals, cancel an order), the faucet button is off with its own reason (funding needs no signer, but nobody can pay out of the example, so more test XLM would only be locked up), and the reads, the drill and the rent link stay on",
    async () => {
      const source = readFileSync(
        repoPath("packages", "web", "src", "data", "reference.ts"),
        "utf8",
      );
      const reference = /REFERENCE_TREASURY: string \| undefined =\s*"(C[A-Z2-7]{55})"/.exec(
        source,
      )?.[1];
      if (!reference) throw new Error("the app names no reference treasury");
      const t = need(tab, "the browser tab");
      const asked = faucetRequests(t);
      await t.goto(`${origin}/treasury/${reference}`);
      await t.waitReady("main[data-state]", 240_000);
      const banner = (await t.text(tid("reference-readonly"))).replace(/\s+/g, " ");
      if (!/read-only example/.test(banner) || !/passkeys.*were discarded/.test(banner))
        throw new Error(`the banner is wrong: ${banner}`);
      if (!/Make your own/.test(banner))
        throw new Error(`the banner does not point to Make your own: ${banner}`);
      const near = await t.evaluate<boolean>(
        `(() => { const b = document.querySelector(${json(tid("reference-readonly"))}); const h = document.querySelector('main h1'); return !!b && !!h && !!(h.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) && document.querySelector('main').innerText.indexOf(b.innerText) < 600; })()`,
      );
      if (!near) throw new Error("the banner is not near the top of the page");
      const off = ["propose-link", "treasury-fund", "order-new", "govern-open"];
      const said: string[] = [];
      for (const id of off) {
        const state = await t.evaluate<string>(
          `(() => { const e = document.querySelector(${json(tid(id))}); return e ? (e.disabled === true ? 'off' : 'on') : 'missing'; })()`,
        );
        if (state !== "off") throw new Error(`${id} is ${state} on the reference treasury`);
        const why = await t.text(tid(`${id}-reason`));
        const funding = id === "treasury-fund";
        if (!/read-only example/.test(why)) throw new Error(`${id} gives no reason: ${why}`);
        if (funding) {
          if (!/funding it needs no signer/.test(why) || !/locked up/.test(why))
            throw new Error(`the faucet button's reason is not its own: ${why}`);
          if (/passkeys were discarded|nothing that needs a signer/.test(why))
            throw new Error(`the faucet button gives the wrong reason: ${why}`);
        } else if (!/passkeys were discarded/.test(why)) {
          throw new Error(`${id} gives no reason: ${why}`);
        }
        said.push(id);
      }
      const cancels = await t.evaluate<string>(
        `JSON.stringify([...document.querySelectorAll(${json(tid("order-cancel"))})].map((e) => e.disabled === true))`,
      );
      if (cancels.includes("false")) throw new Error(`a cancel button is on: ${cancels}`);
      for (const on of ["drill", "rent-open", "authority"]) {
        if (!(await t.waitForSelector(tid(on), 60_000)))
          throw new Error(`${on} is gone from the page`);
      }
      if (
        await t.evaluate<boolean>(
          `document.querySelector(${json(tid("rent-open"))})?.tagName !== 'A'`,
        )
      )
        throw new Error("the rent link is not a link");
      if (faucetRequests(t) !== asked) throw new Error("the page asked the faucet");
      return `banner: "${banner.slice(0, 160)}"; off with the reason: ${said.join(", ")}, ${JSON.parse(cancels).length} cancel button${JSON.parse(cancels).length === 1 ? "" : "s"}; the drill, the rent link and the authority map are on`;
    },
  );

  await step(
    "the landing, create, treasury, propose and proposal pages fit a 375 pixel wide screen with no sideways scrolling, with the walk's own long addresses and hashes on them",
    async () => {
      const t = need(tab, "the browser tab");
      const widths: string[] = [];
      await t.send("Emulation.setDeviceMetricsOverride", {
        width: 375,
        height: 812,
        deviceScaleFactor: 2,
        mobile: false,
      });
      try {
        const fits = async (name: string, path: string): Promise<void> => {
          await t.goto(`${origin}${path}`);
          // The landing page loads nothing, so its main settles as idle; the others as ready.
          const state = await t.waitSettled("main[data-state]", 240_000);
          if (state !== "ready" && state !== "idle")
            throw new Error(`${name} ended in state ${state}`);
          await sleep(800);
          const m = JSON.parse(
            await t.evaluate<string>(
              `(() => { const de = document.documentElement; const over = [...document.querySelectorAll('body *')].filter((e) => e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0).slice(0, 4).map((e) => e.tagName.toLowerCase() + (e.dataset.testid ? '[' + e.dataset.testid + ']' : '') + ' ' + e.scrollWidth + ' over ' + e.clientWidth); return JSON.stringify({ inner: innerWidth, scroll: de.scrollWidth, over }); })()`,
            ),
          ) as { inner: number; scroll: number; over: string[] };
          widths.push(`${name} ${m.scroll}`);
          if (m.inner !== 375) throw new Error(`${name}: the window is ${m.inner} wide, not 375`);
          if (m.scroll > m.inner)
            throw new Error(
              `${name} is ${m.scroll} px wide on a 375 px screen (${m.over.join("; ")})`,
            );
        };
        await fits("landing", "/");
        await fits("create", "/create");
        await fits("treasury", `/treasury/${treasury}`);
        const link = walkProposal === undefined ? "" : `/proposal/${walkProposal}`;
        if (!/^\/proposal\/[0-9a-f]{64}$/.test(link))
          throw new Error("the walk kept no proposal of its own treasury to open");
        await fits("propose", `/propose/${treasury}`);
        await fits("proposal", link);
      } finally {
        await t.send("Emulation.clearDeviceMetricsOverride", {});
      }
      return `document widths on a 375 px screen: ${widths.join(", ")}`;
    },
  );
} finally {
  await browser?.close();
  await app?.close();
}

console.log(`timings: ${timings.join("; ")}`);
stopPools();
scratch.remove();
finish(TITLE);
