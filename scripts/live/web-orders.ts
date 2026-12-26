import {
  DEFAULT_ALLOWED_ORIGINS,
  readAttention,
  readAuthorityInput,
  readOrderListing,
  readTreasuryHealth,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { Horizon, Keypair } from "@stellar/stellar-sdk";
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
import { carried, keystoreAs, text } from "./carried-driver.js";
import { assertPayingKeysNotStored } from "./key-scan.js";
import { startPool, stopPools } from "./localpool.js";
import {
  approveOnPage,
  asOne,
  type Ceremonies,
  ceremonyText,
  createPasskeyTreasury,
  executeOnPage,
  importExecutor,
  type PasskeyTreasury,
  pickSigner,
  postDrafted,
  rulesOnChain,
  watchCeremonies,
} from "./passkey-web.js";
import { scratchDir } from "./scratch.js";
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
  observed,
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
 * The treasury page's standing orders, in a real headless Chrome with a virtual passkey
 * authenticator, on the test network, against a local pool. The treasury is made on the creation
 * page with four passkeys, and its order is proposed on the treasury page, approved with passkeys on
 * the proposal page and executed. Then: the order is listed
 * with the right status and no button while it is waiting; once it is due the "Send this payment"
 * button pays it from a key the page made for that one payment and funded from the faucet, and the
 * payee gains exactly the amount; the page then reads the order again, with no button and the next
 * due time; a page opened while the order was due, whose payment was sent meanwhile through
 * `carried order trigger`, answers its button with the not-due sentence, sends nothing and asks the
 * faucet for nothing; and when the last payment has gone the order is finished and shows no button.
 *
 * A second order is then proposed on the page, and a proposal to cancel it is drafted from its
 * listing, approved with passkeys and executed; the order is gone from the chain and from the page,
 * and a page that still showed it answers its button with the sentence that the rule does not exist,
 * sending nothing and asking the faucet for nothing. The ceremonies the virtual authenticator
 * answers are counted for the order's creation and for its cancellation.
 *
 * Needs a Chrome or Chromium: CHROME_PATH, or the puppeteer cache (see browser.ts). Without one the
 * set is a single SKIP with the reason.
 */
const TITLE = "standing orders on the treasury page";

const chrome = findChrome();
if (!chrome) {
  skip(
    "the treasury page lists an order with its status, shows the button only when it is due, pays it exactly, answers a stale press with the not-due sentence, and shows a finished order with no button",
    "no Chrome or Chromium binary: set CHROME_PATH to one, or install Chrome for Testing into the puppeteer cache, and run it again",
  );
  finish(TITLE);
}

const scratch = scratchDir("web-orders");
const keys = scratch.path("keys");
const appPort = await freePort();
const origin = `http://localhost:${appPort}`;
const pool = await startPool(scratch.dir, {
  env: { POOL_ALLOWED_ORIGINS: [...DEFAULT_ALLOWED_ORIGINS, origin].join(",") },
});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const as = keystoreAs(keys);
const root = await funded("standard");
const payee = Keypair.random();
const payeeTwo = Keypair.random();
const executor = Keypair.random();
let app: AppServer | undefined;
let browser: Browser | undefined;
let tab: Tab | undefined;
let counter: ReturnType<typeof watchCeremonies> | undefined;
let world: (PasskeyTreasury & { plan: string }) | undefined;
let authenticator: string | undefined;
let treasury = "";
let rule = 0;
const counts: Record<string, Ceremonies> = {};
const json = JSON.stringify;

const tid = (name: string): string => `[data-testid="${name}"]`;
const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing: an earlier setup failed`);
  return value;
};

/** The treasury's page, with the orders section loaded. */
async function openTreasury(t: Tab): Promise<void> {
  await t.goto(`${origin}/treasury/${treasury}`);
  await t.waitReady("main[data-state]", 120_000);
  if (!(await t.waitForSelector(tid("orders"), 30_000)))
    throw new Error("the page has no orders section");
  await t.waitFor<boolean>(
    `document.querySelector(${JSON.stringify(tid("orders"))})?.getAttribute('data-state') === 'ready'`,
    "the orders section to load",
    60_000,
  );
}

/** How many requests this page has made to the faucet since it was loaded. */
const faucetRequests = (t: Tab): Promise<number> =>
  t.evaluate<number>(
    "performance.getEntriesByType('resource').filter((e) => e.name.includes('friendbot')).length",
  );

/** Reload the page until the order is due, so the page that is then on screen was read while it was due. */
async function openWhenDue(t: Tab): Promise<void> {
  const end = Date.now() + 600_000;
  while (Date.now() < end) {
    await openTreasury(t);
    const status = await statusOf(t);
    if (status === "due" || status === "overdue") return;
    await sleep(10_000);
  }
  throw new Error(`the order was not due after 10 minutes${await t.pageDump()}`);
}

/** Whether something matching the selector is on the page now (no waiting). */
const present = (t: Tab, selector: string): Promise<boolean> =>
  t.evaluate<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`);

/** The governance rule's threshold now: how many passkeys must approve a change. */
async function governanceNeeds(): Promise<number> {
  const found = (await rulesOnChain(treasury))
    .find((r) => /governance/i.test(r.name))
    ?.policies.find((p) => p.kind === "threshold");
  const n = found?.threshold ?? 0;
  if (n < 1) throw new Error("the governance threshold is unreadable");
  return n;
}

/** Approve a proposal with the first signers' own passkeys, one tab each, and execute it on its page (paste path, a local key standing in for the wallet). */
async function approveAndExecute(id: string): Promise<string[]> {
  const w = need(world, "the treasury");
  const b = need(browser, "the browser");
  const needed = await governanceNeeds();
  for (let n = 0; n < needed; n++) await approveOnPage(await asOne(b, w, n), origin, id);
  const hashes = await executeOnPage(need(tab, "the browser tab"), origin, id, executor);
  await allOnChain(hashes);
  return hashes;
}

/** The treasury page as the first signer sees it: signed in with that passkey only, orders loaded. */
async function signerPage(): Promise<Tab> {
  const x = await asOne(need(browser, "the browser"), need(world, "the treasury"), 0);
  await openTreasury(x);
  return x;
}

/** Propose a standing order on the treasury page, approve it with passkeys and execute it. */
async function orderOnPage(o: {
  name: string;
  to: string;
  payments: number;
  firstIn: string;
}): Promise<string[]> {
  const w = need(world, "the treasury");
  const x = await signerPage();
  await x.click(tid("order-new"));
  const form = tid("order-form");
  await x.waitForSelector(`${form} input[name="order-payee"]`, 30_000);
  await x.fill('input[name="order-payee"]', o.to);
  await x.fill('input[name="order-amount"]', "1");
  await x.fill('input[name="order-every"]', "60s");
  await x.fill('input[name="order-payments"]', String(o.payments));
  await x.evaluate(
    `(() => { const s = document.querySelector('select[name="order-first-kind"]'); s.value = 'in'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`,
  );
  await x.fill('input[name="order-first"]', o.firstIn);
  await x.fill('input[name="order-name"]', o.name);
  await x.waitForSelector(`${tid("new-order")} select[name="govern-signer"]`, 90_000);
  await pickSigner(x, "govern-signer", w, 0);
  const posted = await postDrafted(x, tid("new-order"));
  // The payee is paid later without a signature for each payment, so the page asks for its last characters, as for a payout.
  if (posted.tails !== 1 || !posted.draft.includes(o.to))
    throw new Error(
      `the draft does not ask for the end of the payee's address (${posted.tails} asked): ${posted.draft.slice(0, 300)}`,
    );
  const says = await x.text(tid("new-order"));
  if (!/pays nothing until the treasury's governance approves and executes/.test(says))
    throw new Error("the page does not say a new order pays nothing until governance acts");
  return approveAndExecute(posted.id);
}

const orderBox = (): string => tid(`order-${rule}`);
const statusOf = (t: Tab): Promise<string> =>
  t.evaluate<string>(
    `document.querySelector(${JSON.stringify(orderBox())})?.getAttribute('data-status') ?? ''`,
  );

try {
  await setup(
    "the web app is built for the local pool (lab off) and served on localhost with the hosted site's policy; Chrome starts with an empty profile",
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
      const version = await browser.cdp.send<{ product: string }>("Browser.getVersion");
      return `${version.product} at ${origin}`;
    },
  );

  await setup(
    "the payees' accounts, and a key that executes, kept in the command line's keystore",
    async () => {
      await importExecutor(keys, executor.secret());
      return `${explorer(await createAccounts(root, [payee, payeeTwo]))} ${explorer(await createAccounts(root, [executor], await creationXlm(root)))}`;
    },
  );

  await setup(
    "a treasury of four passkeys is made on the creation page and holds 5 XLM; an order of three payments of 1 XLM a minute apart is proposed on the treasury page, which asks for the last characters of the payee's address as for a payout, approved with passkeys on the proposal page and executed",
    async () => {
      const c = need(counter, "the ceremony counter");
      const made = await createPasskeyTreasury({
        origin,
        browser: need(browser, "the browser"),
        tab: need(tab, "the browser tab"),
        authenticator: need(authenticator, "the authenticator"),
      });
      world = made;
      treasury = made.treasury;
      const sent = await sendNative(root, treasury, 5n * XLM);
      const before = c.mark();
      const hashes = await orderOnPage({
        name: "pay-page",
        to: payee.publicKey(),
        payments: 3,
        firstIn: "5m",
      });
      counts.create = c.since(before);
      const found = (await rulesOnChain(treasury)).find((r) => r.name === "pay-page");
      rule = need(found, "the order's rule").id;
      return `${treasury}, rule ${rule}; ${explorer(sent)} ${hashes.map(explorer).join(" ")}`;
    },
  );

  await step(
    "the page lists the order with its status, the payee, the amount, the payments left, the next due time and the plain sentence, and, when it is read before the order is due, shows no button, then shows the button once it is due",
    async () => {
      const t = need(tab, "the browser tab");
      await openTreasury(t);
      const first = await statusOf(t);
      const box = await t.text(orderBox());
      if (!box.includes(payee.publicKey())) throw new Error(`the payee is not shown: ${box}`);
      if (!/Payments left: 3 of 3/.test(box) || !/1 XLM/.test(box) || !/Next due: \d{4}-/.test(box))
        throw new Error(`the order's facts are not as the chain has them: ${box}`);
      if (!/anyone may send exactly 1 XLM to/.test(box))
        throw new Error(`no plain sentence: ${box}`);
      if (first === "waiting" && (await present(t, `${orderBox()} ${tid("order-send")}`)))
        throw new Error("the button is shown for an order that is waiting");
      await openWhenDue(t);
      const shown = await t.text(`${orderBox()} ${tid("order-status")}`);
      if (!/DUE/.test(shown)) throw new Error(`the due order shows: ${shown}`);
      if (!(await present(t, `${orderBox()} ${tid("order-send")}`)))
        throw new Error("the button is not shown for an order that is due");
      return `before it was due the page said ${first || "waiting"}${first === "waiting" ? " with no button" : ""}; then "${shown}" with the button; payee, 1 XLM, payments left 3 of 3 and the sentence are shown`;
    },
  );

  let paid = "";
  await step(
    "the button pays the due order from a key the page made, the payee gains exactly the amount, the page shows the payee check, the sentence and the transaction with its explorer link, and then reads the order again: no button, the next due time",
    async () => {
      const t = need(tab, "the browser tab");
      const before = await nativeBalance(payee.publicKey());
      const dueBefore = /Next due: (\S+ \S+)/.exec(await t.text(orderBox()))?.[1];
      const asked = await faucetRequests(t);
      noteFaucetCall();
      await t.click(`${orderBox()} ${tid("order-send")}`);
      await t.waitFor<boolean>(
        `!!document.querySelector(${JSON.stringify(`${orderBox()} ${tid("order-sent")}`)}) || !!document.querySelector(${JSON.stringify(`${orderBox()} ${tid("order-refused")}`)})`,
        "the page to send the payment or refuse it",
        180_000,
      );
      if (await present(t, `${orderBox()} ${tid("order-refused")}`))
        throw new Error(`refused: ${await t.text(`${orderBox()} ${tid("order-refused")}`)}`);
      const sentText = await t.text(`${orderBox()} ${tid("order-sent")}`);
      const link = await t.evaluate<string>(
        `document.querySelector(${JSON.stringify(`${orderBox()} ${tid("order-sent")} a`)}).href`,
      );
      const hash = /\/tx\/([0-9a-f]{64})/.exec(link)?.[1];
      if (!hash || !link.startsWith("https://stellar.expert/explorer/testnet/tx/"))
        throw new Error(`no explorer link to a transaction: ${link}`);
      if (!/Sent 1 XLM|sent 1 XLM|1 XLM/.test(sentText))
        throw new Error(`the sentence: ${sentText}`);
      const checkShown = await present(t, `${orderBox()} ${tid("order-payee-check")}`);
      if (!checkShown) throw new Error("the payee check's text is not shown");
      const after = await nativeBalance(payee.publicKey());
      if (after - before !== 1n * XLM)
        throw new Error(`the payee gained ${after - before} stroops`);
      const requests = (await faucetRequests(t)) - asked;
      if (requests !== 1) throw new Error(`the page asked the faucet ${requests} times, not once`);
      await allOnChain([hash]);
      // The page reads the order again by itself: waiting, no button, the next due time moved on.
      await t.waitFor<boolean>(
        `document.querySelector(${JSON.stringify(orderBox())})?.getAttribute('data-status') === 'waiting' && !document.querySelector(${JSON.stringify(`${orderBox()} ${tid("order-send")}`)})`,
        "the page to read the order again and show it waiting with no button",
        60_000,
      );
      const box = await t.text(orderBox());
      const dueAfter = /Next due: (\S+ \S+)/.exec(box)?.[1];
      if (!/Payments left: 2 of 3/.test(box) || !dueAfter || dueAfter === dueBefore)
        throw new Error(`the order after the payment: ${box}`);
      paid = hash;
      const keyKept = await assertPayingKeysNotStored(t, 1);
      return `the payee gained exactly 10000000 stroops; the page asked the faucet once; ${keyKept}; the page said: ${sentText.split("\n")[0]?.slice(0, 160)}; ${explorer(hash)}; then waiting, no button, payments left 2 of 3, next due ${dueAfter} (was ${dueBefore})`;
    },
  );

  let meanwhile = "";
  await step(
    "a page opened while the order was due, whose payment was sent meanwhile through the command line, answers its button with the not-due sentence, sends nothing, asks the faucet for nothing, and then shows the order waiting with no button",
    async () => {
      const t = need(tab, "the browser tab");
      await openWhenDue(t);
      if (!(await present(t, `${orderBox()} ${tid("order-send")}`)))
        throw new Error("the page opened while due has no button");
      // Someone else sends the payment while this page is still showing the button.
      const sent = await carried(
        [
          "order",
          "trigger",
          treasury,
          "--rule",
          String(rule),
          ...as("executor").args,
          "--yes",
          "--json",
        ],
        { stdin: as("executor").stdin },
      );
      if (sent.code !== 0) throw new Error(`exit ${sent.code}: ${text(sent).slice(-400)}`);
      meanwhile = sent.json.hash as string;
      await allOnChain([meanwhile]);
      const before = await nativeBalance(payee.publicKey());
      const asked = await faucetRequests(t);
      if (!(await present(t, `${orderBox()} ${tid("order-send")}`)))
        throw new Error("the page changed before the press, so it was not stale");
      await t.click(`${orderBox()} ${tid("order-send")}`);
      await t.waitFor<boolean>(
        `!!document.querySelector(${JSON.stringify(`${orderBox()} ${tid("order-refused")}`)})`,
        "the not-due sentence",
        60_000,
      );
      const said = await t.text(`${orderBox()} ${tid("order-refused")}`);
      if (!/is not due until/.test(said) || /Error|Contract|#\d/.test(said))
        throw new Error(`not a plain not-due sentence: ${said}`);
      if ((await nativeBalance(payee.publicKey())) !== before)
        throw new Error("the payee's balance moved");
      if ((await faucetRequests(t)) !== asked) throw new Error("the page asked the faucet");
      if (await present(t, `${orderBox()} ${tid("order-sent")}`))
        throw new Error("the page says it sent a payment");
      await t.waitFor<boolean>(
        `document.querySelector(${JSON.stringify(orderBox())})?.getAttribute('data-status') === 'waiting' && !document.querySelector(${JSON.stringify(`${orderBox()} ${tid("order-send")}`)})`,
        "the page to read the order again and show it waiting with no button",
        60_000,
      );
      return `the command line paid ${explorer(meanwhile)}; the page's button then said: ${said.slice(0, 200)}; nothing was sent, the faucet was not asked, and the page now shows the order waiting with no button`;
    },
  );

  await step(
    "after the last payment, sent through the command line, the payee gained exactly 1 XLM and the page, opened again, reads the order as finished with no button",
    async () => {
      const t = need(tab, "the browser tab");
      await openWhenDue(t);
      const before = await nativeBalance(payee.publicKey());
      // The last payment is sent through the command line, so this set asks the faucet for one key fewer.
      const sent = await carried(
        [
          "order",
          "trigger",
          treasury,
          "--rule",
          String(rule),
          ...as("executor").args,
          "--yes",
          "--json",
        ],
        { stdin: as("executor").stdin },
      );
      if (sent.code !== 0) throw new Error(`exit ${sent.code}: ${text(sent).slice(-400)}`);
      const last = sent.json.hash as string;
      await allOnChain([last]);
      const after = await nativeBalance(payee.publicKey());
      if (after - before !== 1n * XLM)
        throw new Error(`the payee gained ${after - before} stroops`);
      // The page, opened again, reads the order as finished.
      await openTreasury(t);
      const status = await statusOf(t);
      const button = await present(t, `${orderBox()} ${tid("order-send")}`);
      const box = await t.text(orderBox());
      if (status !== "finished" || button || !/Payments left: 0 of 3/.test(box))
        throw new Error(`status ${status}, button shown ${button}: ${box}`);
      return `the last payment paid exactly 1 XLM, ${explorer(last)}; the page reads finished with no button (the first payment was ${explorer(paid)}, the second was sent by the command line ${explorer(meanwhile)})`;
    },
  );

  await step(
    "the order proposed on the page and executed on its proposal page after passkey approvals is on the chain with exactly the terms that were typed: a rule with no signers and one standing order policy",
    async () => {
      const found = (await rulesOnChain(treasury)).find((r) => r.name === "pay-page");
      const r = need(found, "the order's rule");
      const policy = r.policies[0];
      const o = policy?.order;
      if (
        r.signers.length !== 0 ||
        r.policies.length !== 1 ||
        policy?.kind !== "standing-order" ||
        !o
      )
        throw new Error(
          `the rule is not a standing order with no signers: ${json(r.policies.map((p) => p.kind))}`,
        );
      if (
        o.payee !== payee.publicKey() ||
        o.amount !== XLM ||
        o.periodSeconds !== 60n ||
        o.payments !== 3
      )
        throw new Error(
          `the terms on the chain are not the ones typed: ${o.payee} ${o.amount} ${o.periodSeconds} ${o.payments}`,
        );
      const c = counts.create ?? { registrations: 0, assertions: 0 };
      return `rule ${r.id} pays ${payee.publicKey().slice(0, 8)}... exactly 1 XLM every 60 seconds, 3 payments; the proposing, the approvals and the page's reads answered ${ceremonyText(c)}`;
    },
  );

  await step(
    "a second order is proposed on the page and its cancellation is drafted from its listing, approved with passkeys and executed on its proposal page: the rule is gone from the chain and the page, and a page that still showed it answers its button with the sentence that the rule does not exist, sending nothing and asking the faucet for nothing",
    async () => {
      const w = need(world, "the treasury");
      const b = need(browser, "the browser");
      const c = need(counter, "the ceremony counter");
      const createStart = c.mark();
      await orderOnPage({
        name: "cancel-me",
        to: payeeTwo.publicKey(),
        payments: 2,
        firstIn: "1m",
      });
      counts.createSecond = c.since(createStart);
      const ruleB = need(
        (await rulesOnChain(treasury)).find((r) => r.name === "cancel-me"),
        "the second order's rule",
      ).id;
      const boxB = tid(`order-${ruleB}`);
      // A page that shows the second order while it is due, with its button.
      const stale = await asOne(b, w, 1);
      const dueBy = Date.now() + 600_000;
      for (;;) {
        await openTreasury(stale);
        if (await present(stale, `${boxB} ${tid("order-send")}`)) break;
        if (Date.now() > dueBy)
          throw new Error(`the second order was not due after 10 minutes${await stale.pageDump()}`);
        await sleep(10_000);
      }
      const cancelStart = c.mark();
      const x = await signerPage();
      await x.click(`${boxB} ${tid("order-cancel")}`);
      const panel = tid(`order-cancel-${ruleB}`);
      await x.waitForSelector(`${panel} select[name="govern-signer"]`, 90_000);
      await pickSigner(x, "govern-signer", w, 0);
      const posted = await postDrafted(x, panel);
      if (!/remove/i.test(posted.draft) || !/cancel-me|rule/i.test(posted.draft))
        throw new Error(
          `the draft does not describe the removal of the rule: ${posted.draft.slice(0, 400)}`,
        );
      const hashes = await approveAndExecute(posted.id);
      counts.cancel = c.since(cancelStart);
      if ((await rulesOnChain(treasury)).some((r) => r.name === "cancel-me"))
        throw new Error("the order's rule is still on the chain");
      const fresh = await signerPage();
      if (await present(fresh, boxB)) throw new Error("the page still lists the cancelled order");
      // The stale page: its button is still shown; pressing it sends nothing.
      const before = await nativeBalance(payeeTwo.publicKey());
      const asked = await faucetRequests(stale);
      await stale.click(`${boxB} ${tid("order-send")}`);
      await stale.waitFor<boolean>(
        `!!document.querySelector(${json(`${boxB} ${tid("order-refused")}`)})`,
        "the sentence that the rule does not exist",
        60_000,
      );
      const said = await stale.text(`${boxB} ${tid("order-refused")}`);
      if (!/has no rule/.test(said) || /Error|Contract|#\d/.test(said))
        throw new Error(`not the plain sentence: ${said}`);
      if ((await nativeBalance(payeeTwo.publicKey())) !== before)
        throw new Error("the payee's balance moved");
      if ((await faucetRequests(stale)) !== asked) throw new Error("the page asked the faucet");
      const made = counts.createSecond;
      return `created and cancelled on the page (${explorer(hashes[0] ?? "")}); the stale page said: ${said.slice(0, 120)}; nothing was sent, the faucet was not asked; ceremonies: creating the order ${ceremonyText(made)}, cancelling it ${ceremonyText(counts.cancel)}`;
    },
  );
  /** From the address typed to the page saying it is ready (every section answered), in milliseconds. */
  const readyMs = async (t: Tab): Promise<number> => {
    const from = Date.now();
    await t.goto(`${origin}/treasury/${treasury}`);
    await t.waitReady("main[data-state]", 120_000);
    return Date.now() - from;
  };

  await observed(
    "the treasury page's ready time, with every section drawing on one read of the treasury: the page loaded three times in a fresh browser context (the first with a cold cache), against the same sections read the way the page read them before, each on its own and all at once",
    async () => {
      const w = need(world, "the treasury");
      const x = await asOne(need(browser, "the browser"), w, 0);
      const page: number[] = [];
      for (let i = 0; i < 3; i++) page.push(await readyMs(x));
      const readers = { rpc: server, horizon: new Horizon.Server(network.horizonUrl) };
      const independent: number[] = [];
      for (let i = 0; i < 3; i++) {
        const from = Date.now();
        await Promise.allSettled([
          readAttention(readers, network, undefined, treasury),
          readAuthorityInput(readers, network, treasury, false),
          readTreasuryHealth(readers, network, treasury),
          readOrderListing(server, network, treasury, TESTNET_READ_SOURCE),
        ]);
        independent.push(Date.now() - from);
      }
      const rpcCalls = await x.evaluate<number>(
        "performance.getEntriesByType('resource').filter((e) => e.name.includes('soroban')).length",
      );
      return `the page was ready in ${page.map((m) => `${(m / 1000).toFixed(1)} s`).join(", ")} (budget 3 s) with ${rpcCalls} requests to the Soroban RPC on the last load; the four reads the page used to make, each on its own and all at once, took ${independent.map((m) => `${(m / 1000).toFixed(1)} s`).join(", ")} in this process (the page's own figures before the change, measured in the audit, were 5.0 to 6.1 s)`;
    },
  );

  await step(
    "an order shown as waiting on an open treasury page becomes due on that page without a reload, at the time the chain's own clock gives, and the page then offers the button and the payment sent from that state reaches the payee",
    async () => {
      const w = need(world, "the treasury");
      const b = need(browser, "the browser");
      await orderOnPage({ name: "due-live", to: payeeTwo.publicKey(), payments: 1, firstIn: "4m" });
      const ruleC = need(
        (await rulesOnChain(treasury)).find((r) => r.name === "due-live"),
        "the third order's rule",
      ).id;
      const box = tid(`order-${ruleC}`);
      const x = await asOne(b, w, 1);
      await openTreasury(x);
      const first = await x.evaluate<string>(
        `document.querySelector(${json(box)})?.getAttribute('data-status') ?? ''`,
      );
      if (first !== "waiting")
        throw new Error(`the order was already ${first || "missing"} when the page opened`);
      if (await present(x, `${box} ${tid("order-send")}`))
        throw new Error("the button is shown for an order that is waiting");
      // No reload from here on: a marker on the window proves it is the same page at the end.
      await x.evaluate("window.__sameDocument = true");
      const waitedFrom = Date.now();
      await x.waitFor<boolean>(
        `['due','overdue'].includes(document.querySelector(${json(box)})?.getAttribute('data-status') ?? '')`,
        "the open page to show the order as due",
        900_000,
      );
      const waited = Date.now() - waitedFrom;
      if (!(await x.evaluate<boolean>("window.__sameDocument === true")))
        throw new Error("the page was reloaded");
      if (!(await present(x, `${box} ${tid("order-send")}`)))
        throw new Error("the page shows the order as due without the button");
      const before = await nativeBalance(payeeTwo.publicKey());
      noteFaucetCall();
      await x.click(`${box} ${tid("order-send")}`);
      await x.waitFor<boolean>(
        `!!document.querySelector(${json(`${box} ${tid("order-sent")}`)}) || !!document.querySelector(${json(`${box} ${tid("order-refused")}`)})`,
        "the page to send the payment or refuse it",
        180_000,
      );
      if (await present(x, `${box} ${tid("order-refused")}`))
        throw new Error(`refused: ${await x.text(`${box} ${tid("order-refused")}`)}`);
      const after = await nativeBalance(payeeTwo.publicKey());
      if (after - before !== 1n * XLM)
        throw new Error(`the payee gained ${after - before} stroops`);
      return `the page opened with the order waiting, became due ${(waited / 1000).toFixed(0)} s later in the same document (no reload), showed the button, and the payment sent from that state paid the payee exactly 1 XLM`;
    },
  );
} finally {
  await browser?.close();
  await app?.close();
}

stopPools();
scratch.remove();
finish(TITLE);
