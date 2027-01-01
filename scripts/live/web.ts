import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHorizon, DEFAULT_TESTNET_POOL } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { contentSecurityPolicy, webOrigins } from "../web-config.js";
import {
  type AppServer,
  type Browser,
  findChrome,
  launchBrowser,
  serveApp,
  sleep,
  type Tab,
} from "./browser.js";
import { carried, carriedOk, keystoreAs, LIVE_PASSPHRASE, text } from "./carried-driver.js";
import { decodeBlock, firstDifference, keyLines, missingKeyLines } from "./decode-compare.js";
import { faucetRequests } from "./key-scan.js";
import { startPool, stopPools } from "./localpool.js";
import { LOCKED_ISSUER } from "./mainnet-accounts.js";
import { repoPath } from "./repo.js";
import { scratchDir } from "./scratch.js";
import { confirmationAnswers } from "./signing-pages.js";
import {
  allOnChain,
  createAccounts,
  explorer,
  finish,
  funded,
  network,
  setup,
  skip,
  step,
} from "./support.js";
import { buildWebApp } from "./web-app.js";

/**
 * The web app's read pages in a real headless Chrome, on the test network, against a local pool.
 *
 * A classic 2 of 3 treasury is made through the real `carried` program and one payout with two
 * payees is proposed. The web app is built into a scratch folder for that pool (VITE_LAB=off, as
 * the hosted site is), served the way the host serves it with the Content-Security-Policy the
 * hosted site sends, and each page is read in the browser and compared with what the command line
 * prints for the same proposal. Then the treasury's signers turn private reads on and the same
 * page is read without and with a read token saved on the Private treasuries page.
 *
 * Needs a Chrome or Chromium: CHROME_PATH, or the puppeteer cache (see browser.ts). Without one the
 * set is a single SKIP with the reason. Nothing is signed in the browser.
 */
const TITLE = "the web app's read pages";

const chrome = findChrome();
if (!chrome) {
  skip(
    "the web app's read pages match the command line in a real browser: the proposal decode, the verify page, the treasury page, a private treasury and its read token, with no policy violation",
    "no Chrome or Chromium binary: set CHROME_PATH to one, or install Chrome for Testing into the puppeteer cache, and run it again",
  );
  finish(TITLE);
}

const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing: an earlier setup failed`);
  return value;
};

const scratch = scratchDir("web");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;
const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const as = keystoreAs(keys);

// ------------------------------------------------------------------ what a page only reading looks like

// The Soroban RPC is asked with POST for every read too (the JSON-RPC method is in the body), so a request is a write when it is not a GET, or when it is a POST whose JSON-RPC method sends or changes something.
const READS = new Set([
  "getLedgerEntries",
  "getLatestLedger",
  "getHealth",
  "getNetwork",
  "getLedgers",
  "getEvents",
  "getTransaction",
  "getTransactions",
  "getVersionInfo",
  "simulateTransaction",
]);
const isRead = (r: { method: string; url: string; body: string }): boolean => {
  if (["GET", "HEAD", "OPTIONS"].includes(r.method)) return true;
  if (r.method !== "POST" || !/\/\/soroban[^/]*\//.test(r.url)) return false;
  try {
    const call = JSON.parse(r.body) as { method?: unknown };
    return typeof call.method === "string" && READS.has(call.method);
  } catch {
    return false;
  }
};
/** The requests a page sent from the n-th on that write: none of a page that only reads. */
const writes = (t: Tab, from: number): string[] =>
  t.requests
    .slice(from)
    .filter((r) => !isRead(r))
    .map((r) => `${r.method} ${r.url} ${r.body.slice(0, 80)}`);

/**
 * The read-only twin of the guided route, walked as a person without a passkey walks it: from the
 * creation page's offer, on the reference treasury, in a copy of the app built for the hosted pool
 * (read only here). Nothing in it signs, posts or asks a faucet.
 */
const TWIN_CLAIM =
  "a person with no passkey can walk the guided route on the reference treasury: the creation page offers the walk, steps 1, 2 and 7 are the real refusal, the real payout in the list, and the real books with the payout's id verified, the governance change and the standing order can be drafted and read but cannot be posted, the bar fits 360 px, and the page sent no request that writes and none to a faucet";

async function twinClaim(): Promise<string> {
  const must = (ok: boolean, what: string): void => {
    if (!ok) throw new Error(what);
  };
  const REFERENCE_TREASURY = "CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H";
  const REFERENCE_PAYOUT = "00188b1a0f6afad7783ba359d4b457d2dcfcab47526c68be3527e2a5ff5c0cd2";
  const at = (name: string): string => `[data-testid="${name}"]`;
  const env = {
    ...process.env,
    VITE_POOL_URL: DEFAULT_TESTNET_POOL,
    VITE_NETWORK: "testnet",
    VITE_LAB: "off",
  };
  const dist = scratch.path("app-twin");
  await buildWebApp(dist, env);
  const served = await serveApp(dist, contentSecurityPolicy(webOrigins(env)));
  const b = await launchBrowser(chrome);
  try {
    const page = await b.newIsolatedTab();
    const stepLine = async (): Promise<string> => (await page.text(at("guide-step"))).trim();
    const here = async (what: string, path: RegExp): Promise<void> => {
      await page.waitFor<boolean>(
        `${path}.test(location.pathname + location.search)`,
        what,
        30_000,
      );
    };

    // 1. The offer on the creation page, with a passkey-capable browser: the walk is offered, not forced.
    await page.goto(`${served.url}/create`);
    await page.waitReady();
    await page.waitForSelector(at("guide-twin-offer"), 30_000);
    const offer = (await page.text(at("guide-twin-offer"))).replace(/\s+/g, " ").trim();
    must(
      /^No passkey on this device\? Walk the same route on the example treasury\.$/.test(offer),
      `the offer says "${offer}"`,
    );
    must(
      !(await page.evaluate<boolean>(
        `!!document.querySelector(${JSON.stringify(at("guide-bar"))})`,
      )),
      "a bar is shown before any guide was begun",
    );
    await page.click(at("guide-twin-start"));
    await here("the first page", /^\/(\?.*)?$/);
    await page.waitForSelector(`${at("guide-bar")}[data-mode="twin"]`, 30_000);
    must(/^Step 1 of 7: See the claim$/.test(await stepLine()), `step: ${await stepLine()}`);
    const honest = await page.text(at("guide-honest"));
    must(/example treasury/i.test(honest), `the step says "${honest}"`);
    must(
      /nothing is sent and the faucet is not asked/i.test(await page.text(at("guide-bar"))),
      "the bar does not say it sends nothing and asks no faucet",
    );

    // 2. The reference treasury, its list, and the payout through the list.
    await page.click(at("guide-twin-next"));
    await here("the reference treasury", new RegExp(`^/treasury/${REFERENCE_TREASURY}`));
    await page.waitFor<boolean>(
      `document.querySelector('${at("proposals")}')?.getAttribute('data-state') === 'ready'`,
      "the proposals list to be read",
      120_000,
    );
    must(/^Step 2 of 7/.test(await stepLine()), `step: ${await stepLine()}`);
    await page.click(`${at("proposals")} a[href="/proposal/${REFERENCE_PAYOUT}"]`);
    await here("the payout", new RegExp(`^/proposal/${REFERENCE_PAYOUT}`));
    await page.waitReady("main[data-state]", 120_000);
    must(/^Step 2 of 7/.test(await stepLine()), `step on the payout: ${await stepLine()}`);

    // 7. The books, then the verify box with the payout's id.
    await page.click(at("guide-twin-next"));
    await here("the books step", new RegExp(`^/treasury/${REFERENCE_TREASURY}\\?step=7`));
    await page.waitFor<boolean>(
      `!!document.querySelector('${at("proof")}')`,
      "the books to be read",
      180_000,
    );
    must(/^Step 7 of 7/.test(await stepLine()), `step: ${await stepLine()}`);
    const proof = (await page.text(at("proof"))).trim();
    must(proof.length > 20, `the books headline is "${proof}"`);
    await page.click(at("guide-twin-next"));
    await here("the Verify page", /^\/verify\?step=7/);
    await page.waitForSelector(at("verify-suggest"), 30_000);
    must(
      /example payout/i.test(await page.text(at("verify-suggest"))),
      "the suggestion does not name the example payout",
    );
    await page.click(at("verify-suggest"));
    await page.click('button[type="submit"]');
    await page.waitFor<boolean>(
      `/proposal/i.test(document.querySelector('${at("recognised")}')?.textContent ?? '') && !!document.querySelector('${at("result")} ${at("decode")}')`,
      "the verify page to show the payout's decode",
      90_000,
    );

    // The previews: drafted and read, never posted.
    await page.click(at("guide-preview-govern"));
    await here("the governance preview", new RegExp(`^/govern/${REFERENCE_TREASURY}`));
    await page.waitForSelector(`${at("govern-panel")} select[name="govern-signer"]`, 120_000);
    must(
      /^Preview only on the read-only example/.test((await page.text(at("govern-example"))).trim()),
      "the governance page does not say it is a preview",
    );
    const picked = await page.evaluate<string>(
      `(() => {
        const s = document.querySelector('select[name="rule"]');
        if (!s) return 'no rule list';
        const o = [...s.options].find((x) => /payout/i.test(x.textContent)) ?? s.options[0];
        if (!o) return 'no rules';
        s.value = o.value;
        s.dispatchEvent(new Event('change', { bubbles: true }));
        return o.textContent;
      })()`,
    );
    const needs = /needs (\d+) of (\d+)/.exec(picked);
    const threshold = needs && Number(needs[1]) > 1 ? String(Number(needs[1]) - 1) : "2";
    await page.fill('input[name="threshold"]', threshold);
    await page.waitEnabled(at("govern-check"), 10_000);
    await page.click(at("govern-check"));
    await page.waitFor<boolean>(
      `!!document.querySelector('${at("govern-draft")}') || !!document.querySelector('${at("govern-refused")}')`,
      "the change to be drafted or refused",
      120_000,
    );
    must(
      await page.evaluate<boolean>(`!!document.querySelector('${at("govern-draft")}')`),
      `the change was not drafted for "${picked}" threshold ${threshold}: ${(await page.text(at("govern-refused"))).slice(0, 200)}`,
    );
    // Everything the page asks for is answered, as a signer would: the buttons that post stay off all the same.
    const changeId = /Change id (\S+?)\./.exec(await page.text(at("govern-change-id")))?.[1] ?? "";
    const draftSection = at("govern-draft");
    const confirmNames = await page.evaluate<string[]>(
      `[...document.querySelectorAll('${draftSection} input[name^="confirm-"]')].map((e) => e.name)`,
    );
    const draftText = await page.text(draftSection);
    const tails = [...draftText.matchAll(/never paid (G[A-Z2-7]{55})/g)].map((m) => m[1] ?? "");
    for (const a of confirmationAnswers(confirmNames, changeId, tails)) {
      const selector = `${draftSection} input[name="${a.name}"]`;
      if ("check" in a) await page.click(selector);
      else await page.fill(selector, a.type);
    }
    const postButtons = await page.evaluate<{ id: string; disabled: boolean }[]>(
      `[...document.querySelectorAll('[data-testid="govern-passkey"], [data-testid="govern-key"], [data-testid="govern-wallet"], [data-testid="govern-post"]')].map((e) => ({ id: e.getAttribute('data-testid'), disabled: e.disabled }))`,
    );
    must(
      confirmNames.length > 0 && changeId !== "",
      `the draft asked for no confirmation (${confirmNames.length} fields, id "${changeId}")`,
    );
    must(
      postButtons.length > 0 && postButtons.every((p) => p.disabled),
      `a button that posts is enabled on the reference treasury: ${JSON.stringify(postButtons)}`,
    );

    await page
      .click(`${at("guide-bar")} a[href="/treasury/${REFERENCE_TREASURY}?step=7"]`)
      .catch(() => false);
    await page.goto(`${served.url}/treasury/${REFERENCE_TREASURY}?step=orders`);
    await page.waitReady();
    await page.waitForSelector(at("order-form"), 120_000);
    await page.click(at("order-suggest"));
    const payee = await page.value('input[name="order-payee"]');
    must(/^G[A-Z2-7]{55}$/.test(payee), `the suggested payee is "${payee}"`);

    // 360 px: the bar and the page fit without sideways scrolling.
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 360,
      height: 800,
      deviceScaleFactor: 1,
      mobile: true,
    });
    const widths: string[] = [];
    for (const path of ["/", `/treasury/${REFERENCE_TREASURY}`, "/create"]) {
      await page.goto(`${served.url}${path}`);
      await page.waitForSelector(at("guide-bar"), 60_000);
      const wide = await page.evaluate<number>(
        "Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)",
      );
      widths.push(`${path === "/" ? "/" : path.split("/")[1]} ${wide}`);
      must(wide <= 360, `${path} is ${wide} px wide at 360`);
    }

    // A browser that offers no passkeys: the guided route's own button is off with its reason, and the walk is the main action.
    const bare = await b.newIsolatedTab();
    await bare.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "delete window.PublicKeyCredential;",
    });
    await bare.goto(`${served.url}/`);
    await bare.waitForSelector(at("make-your-own"), 60_000);
    await bare.click(at("make-your-own"));
    await bare.waitForSelector(at("guide-make-passkeys"), 60_000);
    must(
      await bare.evaluate<boolean>(
        `document.querySelector('${at("guide-make-passkeys")}').disabled === true`,
      ),
      "the passkey button is on in a browser with no passkeys",
    );
    const reason = (await bare.text(at("guide-passkeys"))).replace(/\s+/g, " ");
    must(/no passkeys/i.test(reason), `the reason says "${reason}"`);
    const bareOffer = (await bare.text(at("guide-twin-offer"))).replace(/\s+/g, " ").trim();
    must(
      /^This browser offers no passkeys\. Walk the same route on the example treasury\.$/.test(
        bareOffer,
      ),
      `the offer without passkeys says "${bareOffer}"`,
    );
    // The own route's bar and the creation page it sits on also fit 360 px.
    await bare.send("Emulation.setDeviceMetricsOverride", {
      width: 360,
      height: 800,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await bare.goto(`${served.url}/create`);
    await bare.waitForSelector(at("guide-bar"), 60_000);
    const bareWide = await bare.evaluate<number>(
      "Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)",
    );
    must(bareWide <= 360, `the own route's creation page is ${bareWide} px wide at 360`);
    const bareSent = writes(bare, 0);
    must(bareSent.length === 0 && faucetRequests(bare) === 0, `no passkey page sent ${bareSent}`);

    const sent = writes(page, 0);
    must(sent.length === 0, `the read-only walk sent: ${sent.join(" | ")}`);
    must(faucetRequests(page) === 0, "the read-only walk asked a faucet");
    must(page.problems.length === 0, page.problems.slice(0, 3).join(" | "));
    return `offer on /create, steps 1, 2 and 7 on the reference treasury (payout through the list, books "${proof.slice(0, 60)}...", verify with the payout's id), governance change "${picked.slice(0, 40)}" drafted with every posting button off, standing order form suggested ${payee.slice(0, 6)}..., widths at 360: ${widths.join(", ")}; ${page.requests.length} requests, none writing, none to a faucet`;
  } finally {
    await b.close();
    await served.close();
  }
}

/**
 * The read-only walk's own "step 7" link, pressed from step 2 on the reference treasury: the address
 * changes only in its query, and the bar must follow it without a reload (and the same for the
 * standing order preview link). Nothing in it signs, posts or asks a faucet.
 */
const TWIN_QUERY_CLAIM =
  "in the read-only walk the bar follows a move that changes only the address's query: from step 2 on the reference treasury the page's own step 7 link turns the bar to step 7, and the standing order preview link turns it to the preview, each without a reload and without a request that writes";

async function twinQueryClaim(): Promise<string> {
  const must = (ok: boolean, what: string): void => {
    if (!ok) throw new Error(what);
  };
  const REFERENCE_TREASURY = "CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H";
  const at = (name: string): string => `[data-testid="${name}"]`;
  const env = {
    ...process.env,
    VITE_POOL_URL: DEFAULT_TESTNET_POOL,
    VITE_NETWORK: "testnet",
    VITE_LAB: "off",
  };
  const dist = scratch.path("app-twin-query");
  await buildWebApp(dist, env);
  const served = await serveApp(dist, contentSecurityPolicy(webOrigins(env)));
  const b = await launchBrowser(chrome);
  try {
    const page = await b.newIsolatedTab();
    const stepLine = async (): Promise<string> => (await page.text(at("guide-step"))).trim();
    await page.goto(`${served.url}/create`);
    await page.waitReady();
    await page.waitForSelector(at("guide-twin-offer"), 30_000);
    await page.click(at("guide-twin-start"));
    await page.waitForSelector(`${at("guide-bar")}[data-mode="twin"]`, 30_000);
    await page.click(at("guide-twin-next"));
    await page.waitFor<boolean>(
      `location.pathname === '/treasury/${REFERENCE_TREASURY}' && location.search === ''`,
      "the reference treasury",
      30_000,
    );
    await page.waitFor<boolean>(
      `/^Step 2 of 7/.test(document.querySelector('${at("guide-step")}')?.textContent?.trim() ?? '')`,
      "the bar at step 2",
      30_000,
    );
    // A marker that a reload would wipe: the page must not be loaded again by the moves below.
    await page.evaluate<boolean>("(window.__stayed = 'yes', true)");
    await page.click(at("guide-twin-next"));
    await page.waitFor<boolean>(
      `location.search === '?step=7'`,
      "the address to carry ?step=7",
      15_000,
    );
    await page.waitFor<boolean>(
      `/^Step 7 of 7/.test(document.querySelector('${at("guide-step")}')?.textContent?.trim() ?? '')`,
      `the bar to turn to step 7 (it says "${await stepLine()}")`,
      15_000,
    );
    must(
      (await page.evaluate<string>("window.__stayed ?? 'reloaded'")) === "yes",
      "the page was loaded again by the step 7 link",
    );
    // The bar offers one next step at a time: after the books come Verify and the governance
    // preview, and the standing order preview link is the governance preview's next step.
    await page.click(at("guide-twin-next"));
    await page.waitFor<boolean>(
      `location.pathname === '/verify'`,
      "the Verify page, the next step after the books",
      15_000,
    );
    await page.click(at("guide-preview-govern"));
    await page.waitFor<boolean>(
      `location.pathname === '/govern/${REFERENCE_TREASURY}'`,
      "the governance preview",
      15_000,
    );
    await page.waitForSelector(at("guide-preview-order"), 15_000);
    await page.click(at("guide-preview-order"));
    await page.waitFor<boolean>(
      `location.search === '?step=orders'`,
      "the address to carry ?step=orders",
      15_000,
    );
    await page.waitFor<boolean>(
      `/^Preview: a standing order/.test(document.querySelector('${at("guide-step")}')?.textContent?.trim() ?? '')`,
      `the bar to turn to the standing order preview (it says "${await stepLine()}")`,
      15_000,
    );
    must(
      (await page.evaluate<string>("window.__stayed ?? 'reloaded'")) === "yes",
      "the page was loaded again by the preview link",
    );
    const sent = writes(page, 0);
    must(sent.length === 0, `the read-only walk sent: ${sent.join(" | ")}`);
    must(faucetRequests(page) === 0, "the read-only walk asked a faucet");
    must(page.problems.length === 0, page.problems.slice(0, 3).join(" | "));
    return "from step 2 on the reference treasury the step 7 link turned the bar to step 7 and the standing order preview link turned it to the preview, with no reload, no write and no faucet request";
  } finally {
    await b.close();
    await served.close();
  }
}

if (process.env.LIVE_ONLY_TWIN === "1") {
  // For working on the walk alone: it needs no account of its own and asks the faucet for nothing.
  await step(TWIN_CLAIM, twinClaim);
  await step(TWIN_QUERY_CLAIM, twinQueryClaim);
  stopPools();
  scratch.remove();
  finish(TITLE);
}

const bank = await funded("small");
const treasury = bank.publicKey();
const payees = [Keypair.random(), Keypair.random()] as const;
const signers: Record<string, string> = {};

let proposalId: string | undefined;
let app: AppServer | undefined;
let browser: Browser | undefined;
let tab: Tab | undefined;
const visited = new Set<string>();

// ------------------------------------------------------------------ the world

await setup(
  "keystore keys: the funded account that becomes the treasury, and three signers",
  async () => {
    await carriedOk(
      ["key", "import", "bank", "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
      { stdin: [bank.secret(), PASS] },
    );
    for (const n of ["t1", "t2", "t3"]) {
      const made = await carriedOk(["key", "new", n, "--keys-dir", keys, "--passphrase-stdin"], {
        stdin: [PASS],
      });
      signers[n] = made.publicKey as string;
    }
    return "4 keys in a throwaway keystore";
  },
);

await setup("create the two payees' accounts, which a payment to each needs", async () =>
  explorer(await createAccounts(bank, [...payees])),
);

await setup(
  "`carried treasury create classic` makes a 2 of 3 treasury of t1, t2 and t3",
  async () => {
    const args = [
      "treasury",
      "create",
      "classic",
      "--key",
      "bank",
      ...["t1", "t2", "t3"].flatMap((n) => ["--signer", n]),
      "--medium",
      "2",
      "--high",
      "2",
      "--name",
      "web pages",
      "--fee",
      "100",
      "--passphrase-stdin",
      "--keys-dir",
      keys,
      ...where,
    ];
    const dry = await carriedOk([...args, "--dry-run"], { stdin: [PASS] });
    const made = await carriedOk([...args, "--expect", String(dry.token)], { stdin: [PASS] });
    await allOnChain([made.transaction as string]);
    // Books open at the account's creation, which is the first transaction Horizon has for it.
    const born = await createHorizon(network)
      .transactions()
      .forAccount(treasury)
      .order("asc")
      .limit(1)
      .call();
    await carriedOk(
      [
        "treasury",
        "register",
        treasury,
        "--creation-tx",
        born.records[0]?.hash ?? "",
        ...as("t1").args,
        ...where,
      ],
      { stdin: as("t1").stdin },
    );
    return `treasury ${treasury}, books registered, ${explorer(made.transaction as string)}`;
  },
);

await setup(
  "one payout with two payees is proposed through `carried propose classic`",
  async () => {
    const a = as("t1");
    const made = await carriedOk(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        treasury,
        "--payee",
        `${payees[0].publicKey()}:1`,
        "--payee",
        `${payees[1].publicKey()}:2`,
        "--label",
        "web pages check",
        ...a.args,
        "--yes",
      ],
      { stdin: a.stdin },
    );
    proposalId = made.id as string;
    return `proposal ${proposalId}`;
  },
);

await setup(
  "the web app is built for the local pool (lab off), served with the hosted site's policy, and Chrome is started",
  async () => {
    const env = {
      ...process.env,
      VITE_POOL_URL: pool.url,
      VITE_NETWORK: "testnet",
      VITE_LAB: "off",
    };
    const dist = scratch.path("app");
    await buildWebApp(dist, env);
    const policy = contentSecurityPolicy(webOrigins(env));
    app = await serveApp(dist, policy);
    browser = await launchBrowser(chrome);
    tab = await browser.newTab();
    const version = await browser.cdp.send<{ product: string }>("Browser.getVersion");
    return `${version.product} at ${app.url}; policy: ${policy}`;
  },
);

// ------------------------------------------------------------------ helpers of the claims

const section = (name: string): string => `[data-testid="${name}"]`;

/** Open a page of the app. */
async function open(path: string): Promise<Tab> {
  const t = need(tab, "the browser tab");
  visited.add(path);
  await t.goto(`${need(app, "the app").url}${path}`);
  return t;
}

let cliText: Promise<string> | undefined;
/** What `carried verify --full` prints for the proposal, from its proposal line to the closing rule. */
function cliDecode(): Promise<string> {
  cliText ??= carried(["verify", need(proposalId, "the proposal"), "--full", ...where]).then(
    (r) => {
      if (r.code !== 0) throw new Error(`carried verify exited ${r.code}: ${text(r).slice(-300)}`);
      return decodeBlock(r.stdout);
    },
  );
  return cliText;
}

/** The page's decode against the command line's: the key lines one by one, then the whole block. */
async function compareDecode(shown: string): Promise<string> {
  const cli = await cliDecode();
  const lines = keyLines(cli);
  for (const p of payees)
    if (!lines.addresses.includes(p.publicKey()))
      throw new Error(`the command line does not print the payee ${p.publicKey()} in full`);
  if (lines.amounts.length !== 2)
    throw new Error(`the command line prints ${lines.amounts.length} amounts, not 2`);
  if (lines.fingerprints.length !== 1)
    throw new Error(
      `the command line prints ${lines.fingerprints.length} fingerprint lines, not 1`,
    );
  const missing = missingKeyLines(lines, shown);
  if (missing.length > 0) throw new Error(`the page lacks: ${missing.join(" | ")}`);
  const diff = firstDifference(cli, decodeBlock(shown));
  if (diff) throw new Error(`the block differs, ${diff}`);
  return `${lines.addresses.length} addresses in full, amounts ${lines.amounts.join(", ")}, ${lines.fingerprints.length} fingerprint line, ${lines.warnings.length} warning line${lines.warnings.length === 1 ? "" : "s"}; ${cli.split("\n").length} lines equal`;
}

/** The CSV the browser saved into the folder, once it is there. */
async function downloaded(folder: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const name = existsSync(folder) ? readdirSync(folder).find((f) => f.endsWith(".csv")) : "";
    if (name) return readFileSync(join(folder, name), "utf8");
    await sleep(200);
  }
  throw new Error("no file was saved");
}

// ------------------------------------------------------------------ the claims

try {
  await step(
    "the proposal page prints the same decode as `carried verify --full`: every payee in full, each amount, the fingerprint and each warning, then the whole block line for line",
    async () => {
      const t = await open(`/proposal/${need(proposalId, "the proposal")}`);
      await t.waitReady();
      return compareDecode(await t.text(section("decode")));
    },
  );

  await step(
    "the verify page says what it recognised: a proposal id shows the same decode, a treasury address links to the treasury page",
    async () => {
      const t = await open("/verify");
      await t.waitForSelector(section("verify-input"));
      const submit = async (value: string, answered: string): Promise<void> => {
        await t.fill(section("verify-input"), value);
        if (!(await t.click('button[type="submit"]'))) throw new Error("there is no submit button");
        await t.waitFor(
          `document.querySelector('main')?.dataset.state === 'error' || (${answered})`,
          "the verify page to answer",
          90_000,
        );
        if ((await t.state("main")) === "error")
          throw new Error(
            `the verify page failed: ${(await t.text(section("result"))).slice(0, 300)}`,
          );
      };
      const recognised = (word: string): string =>
        `/${word}/i.test(document.querySelector('${section("recognised")}')?.textContent ?? '')`;

      await submit(
        need(proposalId, "the proposal"),
        `${recognised("proposal")} && !!document.querySelector('${section("result")} ${section("decode")}')`,
      );
      const said = (await t.text(section("recognised"))).trim();
      const shown = await t.text(`${section("result")} ${section("decode")}`);
      const sameDecode = await compareDecode(shown);

      await submit(
        treasury,
        `${recognised("treasury")} && !!document.querySelector('${section("result")} a[href="/treasury/${treasury}"]')`,
      );
      const saidTreasury = (await t.text(section("recognised"))).trim();
      return `for the proposal id: "${said}", ${sameDecode}; for the treasury address: "${saidTreasury}" with a link to its page`;
    },
  );

  const SECTIONS = [
    "attention",
    "open-proposals",
    "authority",
    "health",
    "books",
    "events",
  ] as const;
  await step(
    "the treasury page loads its sections: what needs attention, the open proposal with a link, the authority map naming the signers, a classic account with no rent, the books with a spending report it hands over as a file, and the events",
    async () => {
      const t = await open(`/treasury/${treasury}`);
      const states: string[] = [];
      for (const name of SECTIONS) {
        const state = await t.waitSettled(section(name), 90_000);
        states.push(`${name} ${state}`);
        const words = (await t.text(section(name))).trim();
        if (words === "") throw new Error(`the ${name} section is empty (${state})`);
        if (state !== "ready")
          throw new Error(`the ${name} section ended in ${state}: ${words.slice(0, 300)}`);
      }
      const id = need(proposalId, "the proposal");
      await t.waitForSelector(`${section("open-proposals")} a[href="/proposal/${id}"]`, 10_000);
      const map = await t.text(section("authority"));
      for (const [name, address] of Object.entries(signers))
        if (!map.includes(address)) throw new Error(`the authority map does not name ${name}`);
      if (!/A classic account has no rent/.test(await t.text(section("health"))))
        throw new Error("the health section does not say a classic account has no rent");
      const waiting = await t.text(section("attention"));
      if (!waiting.includes(`${id.slice(0, 12)} has 0 of 2 approvals`))
        throw new Error(`attention does not list the payout: ${waiting.slice(0, 300)}`);
      const events = await t.text(section("events"));
      if (!events.includes("proposal.created"))
        throw new Error(`the events do not show the proposal: ${events.slice(0, 300)}`);
      const spending = await t.text(section("spending-text"));
      // A line of its own: "NOT PROVEN" must not count.
      if (!/^PROVEN: /m.test(spending) || !spending.includes(payees[0].publicKey()))
        throw new Error(
          `the spending report does not show the payee: ${spending.slice(0, 300)} | ${states.join(", ")} | ${(await t.text(section("books"))).slice(0, 600)}`,
        );
      const folder = scratch.path("downloads");
      await need(browser, "the browser").cdp.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: folder,
      });
      if (!(await t.click(section("spending-csv")))) throw new Error("there is no CSV button");
      const csv = await downloaded(folder);
      if (!csv.startsWith("period,asset,kind,payee,") || !csv.includes(payees[0].publicKey()))
        throw new Error(`the downloaded file is not the report: ${csv.slice(0, 200)}`);
      return states.join(", ");
    },
  );

  await step(
    "a private treasury shows no proposals and says to save a token; with its read token saved on the Private treasuries page it lists them, and with the token removed it is empty again",
    async () => {
      const t = need(tab, "the browser tab");
      const id = need(proposalId, "the proposal");
      const treasuryPage = `/treasury/${treasury}`;
      const listed = async (): Promise<number> => {
        await open(treasuryPage);
        const state = await t.waitSettled(section("open-proposals"), 90_000);
        if (state !== "ready") throw new Error(`the open proposals ended in ${state}`);
        return t.evaluate<number>(
          `document.querySelectorAll('${section("open-proposals")} a[href^="/proposal/"]').length`,
        );
      };

      const a = as("t1");
      await carriedOk(["treasury", "private", "on", treasury, ...where, ...a.args, "--yes"], {
        stdin: a.stdin,
      });
      const issued = await carriedOk(
        ["treasury", "read-token", "issue", treasury, ...where, ...a.args, "--yes"],
        { stdin: a.stdin },
      );
      const token = need(issued.token as string | undefined, "the read token");

      // The pool keeps the privacy flag of a treasury for a few seconds.
      let count = await listed();
      for (let i = 0; i < 6 && count > 0; i++) {
        await sleep(2500);
        count = await listed();
      }
      if (count !== 0) throw new Error(`${count} proposals are listed without a token`);
      const hint = await t.text(section("open-proposals"));
      if (!/save the token on the Private treasuries page/.test(hint))
        throw new Error(`the page does not say to save a token: ${hint}`);

      await open("/tokens");
      await t.waitForSelector('input[name="treasury"]');
      await t.fill('input[name="treasury"]', treasury);
      await t.fill('input[name="token"]', token);
      if (!(await t.click('button[type="submit"]'))) throw new Error("there is no Save button");
      await t.waitFor(
        `(document.querySelector('${section("result")}')?.textContent ?? '').trim() !== ''`,
        "the answer to Save",
      );
      const outcome = (await t.text(section("result"))).trim();
      const rows = await t.evaluate<number>(
        `document.querySelectorAll('${section("saved")} li').length`,
      );
      if (rows !== 1) throw new Error(`${rows} saved tokens after Save: ${outcome}`);
      const held = JSON.stringify(token);
      if (
        !(await t.evaluate<boolean>(
          `Object.keys(localStorage).some((k) => (localStorage.getItem(k) ?? '').includes(${held}))`,
        ))
      )
        throw new Error("the token is not in this browser's local storage");
      if (await t.evaluate<boolean>(`document.body.textContent.includes(${held})`))
        throw new Error("the page prints the token");

      const withToken = await listed();
      if (withToken !== 1) throw new Error(`${withToken} proposals are listed with the token`);
      await t.waitForSelector(`${section("open-proposals")} a[href="/proposal/${id}"]`, 10_000);

      await open("/tokens");
      await t.waitForSelector(`${section("saved")} button`);
      if (!(await t.click(`${section("saved")} button`))) throw new Error("Remove is not there");
      await t.waitFor(
        `document.querySelectorAll('${section("saved")} li').length === 0`,
        "the token to leave the list",
      );
      if (
        await t.evaluate<boolean>(
          `Object.keys(localStorage).some((k) => (localStorage.getItem(k) ?? '').includes(${held}))`,
        )
      )
        throw new Error("the token is still in local storage after Remove");
      const removed = await listed();
      if (removed !== 0) throw new Error(`${removed} proposals are listed after Remove`);
      return `no proposal without a token ("${hint.trim().slice(0, 100)}"); Save: "${outcome.slice(0, 80)}"; with the token the proposal is linked; after Remove the page is empty again and local storage holds no token`;
    },
  );

  await step(
    "no page the browser opened, with the hosted site's policy, raised a policy violation, a console error or an uncaught exception",
    async () => {
      const t = need(tab, "the browser tab");
      if (visited.size === 0) throw new Error("the claims before it opened no page");
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 5).join(" | "));
      const status = t.statusErrors.length;
      return `${visited.size} pages opened (${[...visited].map((p) => p.replace(/[GC][A-Z2-7]{55}|[0-9a-f]{64}/g, "ID")).join(", ")}); ${status} failed load${status === 1 ? "" : "s"} with an HTTP status, which are answers the app handles`;
    },
  );

  await step(
    "the inspect page reads the locked mainnet token issuer from Horizon alone: it says it is read only, that no one can sign for the account, gives the check's first line, says its books cannot be proved rather than proved or mismatched, and asks nothing but the site and Horizon while storing nothing",
    async () => {
      const t = need(tab, "the browser tab");
      const home = need(app, "the app").url;
      const problemsBefore = t.problems.length;
      await open(`/inspect#${LOCKED_ISSUER}`);
      await t.waitReady("main[data-state]", 120_000);

      const notice = await t.text(section("inspect-notice"));
      for (const want of [
        /read only/,
        /already public/,
        /never sent to this site/,
        /only to Horizon/,
      ])
        if (!want.test(notice))
          throw new Error(`the notice lacks ${want}: ${notice.slice(0, 200)}`);

      for (const name of ["inspect-account", "authority", "check", "books"]) {
        const state = await t.waitSettled(section(name), 120_000);
        if (state !== "ready") throw new Error(`${name} ended in ${state}`);
      }
      const authority = await t.text(section("authority"));
      if (!/cannot approve/.test(authority) || !/Possible: no/.test(authority))
        throw new Error(`the map does not say that no one can sign: ${authority.slice(0, 300)}`);
      if (/Possible: yes/.test(authority)) throw new Error("the map says something is possible");

      const check = await t.text(section("check-text"));
      const first = check.split("\n")[0];
      if (first !== `Account ${LOCKED_ISSUER}`)
        throw new Error(`the first line of the check is "${first}"`);
      if (!/no transaction can ever be authorized/.test(check))
        throw new Error("the check does not say that no transaction can ever be authorized");
      if (!/what a locked token issuer does on purpose/.test(check))
        throw new Error("the check does not name a locked issuer");

      const proof = await t.text(section("proof"));
      const proven = await t.evaluate<string>(
        `document.querySelector('${section("proof")}')?.dataset.proven ?? ''`,
      );
      const statement = await t.text(section("statement"));
      if (!/^(Proved|Not proved|The books cannot be proved)/.test(proof))
        throw new Error(`the proof line is "${proof}"`);
      if (proven === "no" && (/^Proved/.test(proof) || !/NOT PROVEN/.test(statement)))
        throw new Error("the books are not proved but the page does not say so");
      if (proven === "yes" && (!/^Proved/.test(proof) || /NOT PROVEN/.test(statement)))
        throw new Error("the page says proved and not proved at once");
      // This account is older than Horizon's history: its opening is unknown, and the words say so.
      if (!/^The books cannot be proved because the history is incomplete/.test(proof))
        throw new Error(`the verdict for the locked issuer is "${proof.slice(0, 120)}"`);
      if (/mismatch/i.test(statement) || /mismatch/i.test(proof))
        throw new Error("books with an unknown opening are called a mismatch");
      if (!/opening unknown/.test(statement) || /opening 0\b/.test(statement))
        throw new Error("the unknown opening is not printed as unknown");
      if (/\bpool\b/i.test(statement)) throw new Error("the page names a pool it never asked");
      if (
        !/burns it \(removes it from circulation\)|issued and still in circulation/.test(
          statement,
        ) ||
        /\s{2}figure/.test(statement) ||
        / {2}figure/.test(statement)
      )
        throw new Error("the issuer sentence is wrong");
      if (/treasury|your team/i.test(authority) || /treasury|your team/i.test(check))
        throw new Error("the page calls the account a treasury or its signers a team");
      if (!/this account's signers/i.test(authority) && !/What this account/.test(authority))
        throw new Error("the map does not say this account's signers");

      const origins = await t.evaluate<string[]>(
        `[...new Set(performance.getEntriesByType("resource").map((e) => new URL(e.name).origin))]`,
      );
      const allowed = new Set([new URL(home).origin, "https://horizon.stellar.org"]);
      const strangers = origins.filter((o) => !allowed.has(o));
      if (strangers.length > 0) throw new Error(`the page asked ${strangers.join(", ")}`);
      if (!origins.includes("https://horizon.stellar.org"))
        throw new Error("the page never asked Horizon");

      const stored = await t.evaluate<string>(
        `(async () => JSON.stringify({ local: localStorage.length, session: sessionStorage.length, cookie: document.cookie.length, databases: indexedDB.databases ? (await indexedDB.databases()).length : 0 }))()`,
      );
      if (stored !== '{"local":0,"session":0,"cookie":0,"databases":0}')
        throw new Error(`the page stored something: ${stored}`);
      const fresh = t.problems.slice(problemsBefore);
      if (fresh.length > 0) throw new Error(fresh.slice(0, 3).join(" | "));
      return `${LOCKED_ISSUER.slice(0, 6)}...${LOCKED_ISSUER.slice(-4)}: read only notice, no signer counts, check opens with "${first.slice(0, 14)}...", books ${proven === "yes" ? "proved" : "not proved, said so"}; requests went to ${origins.map((o) => new URL(o).host).join(" and ")}; nothing stored, no policy violation`;
    },
  );

  // ---------------------------------------------------------------- the front door

  await step(
    "the first page says what the product is in the tagline and the sponsor's sentence, offers the reference treasury (on the hosted site, said so, when the app is a local copy), making your own and finishing a creation, and still holds the verify box",
    async () => {
      const t = await open("/");
      await t.waitForSelector(section("landing"), 60_000);
      const tagline = (await t.text(section("tagline"))).trim();
      const what = (await t.text(section("what-it-is"))).trim();
      if (tagline !== "Approve what you can read.") throw new Error(`the tagline is "${tagline}"`);
      if (
        what !==
        "A shared treasury for Stellar teams, on OpenZeppelin smart accounts with passkeys and spending limits. Each signer's own device checks a payout before they approve it."
      )
        throw new Error(`the sentence is "${what}"`);
      const reference = await t.evaluate<{ href: string; text: string }>(
        `(() => { const a = document.querySelector('${section("open-reference")}'); return { href: a?.getAttribute('href') ?? '', text: a?.textContent ?? '' }; })()`,
      );
      if (!/^https:\/\/motion-carried\.vercel\.app\/treasury\/C[A-Z2-7]{55}$/.test(reference.href))
        throw new Error(`the reference action goes to "${reference.href}"`);
      if (!/hosted site/.test(reference.text))
        throw new Error(
          `the local copy does not say the page is on the hosted site: "${reference.text}"`,
        );
      const makeOwn = await t.evaluate<string>(
        `document.querySelector('${section("make-your-own")}')?.getAttribute('href') ?? ''`,
      );
      // "Continue your creation" is offered on the first page only when this browser holds an unfinished creation; a new visitor has none, and the short list at the foot of every page still leads to finishing one.
      const continuing = await t.evaluate<boolean>(
        `!!document.querySelector('${section("finish-creation")}')`,
      );
      const finishing = await t.evaluate<string>(
        `[...document.querySelectorAll('${section("more-pages")} a')].find((a) => a.textContent === 'Finish a treasury you started')?.getAttribute('href') ?? ''`,
      );
      // The header at the top of the page is the full bar: the name, three plain links and the one main button (the address box's own button is "Open"). The harness window is narrow, so this is read at a wide one.
      await t.send("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await t.waitFor<boolean>(
        `(document.querySelector('${section("header-address")}')?.getClientRects().length ?? 0) > 0`,
        "the full header bar at a wide window",
        10_000,
      );
      const navItems = await t.evaluate<string[]>(
        `[...document.querySelectorAll('${section("header-full")} a, ${section("header-full")} button')].filter((a) => a.getClientRects().length > 0).map((a) => (a.textContent ?? '').trim()).filter((x) => x !== '' && x !== 'Open')`,
      );
      await t.send("Emulation.clearDeviceMetricsOverride");
      // In a narrow window the links and the address box are in a menu: a button that opens a panel with the three links, and a Close button that shuts it.
      await t.waitFor<boolean>(
        `!!document.querySelector('${section("header-menu")}')`,
        "the menu button in a narrow window",
        10_000,
      );
      await t.click(section("header-menu"));
      const panelItems = await t.evaluate<string[]>(
        `[...document.querySelectorAll('${section("header-panel")} nav a')].map((a) => (a.textContent ?? '').trim())`,
      );
      if (panelItems.join(",") !== "How it works,Verify,Questions,Docs")
        throw new Error(`the menu offers ${panelItems.join(", ")}`);
      await t.click(`${section("header-panel")} .hd-close`);
      const panelShut = await t.evaluate<boolean>(
        `document.querySelector('${section("header-panel")}')?.hidden === true && document.querySelector('${section("header-menu")}')?.getAttribute('aria-expanded') === 'false'`,
      );
      if (!panelShut) throw new Error("the menu did not close on its Close button");
      const headerState = await t.evaluate<string>(
        `document.querySelector('header')?.getAttribute('data-state') ?? ''`,
      );
      const headerMake = await t.evaluate<string>(
        `(document.querySelector('${section("header-make")}')?.getAttribute('href') ?? '') + '|' + (document.querySelector('${section("header-compact-make")}')?.getAttribute('href') ?? '')`,
      );
      if (continuing)
        throw new Error("a new visitor is offered to continue a creation they never began");
      if (navItems.join(",") !== "Motion Carried,How it works,Verify,Questions,Docs,Make your own")
        throw new Error(`the header offers ${navItems.join(", ")}`);
      if (headerState !== "full") throw new Error(`the header at the top is "${headerState}"`);
      if (headerMake !== "/create|/create")
        throw new Error(`the header's main buttons go to "${headerMake}"`);
      if (makeOwn !== "/create" || finishing !== "/create/resume")
        throw new Error(`the actions go to "${makeOwn}" and "${finishing}"`);
      // This copy of the app has its own pool, which does not hold the reference payout: the card says so in one sentence and never shows the success line.
      await t.waitFor<boolean>(
        `document.querySelector('${section("landing-card")}')?.getAttribute('data-state') === 'lacks'`,
        "the card to say this pool lacks the reference payout",
        30_000,
      );
      const cardText = (await t.text(section("landing-card-text"))).replace(/\s+/g, " ");
      if (/Recomputed on this device just now/.test(cardText))
        throw new Error(`the card claims a recompute with no pool answer: "${cardText}"`);
      const primary = await t.evaluate<string>(
        `(document.querySelector('${section("watch-refusal")}')?.textContent ?? '').trim()`,
      );
      if (!/^Now let the pool lie/.test(primary))
        throw new Error(`the primary action says "${primary}"`);
      // The first page shows the four sample packs and one way to the Verify page; the form itself is on that page.
      if (
        !(await t.waitForSelector(section("sample-packs"), 30_000)) ||
        !(await t.waitForSelector(section("check-your-own"), 1000))
      )
        throw new Error("the first page lost its way to Verify");
      const toVerify = await t.evaluate<string>(
        `document.querySelector('${section("check-your-own")}')?.getAttribute('href') ?? ''`,
      );
      if (toVerify !== "/verify")
        throw new Error(`"Check your own file" goes to "${toVerify}", not to /verify`);
      if (await t.evaluate<boolean>(`!!document.querySelector('${section("verify-input")}')`))
        throw new Error("the first page still holds the verify form");
      await t.click(section("check-your-own"));
      await t.waitFor<boolean>(
        "location.pathname === '/verify'",
        "the Verify page to open",
        10_000,
      );
      if (
        !(await t.waitForSelector(section("verify-input"), 10_000)) ||
        !(await t.waitForSelector('input[type="file"]', 1000))
      )
        throw new Error("the Verify page has no verify box");
      await open("/");
      await t.waitForSelector(section("make-your-own"), 30_000);
      await t.click(section("make-your-own"));
      await t.waitFor<boolean>(
        "location.pathname === '/create'",
        "the create page to open",
        10_000,
      );
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return `tagline and sentence as given; the reference action goes to ${reference.href.slice(0, 60)}... ("${reference.text}"); making your own opens /create; finishing a creation is /create/resume; the verify box is on the page`;
    },
  );

  await step(
    "the address box in the header opens the treasury page of a valid smart or classic address, and refuses anything else in one sentence without leaving the page",
    async () => {
      const t = await open("/");
      await t.waitForSelector(section("landing"), 60_000);
      const reference = (
        await t.evaluate<string>(
          `document.querySelector('${section("open-reference")}')?.getAttribute('href') ?? ''`,
        )
      )
        .split("/")
        .pop() as string;
      const type = async (value: string): Promise<void> => {
        await t.fill(section("header-address"), value);
        await t.click(section("header-address-open"));
      };
      const said: string[] = [];
      for (const bad of [
        "hello",
        `${reference.slice(0, 55)}${reference.endsWith("A") ? "B" : "A"}`,
        "",
        "ab".repeat(32),
      ]) {
        await type(bad);
        await t.waitForSelector(section("header-address-problem"), 5000);
        const problem = (await t.text(section("header-address-problem"))).trim();
        const path = await t.evaluate<string>("location.pathname");
        if (path !== "/") throw new Error(`"${bad.slice(0, 12)}" left the page for ${path}`);
        if (problem.split(/(?<=[.!?])\s/).length !== 1 || problem.length > 200)
          throw new Error(`the refusal is not one sentence: "${problem}"`);
        said.push(problem);
      }
      await type(reference);
      await t.waitFor<boolean>(
        `location.pathname === '/treasury/${reference}'`,
        "the smart treasury page",
        15_000,
      );
      await t.waitReady("main[data-state]", 120_000);
      if (
        await t.evaluate<boolean>(
          `!!document.querySelector('${section("header-address-problem")}')`,
        )
      )
        throw new Error("the refusal stayed on screen after a valid address");
      await type(payees[0].publicKey());
      await t.waitFor<boolean>(
        `location.pathname === '/treasury/${payees[0].publicKey()}'`,
        "the classic account page",
        15_000,
      );
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return `a smart address and a classic address open their treasury pages; refused: "${said[0]}"`;
    },
  );

  await step(
    "the reference treasury's two audit packs are linked from the first page: the honest one is checked there and Verify says it holds, the same pack with one payee changed fails and Verify says where",
    async () => {
      // The first page shows the four packs as cards with "Check it here" opening the Verify page on that pack; the files to download are on /verify only.
      const t = await open("/");
      await t.waitForSelector(section("landing"), 60_000);
      await t.waitForSelector(section("sample-packs"), 30_000);
      const landingDownloads = await t.evaluate<number>(
        `document.querySelectorAll('.lp a[download], ${section("sample-packs")} a[download]').length`,
      );
      if (landingDownloads !== 0)
        throw new Error(`the first page offers ${landingDownloads} downloads`);
      // The books section ends on a link that opens the check of those books on Verify.
      const booksCheck = await t.evaluate<string>(
        `document.querySelector('${section("books-check")}')?.getAttribute('href') ?? ''`,
      );
      if (booksCheck !== "/verify?pack=smart-honest")
        throw new Error(`the books link opens ${booksCheck}`);
      const opens = await t.evaluate<string[]>(
        `['honest', 'changed', 'smart-honest', 'smart-changed'].map((w) => document.querySelector('[data-testid="sample-check-' + w + '"]')?.getAttribute('href') ?? '')`,
      );
      if (
        opens.join(",") !==
        "/verify?pack=honest,/verify?pack=changed,/verify?pack=smart-honest,/verify?pack=smart-changed"
      )
        throw new Error(`"Check it here" opens ${opens.join(", ")}`);
      const cardLines = await t.text(section("sample-packs"));
      if (
        !cardLines.includes("an honest pack: Verify says it holds") ||
        !cardLines.includes("the same pack with one payee changed: Verify says where")
      )
        throw new Error(`the first page's cards say "${cardLines.slice(0, 300)}"`);
      // The packs are checked on the Verify page, where the form and the pack buttons now are.
      await open("/verify");
      await t.waitForSelector(section("verify-input"), 60_000);
      const hrefs = await t.evaluate<string[]>(
        `[...document.querySelectorAll('${section("reference-packs")} a[download]')].map((a) => a.getAttribute('href'))`,
      );
      if (
        hrefs.join(",") !==
        "/reference/audit-pack-classic.json,/reference/audit-pack-classic-one-payee-changed.json"
      )
        throw new Error(`the pack links are ${hrefs.join(", ")}`);
      const smartHrefs = await t.evaluate<string[]>(
        `[...document.querySelectorAll('${section("reference-packs-smart")} a[download]')].map((a) => a.getAttribute('href'))`,
      );
      if (
        smartHrefs.join(",") !==
        "/reference/audit-pack.json,/reference/audit-pack-one-payee-changed.json"
      )
        throw new Error(`the smart pack links are ${smartHrefs.join(", ")}`);
      // All four files, in the order the cards had on the first page, are on this page.
      const allHrefs = await t.evaluate<string[]>(
        `[...document.querySelectorAll('${section("reference-packs")} a[download], ${section("reference-packs-smart")} a[download]')].map((a) => a.getAttribute('href'))`,
      );
      if (
        allHrefs.join(",") !==
        "/reference/audit-pack-classic.json,/reference/audit-pack-classic-one-payee-changed.json,/reference/audit-pack.json,/reference/audit-pack-one-payee-changed.json"
      )
        throw new Error(`the four pack links are ${allHrefs.join(", ")}`);
      // The smart pair is shown as a pair to try only while the RPC still holds its creation ledger; otherwise it sits closed under "Kept as a record" with one sentence that says why. Either is true of the page; which one depends on the network's retention at the time of the run.
      const health = (await (
        await fetch("https://soroban-testnet.stellar.org", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
        })
      ).json()) as { result?: { oldestLedger?: number } };
      const oldest = health.result?.oldestLedger;
      // The page asks the RPC after its first paint and keeps the pair closed until it has heard.
      if (typeof oldest === "number") {
        await t
          .waitFor<boolean>(
            `!!document.querySelector('${section("reference-packs-record")}') === ${oldest > 6_459_626}`,
            "the smart pair to be shown the way the RPC's retention says",
            30_000,
          )
          .catch(() => undefined);
      }
      const asRecord = await t.evaluate<boolean>(
        `!!document.querySelector('${section("reference-packs-record")}')`,
      );
      if (typeof oldest === "number" && asRecord !== oldest > 6_459_626)
        throw new Error(
          `the smart pair is ${asRecord ? "kept as a record" : "offered"} but the RPC's oldest ledger is ${oldest}`,
        );
      if (asRecord) {
        const shelf = (await t.text(section("reference-packs-smart-lead"))).replace(/\s+/g, " ");
        if (
          !/^Kept as a record/.test(shelf) ||
          !/Soroban RPC/.test(shelf) ||
          !/cannot check/.test(shelf)
        )
          throw new Error(`the sentence under the smart packs does not say why: "${shelf}"`);
      }
      const lines = await t.text(section("reference-packs"));
      if (
        !lines.includes("an honest pack: Verify says it holds") ||
        !lines.includes("the same pack with one payee changed: Verify says where")
      )
        throw new Error(`the lines are "${lines}"`);
      const answer = async (which: string, done: RegExp): Promise<string> => {
        await t.click(section(`check-pack-${which}`));
        // The status beside this pack says when its own check has ended, so the answer read below is
        // this pack's and not the one of the pack checked before it, which is still on screen until then.
        await t.waitFor<boolean>(
          `document.querySelector('${section(`pack-status-${which}`)}')?.getAttribute('data-checking') === 'false'`,
          `the end of the check of the ${which} pack`,
          240_000,
        );
        await t.waitFor<boolean>(
          `/${done.source}/.test(document.querySelector('${section("result")}')?.textContent ?? '')`,
          `the verify answer for the ${which} pack`,
          240_000,
        );
        return (await t.text(section("result"))).replace(/\s+/g, " ");
      };
      // The press is answered at once, beside the pack that was pressed: a status that says it is
      // being checked, the buttons off, and a second press starts nothing.
      const pressedAt = Date.now();
      await t.click(section("check-pack-honest"));
      await t.waitFor<boolean>(
        `document.querySelector('${section("pack-status-honest")}')?.getAttribute('data-checking') === 'true'`,
        "the checking status beside the pressed pack",
        2_000,
      );
      const shown = Date.now() - pressedAt;
      const checkingText = (await t.text(section("pack-status-honest"))).replace(/\s+/g, " ");
      if (!/Checking/.test(checkingText)) throw new Error(`the status says "${checkingText}"`);
      const off = await t.evaluate<boolean>(
        `[...document.querySelectorAll('${section("reference-packs")} button, ${section("reference-packs-smart")} button')].every((b) => b.disabled)`,
      );
      if (!off) throw new Error("the pack buttons stayed pressable while a check was running");
      await t.evaluate<boolean>(
        `(document.querySelector('${section("check-pack-honest")}').click(), true)`,
      );
      await t.waitFor<boolean>(
        `/(HOLDS|FAILED|cannot be checked|could not)/.test(document.querySelector('${section("result")}')?.textContent ?? '')`,
        "the verify answer for the honest pack",
        240_000,
      );
      await t.waitFor<boolean>(
        `document.querySelector('${section("pack-status-honest")}')?.getAttribute('data-checking') === 'false'`,
        "the result beside the pressed pack",
        10_000,
      );
      const beside = (await t.text(section("pack-status-honest"))).replace(/\s+/g, " ");
      if (!/Nothing failed/.test(beside) || /Something failed/.test(beside))
        throw new Error(`the result beside the pack is "${beside}"`);
      const fetched = t.requests.filter((r) =>
        r.url.endsWith("/reference/audit-pack-classic.json"),
      ).length;
      if (fetched !== 1)
        throw new Error(`the pack file was fetched ${fetched} times for one check`);
      const honest = (await t.text(section("result"))).replace(/\s+/g, " ");
      if (/FAILED/.test(honest) || !/HOLDS/.test(honest))
        throw new Error(`the honest pack: ${honest.slice(0, 600)}`);
      const first = await t.text(section("result"));
      void first;
      // The answer on screen is replaced by the next one: wait for the failed word to appear.
      const changed = await answer("changed", /FAILED/);
      if (!/GCHZPIHWOIM22PIP7YTMRMHKCZYDA3LKSCVNBU5WOSFCW4GQRLGA7HMU/.test(changed))
        throw new Error(
          `the changed pack's answer does not name the payee: ${changed.slice(0, 700)}`,
        );
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      // The smart pair reads the public RPC: while its ledgers are in the window the honest pack holds
      // and the changed one fails; after that both say they cannot be checked. Never the other way round.
      const smartHonest = await answer(
        "smart-honest",
        /(HOLDS|FAILED|cannot be checked|could not)/,
      );
      if (/FAILED/.test(smartHonest))
        throw new Error(`the smart honest pack failed: ${smartHonest.slice(0, 600)}`);
      // The same four packs opened by their address, as "Check it here" on the first page opens them: each is
      // checked at once, its verdict stands beside it, and the answer is the one the pressed button gave.
      const byAddress = async (which: string, done: RegExp): Promise<string> => {
        await open(`/verify?pack=${which}`);
        await t.waitFor<boolean>(
          `document.querySelector('${section(`pack-status-${which}`)}')?.getAttribute('data-checking') === 'false'`,
          `the end of the check of the ${which} pack opened by its address`,
          240_000,
        );
        await t.waitFor<boolean>(
          `/${done.source}/.test(document.querySelector('${section("result")}')?.textContent ?? '')`,
          `the verify answer for the ${which} pack opened by its address`,
          240_000,
        );
        return (await t.text(section("result"))).replace(/\s+/g, " ");
      };
      const addressHonest = await byAddress("honest", /(HOLDS|FAILED|cannot be checked|could not)/);
      if (/FAILED/.test(addressHonest) || !/HOLDS/.test(addressHonest))
        throw new Error(`the honest pack opened by its address: ${addressHonest.slice(0, 600)}`);
      const addressChanged = await byAddress("changed", /FAILED/);
      if (!/GCHZPIHWOIM22PIP7YTMRMHKCZYDA3LKSCVNBU5WOSFCW4GQRLGA7HMU/.test(addressChanged))
        throw new Error(
          `the changed pack opened by its address does not name the payee: ${addressChanged.slice(0, 700)}`,
        );
      const addressSmartHonest = await byAddress(
        "smart-honest",
        /(HOLDS|FAILED|cannot be checked|could not)/,
      );
      if (/FAILED/.test(addressSmartHonest))
        throw new Error(
          `the smart honest pack opened by its address failed: ${addressSmartHonest.slice(0, 600)}`,
        );
      const addressSmartChanged = await byAddress(
        "smart-changed",
        /(HOLDS|FAILED|cannot be checked|could not)/,
      );
      if (!asRecord && !/FAILED/.test(addressSmartChanged))
        throw new Error(
          `the smart changed pack opened by its address does not fail while its chain can be read: ${addressSmartChanged.slice(0, 600)}`,
        );
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return `status beside the pressed pack after ${shown} ms ("${checkingText}"), then "${beside.slice(0, 80)}"; classic honest: "${honest.slice(0, 160)}"; classic changed: "${changed.slice(0, 260)}"; smart honest: "${smartHonest.slice(0, 120)}"; opened by address: honest "${addressHonest.slice(0, 100)}", changed "${addressChanged.slice(0, 160)}", smart honest "${addressSmartHonest.slice(0, 100)}", smart changed "${addressSmartChanged.slice(0, 160)}"`;
    },
  );

  await step(
    "`npm run app` starts a pool and the web app on this machine, prints the address to open, serves the first page and the pool's health, and stops both on the interrupt that Ctrl+C sends",
    async () => {
      const child = spawn("npm", ["run", "app"], {
        cwd: repoPath(),
        env: process.env,
        // Its own process group, so the interrupt reaches every process of the command the way Ctrl+C does in a terminal.
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      const exited = new Promise<number | null>((r) => child.once("exit", (c) => r(c)));
      try {
        let open: string | undefined;
        let health: string | undefined;
        for (let i = 0; i < 300 && !open; i++) {
          await sleep(1000);
          open = /Open\s+(http:\/\/localhost:\d+)/.exec(out)?.[1];
          health = /Pool\s+(http:\/\/127\.0\.0\.1:\d+\/v1\/health)/.exec(out)?.[1];
          if (child.exitCode !== null) throw new Error(`it exited early: ${out.slice(-400)}`);
        }
        if (!open || !health) throw new Error(`it printed no address: ${out.slice(-400)}`);
        const page = await fetch(open, { signal: AbortSignal.timeout(10_000) });
        const html = await page.text();
        if (!page.ok || !/<title>Motion Carried<\/title>/.test(html))
          throw new Error(`the first page: ${page.status} ${html.slice(0, 120)}`);
        const answer = (await (
          await fetch(health, { signal: AbortSignal.timeout(10_000) })
        ).json()) as {
          ok?: boolean;
          network?: string;
          store?: string;
        };
        if (answer.ok !== true || answer.network !== "testnet" || answer.store !== "sqlite")
          throw new Error(`the pool's health: ${JSON.stringify(answer)}`);
        process.kill(-(child.pid as number), "SIGINT");
        const code = await Promise.race([exited, sleep(15_000).then(() => "timeout" as const)]);
        if (code === "timeout")
          throw new Error("it did not stop within 15 seconds of the interrupt");
        const stillUp = await fetch(health, { signal: AbortSignal.timeout(3000) }).then(
          () => true,
          () => false,
        );
        const pageUp = await fetch(open, { signal: AbortSignal.timeout(3000) }).then(
          () => true,
          () => false,
        );
        if (stillUp || pageUp) throw new Error("something still answers after the interrupt");
        return `printed ${open} and ${health}; the page and the health answer (${JSON.stringify(answer).slice(0, 80)}); after the interrupt it exited (${code}) and nothing answers`;
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            process.kill(-(child.pid as number), "SIGINT");
          } catch {
            // The group is already gone.
          }
        }
      }
    },
  );

  await step(
    "a person can watch this device refuse a lying pool: the landing link opens the reference payout with the section open, and on a local proposal and on the reference payout each of the three altered copies is refused by the real check naming the changed field, the independent checker says what it found, and no request that writes left the page",
    async () => {
      const WATCH = '[data-testid="lying-pool"]';
      const heading = "Watch this device refuse a lying pool";
      const REFERENCE_PAYOUT = "00188b1a0f6afad7783ba359d4b457d2dcfcab47526c68be3527e2a5ff5c0cd2";
      const must = (ok: boolean, what: string): void => {
        if (!ok) throw new Error(what);
      };
      // The claim before this one left the treasury private: the signers turn that off, so the page reads the proposal as a first visitor would.
      const turnOff = as("t1");
      await carriedOk(
        ["treasury", "private", "off", treasury, ...where, ...turnOff.args, "--yes"],
        {
          stdin: turnOff.stdin,
        },
      );

      // The link on the first page, from a copy of the app that is not the hosted site.
      const first = await open("/");
      await first.waitForSelector(section("watch-refusal"));
      const href = await first.evaluate<string>(
        `document.querySelector('${section("watch-refusal")}').href`,
      );
      const label = (await first.text(section("watch-refusal"))).trim();
      must(
        href === `https://motion-carried.vercel.app/proposal/${REFERENCE_PAYOUT}?watch=lying-pool`,
        `the landing link goes to ${href}`,
      );
      must(/^Now let the pool lie/.test(label), `the landing link says "${label}"`);

      // What the section holds, said once for the local classic proposal and the reference smart one.
      const run = async (
        t: Tab,
        expected: Record<
          "payee" | "amount" | "digest",
          { changed: RegExp; refused: RegExp; checker: RegExp }
        >,
      ): Promise<string> => {
        const heard: string[] = [];
        for (const lie of ["payee", "amount", "digest"] as const) {
          const from = t.requests.length;
          await t.waitEnabled(section(`lie-${lie}`), 30_000);
          must(await t.click(section(`lie-${lie}`)), `no button for ${lie}`);
          await t.waitFor(
            `document.querySelector('${section("lie-result")}')?.dataset.lie === '${lie}'`,
            `the ${lie} copy's result`,
            120_000,
          );
          const read = async (name: string): Promise<string> =>
            (await t.text(section(name))).replace(/\s+/g, " ").trim();
          const [changed, found, control, approve, independent, after, before] = (await Promise.all(
            [
              "lie-changed",
              "lie-found",
              "lie-control",
              "lie-approve",
              "lie-independent",
              "lie-after",
              "lie-before",
            ].map(read),
          )) as [string, string, string, string, string, string, string];
          const e = expected[lie];
          must(e.changed.test(changed), `${lie}: the changed line is "${changed.slice(0, 260)}"`);
          must(/altered copy/.test(changed + after), `${lie}: nothing says it is an altered copy`);
          must(
            /does not match, so it refused the copy/.test(found) && e.refused.test(found),
            `${lie}: the refusal is "${found.slice(0, 300)}"`,
          );
          // The verdict is the first line of the result, and the three buttons are still on screen beside it.
          const verdict = await read("lie-verdict");
          const first = await t.evaluate<string>(
            `(document.querySelector('${section("lie-result")}')?.firstElementChild?.getAttribute('data-testid') ?? '')`,
          );
          must(first === "lie-verdict", `${lie}: the result opens with ${first}, not the verdict`);
          must(
            /^Refused: the (payee|amount|stated digest) differs/.test(verdict),
            `${lie}: the verdict says "${verdict}"`,
          );
          must(
            await t.evaluate<boolean>(
              `['payee','amount','digest'].every((x) => { const b = document.querySelector('[data-testid="lie-' + x + '"]'); return !!b && b.getBoundingClientRect().height > 0; })`,
            ),
            `${lie}: the three buttons are not all on screen with the result`,
          );
          must(/unaltered answer passes/.test(control), `${lie}: the control says "${control}"`);
          must(/would be refused/.test(approve), `${lie}: approve says "${approve}"`);
          must(
            /DISAGREE/.test(independent) && e.checker.test(independent),
            `${lie}: the independent checker said "${independent.slice(0, 400)}"`,
          );
          must(
            /altered copy made in this browser/.test(before) &&
              /pool and the chain were not changed, nothing was sent/.test(after),
            `${lie}: the before or after sentence is missing`,
          );
          const sent = writes(t, from);
          must(sent.length === 0, `${lie}: the page sent ${sent.join(", ")}`);
          heard.push(lie);
        }
        return heard.join(", ");
      };

      // A local proposal (classic): closed without the link's query, open with it.
      const mine = `/proposal/${need(proposalId, "the proposal")}`;
      const plain = await open(mine);
      await plain.waitReady();
      if (!(await plain.evaluate<boolean>(`!!document.querySelector('${WATCH}')`)))
        await plain.waitForSelector(WATCH, 10_000).catch(async (e) => {
          throw new Error(
            `${e instanceof Error ? e.message.slice(0, 80) : e}; the page says: ${(await plain.text("main")).replace(/\s+/g, " ").slice(0, 500)}; problems: ${plain.problems.slice(0, 3).join(" | ")}`,
          );
        });
      must(
        (await plain.text(`${WATCH} summary`)).trim() === heading,
        "the section is not headed plainly",
      );
      must(
        !(await plain.evaluate<boolean>(`document.querySelector('${WATCH}').open`)),
        "the section is open without being asked",
      );
      const local = await open(`${mine}?watch=lying-pool`);
      await local.waitReady();
      await local.waitForSelector(WATCH);
      must(
        await local.evaluate<boolean>(`document.querySelector('${WATCH}').open`),
        "the link's query did not open the section",
      );
      const localExpected = {
        changed: /transaction/,
        refused: /transaction hash does not match the stored transaction/,
        checker: /transaction hash/,
      };
      const localHeard = await run(local, {
        payee: { ...localExpected, changed: /the payee in the signed transaction, in chunk 1/ },
        amount: { ...localExpected, changed: /an amount in the signed transaction, in chunk 1/ },
        digest: {
          ...localExpected,
          changed: /the transaction hash every signer signs, as the pool states it, in chunk 1/,
        },
      });

      // The reference payout (smart), from a build that reads the hosted pool: reads only.
      const env = {
        ...process.env,
        VITE_POOL_URL: DEFAULT_TESTNET_POOL,
        VITE_NETWORK: "testnet",
        VITE_LAB: "off",
      };
      const dist = scratch.path("app-hosted-pool");
      await buildWebApp(dist, env);
      const reader = await serveApp(dist, contentSecurityPolicy(webOrigins(env)));
      try {
        const rt = await need(browser, "the browser").newIsolatedTab();
        await rt.goto(`${reader.url}/proposal/${REFERENCE_PAYOUT}?watch=lying-pool`);
        await rt.waitReady("main[data-state]", 180_000);
        must(
          (await rt.state("main")) !== "error",
          `the reference payout did not load: ${(await rt.text("main")).slice(0, 200)}`,
        );
        await rt.waitForSelector(WATCH);
        must(
          await rt.evaluate<boolean>(`document.querySelector('${WATCH}').open`),
          "the reference payout's section is not open",
        );
        const callDiffers = /The stated call differs from what the entry authorizes/;
        const smartHeard = await run(rt, {
          payee: {
            changed: /the payee in the signed authorization, in chunk 1/,
            refused: callDiffers,
            checker: /signature payload|digest every signer approves/,
          },
          amount: {
            changed: /an amount in the signed authorization \(transfer\), in chunk 1/,
            refused: callDiffers,
            checker: /signature payload|digest every signer approves/,
          },
          digest: {
            changed: /the digest every signer approves, as the pool states it, in chunk 1/,
            refused: /The digest does not match the entry/,
            checker: /digest every signer approves/,
          },
        });
        const everything = writes(rt, 0);
        must(everything.length === 0, `the reference payout page sent ${everything.join(", ")}`);
        const toPool = rt.requests.filter(
          (r) => r.url.startsWith(DEFAULT_TESTNET_POOL) && r.method !== "GET",
        );
        must(
          toPool.length === 0,
          `the reference payout page sent ${toPool.length} non-read requests to the hosted pool`,
        );
        must(rt.problems.length === 0, rt.problems.slice(0, 3).join(" | "));
        must(local.problems.length === 0, local.problems.slice(0, 3).join(" | "));
        return `landing link ${href}; section closed by default, open with the link's query; local classic proposal: ${localHeard} refused naming the field, checker disagrees, no write sent (${local.requests.length} requests, all reads); reference payout through the hosted pool (reads only): ${smartHeard} refused naming the field, checker disagrees, ${rt.requests.length} requests, none writing`;
      } finally {
        await reader.close();
      }
    },
  );

  await step(
    "the first page, built to read the hosted pool, recomputes the reference payout on its own after the first paint and ends with the done line only when the pool's bytes were recomputed on the device, the second check agreed on every comparison and the chain was compared, sending nothing but reads",
    async () => {
      const must = (ok: boolean, what: string): void => {
        if (!ok) throw new Error(what);
      };
      const env = {
        ...process.env,
        VITE_POOL_URL: DEFAULT_TESTNET_POOL,
        VITE_NETWORK: "testnet",
        VITE_LAB: "off",
      };
      const dist = scratch.path("app-hosted-pool-landing");
      await buildWebApp(dist, env);
      const reader = await serveApp(dist, contentSecurityPolicy(webOrigins(env)));
      try {
        const home = await need(browser, "the browser").newIsolatedTab();
        await home.goto(`${reader.url}/`);
        // The page is on screen before the card has an answer: its first words are the waiting line or an already finished card, never blank.
        await home.waitForSelector(section("landing-card"), 60_000);
        const first = (await home.text(section("landing-card-text"))).replace(/\s+/g, " ");
        must(first.length > 20, "the card had no words when it first appeared");
        await home.waitFor<boolean>(
          `['done','silent','lacks','chain','problem'].includes(document.querySelector('${section("landing-card")}')?.getAttribute('data-state') ?? '')`,
          "the landing card to settle",
          120_000,
        );
        const state = await home.evaluate<string>(
          `document.querySelector('${section("landing-card")}').getAttribute('data-state')`,
        );
        const words = (await home.text(section("landing-card-text"))).replace(/\s+/g, " ");
        must(state === "done", `the landing card ended as ${state}: "${words}"`);
        must(
          /Recomputed on this device just now, from the bytes the pool sent/.test(words) &&
            /agrees on (\d+) of \1 comparisons/.test(words) &&
            /compared with the chain: the payment is on the chain, in ledger \d+/.test(words),
          `the done card says "${words}"`,
        );
        const sent = home.requests.filter((r) => {
          if (["GET", "HEAD", "OPTIONS"].includes(r.method)) return false;
          if (r.method !== "POST" || !/\/\/soroban[^/]*\//.test(r.url)) return true;
          try {
            const call = JSON.parse(r.body) as { method?: unknown };
            return !(typeof call.method === "string" && /^(get|simulate)/.test(call.method));
          } catch {
            return true;
          }
        });
        must(
          sent.length === 0,
          `the first page sent ${sent.map((r) => `${r.method} ${r.url}`).join(", ")}`,
        );
        must(home.problems.length === 0, home.problems.slice(0, 3).join(" | "));
        return `card first said "${first.slice(0, 70)}...", then ended done: "${words.slice(0, 120)}..."; ${home.requests.length} requests, none writing`;
      } finally {
        await reader.close();
      }
    },
  );

  await step(
    "the reference treasury's page, built to read the hosted pool, lists its proposals one line each right after the balance and books line, names the reference payout with its plain sentence and status, and the line's link opens that payout",
    async () => {
      const REFERENCE_TREASURY = "CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H";
      const REFERENCE_PAYOUT = "00188b1a0f6afad7783ba359d4b457d2dcfcab47526c68be3527e2a5ff5c0cd2";
      const must = (ok: boolean, what: string): void => {
        if (!ok) throw new Error(what);
      };
      const env = {
        ...process.env,
        VITE_POOL_URL: DEFAULT_TESTNET_POOL,
        VITE_NETWORK: "testnet",
        VITE_LAB: "off",
      };
      const dist = scratch.path("app-hosted-pool-list");
      await buildWebApp(dist, env);
      const reader = await serveApp(dist, contentSecurityPolicy(webOrigins(env)));
      try {
        const page = await need(browser, "the browser").newIsolatedTab();
        await page.goto(`${reader.url}/treasury/${REFERENCE_TREASURY}`);
        await page.waitReady("main[data-state]", 180_000);
        await page.waitFor<boolean>(
          `document.querySelector('${section("proposals")}')?.getAttribute('data-state') === 'ready'`,
          "the proposals list to be read",
          180_000,
        );
        const rows = await page.evaluate<{ text: string; href: string }[]>(
          `[...document.querySelectorAll('${section("proposals")} ${section("proposal-row")}')].map((li) => ({ text: li.textContent.replace(/\\s+/g, ' ').trim(), href: li.querySelector('a')?.getAttribute('href') ?? '' }))`,
        );
        must(rows.length >= 1, "the reference treasury's list has no line");
        const mine = rows.find((r) => r.href === `/proposal/${REFERENCE_PAYOUT}`);
        must(
          mine !== undefined,
          `no line links to the reference payout; links: ${rows.map((r) => r.href).join(", ")}`,
        );
        must(
          /^#\d+ Send [\d.]+ XLM to G\S+.* [0-9a-f]{8} ?Proposed ?Approved ?Paid$/.test(
            mine?.text ?? "",
          ),
          `the payout's line reads "${mine?.text}"`,
        );
        // Right after the books line, before the actions and the other sections.
        const order = await page.evaluate<string>(
          `(() => { const at = (id) => document.querySelector('[data-testid="' + id + '"]'); const b = at('books'), p = at('proposals'), a = at('authority'); if (!b || !p || !a) return 'missing'; const follows = (x, y) => !!(x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING); return follows(b, p) && follows(p, a) ? 'ok' : 'wrong order'; })()`,
        );
        must(order === "ok", `the proposals list is out of place: ${order}`);
        await page.evaluate<boolean>(
          `(() => { document.querySelector('${section("proposals")} a[href="/proposal/${REFERENCE_PAYOUT}"]').click(); return true; })()`,
        );
        await page.waitFor<boolean>(
          `location.pathname === '/proposal/${REFERENCE_PAYOUT}'`,
          "the payout's own page",
          15_000,
        );
        await page.waitReady("main[data-state]", 180_000);
        must(
          (await page.state("main")) !== "error",
          `the payout page did not load: ${(await page.text("main")).slice(0, 200)}`,
        );
        must(page.problems.length === 0, page.problems.slice(0, 3).join(" | "));
        return `${rows.length} line${rows.length === 1 ? "" : "s"}; the payout's reads "${mine?.text.slice(0, 110)}"; the list follows the books line and precedes the rest; its link opens the payout`;
      } finally {
        await reader.close();
      }
    },
  );

  await step(TWIN_CLAIM, twinClaim);
  await step(TWIN_QUERY_CLAIM, twinQueryClaim);
} finally {
  await browser?.close();
  await app?.close();
}

stopPools();
scratch.remove();
finish(TITLE);
