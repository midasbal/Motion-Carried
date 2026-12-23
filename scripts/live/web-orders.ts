import { Keypair } from "@stellar/stellar-sdk";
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
import { carried, carriedOk, keystoreAs, text } from "./carried-driver.js";
import { startPool, stopPools } from "./localpool.js";
import { ordersKit } from "./orders-kit.js";
import { scratchDir } from "./scratch.js";
import {
  allOnChain,
  createAccounts,
  explorer,
  finish,
  funded,
  nativeBalance,
  noteFaucetCall,
  sendNative,
  setup,
  skip,
  step,
  XLM,
} from "./support.js";
import { buildWebApp } from "./web-app.js";

/**
 * The treasury page's standing orders, in a real headless Chrome, on the test network, against a
 * local pool: a treasury with an order (made through `carried`, as the orders set does) is listed
 * with the right status and no button while it is waiting; once it is due the "Send this payment"
 * button pays it from a key the page made for that one payment and funded from the faucet, and the
 * payee gains exactly the amount; the page then reads the order again, with no button and the next
 * due time; a page opened while the order was due, whose payment was sent meanwhile through
 * `carried order trigger`, answers its button with the not-due sentence, sends nothing and asks the
 * faucet for nothing; and when the last payment has gone the order is finished and shows no button.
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
const pool = await startPool(scratch.dir);
const where = ["--pool", pool.url];
const { govern, makeTreasury, orderArgs, rulesOf } = ordersKit(keys, where);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const as = keystoreAs(keys);
const root = await funded("small");
const payee = Keypair.random();
let app: AppServer | undefined;
let browser: Browser | undefined;
let tab: Tab | undefined;
let treasury = "";
let rule = 0;

const tid = (name: string): string => `[data-testid="${name}"]`;
const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing: an earlier setup failed`);
  return value;
};

/** The treasury's page, with the orders section loaded. */
async function openTreasury(t: Tab): Promise<void> {
  await t.goto(`${origin}/treasury/${treasury}`);
  await t.waitReady();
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
  for (;;) {
    await openTreasury(t);
    const status = await statusOf(t);
    if (status === "due" || status === "overdue") return;
    await sleep(10_000);
  }
}

/** Whether something matching the selector is on the page now (no waiting). */
const present = (t: Tab, selector: string): Promise<boolean> =>
  t.evaluate<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`);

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
      };
      const dist = scratch.path("app");
      await buildWebApp(dist, env);
      app = await serveApp(dist, contentSecurityPolicy(webOrigins(env)), appPort);
      browser = await launchBrowser(chrome);
      tab = await browser.newTab();
      await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await tab.send("Page.bringToFront");
      const version = await browser.cdp.send<{ product: string }>("Browser.getVersion");
      return `${version.product} at ${origin}`;
    },
  );

  await setup(
    "the payee's account, and a keystore with three signers, one funded from the faucet",
    async () => {
      noteFaucetCall();
      await carriedOk(["key", "new", "alice", "--keys-dir", keys, "--passphrase-stdin", "--fund"], {
        stdin: ["live check passphrase"],
      });
      for (const n of ["bob", "carol"]) {
        await carriedOk(["key", "new", n, "--keys-dir", keys, "--passphrase-stdin"], {
          stdin: ["live check passphrase"],
        });
      }
      return explorer(await createAccounts(root, [payee]));
    },
  );

  await setup(
    "a treasury of three signers with 5 XLM, and an order of three payments of 1 XLM a minute apart",
    async () => {
      const made = await makeTreasury(
        "orders page treasury",
        ["alice", "bob", "carol"],
        "alice",
        2,
      );
      treasury = made.account as string;
      const sent = await sendNative(root, treasury, 5n * XLM);
      const res = await govern(orderArgs(treasury, "pay-page", payee.publicKey(), 3), {
        by: "alice",
        approvers: ["alice", "bob"],
      });
      const found = (await rulesOf(treasury)).find((r) => r.name === "pay-page");
      rule = need(found, "the order's rule").id;
      return `${treasury}, rule ${rule}; ${explorer(sent)} ${res.txs.map(explorer).join(" ")}`;
    },
  );

  await step(
    "the page lists the order with its status, the payee, the amount, the payments left, the next due time and the plain sentence, and shows the button only once the order is due",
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
      return `the payee gained exactly 10000000 stroops; the page asked the faucet once; the page said: ${sentText.split("\n")[0]?.slice(0, 160)}; ${explorer(hash)}; then waiting, no button, payments left 2 of 3, next due ${dueAfter} (was ${dueBefore})`;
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
          ...as("alice").args,
          "--yes",
          "--json",
        ],
        { stdin: as("alice").stdin },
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

  await step("after the last payment the order is finished and shows no button", async () => {
    const t = need(tab, "the browser tab");
    await openWhenDue(t);
    const before = await nativeBalance(payee.publicKey());
    noteFaucetCall();
    await t.click(`${orderBox()} ${tid("order-send")}`);
    await t.waitFor<boolean>(
      `!!document.querySelector(${JSON.stringify(`${orderBox()} ${tid("order-sent")}`)}) || !!document.querySelector(${JSON.stringify(`${orderBox()} ${tid("order-refused")}`)})`,
      "the page to send the last payment",
      180_000,
    );
    if (await present(t, `${orderBox()} ${tid("order-refused")}`))
      throw new Error(`refused: ${await t.text(`${orderBox()} ${tid("order-refused")}`)}`);
    const after = await nativeBalance(payee.publicKey());
    if (after - before !== 1n * XLM) throw new Error(`the payee gained ${after - before} stroops`);
    const last =
      /\/tx\/([0-9a-f]{64})/.exec(
        await t.evaluate<string>(
          `document.querySelector(${JSON.stringify(`${orderBox()} ${tid("order-sent")} a`)}).href`,
        ),
      )?.[1] ?? "";
    if (last === "") throw new Error("no transaction link for the last payment");
    await allOnChain([last]);
    // The page reads the order again by itself.
    await t.waitFor<boolean>(
      `document.querySelector(${JSON.stringify(orderBox())})?.getAttribute('data-status') === 'finished'`,
      "the page to read the order again and show it finished",
      60_000,
    );
    const button = await present(t, `${orderBox()} ${tid("order-send")}`);
    const box = await t.text(orderBox());
    if (button || !/Payments left: 0 of 3/.test(box))
      throw new Error(`button shown ${button}: ${box}`);
    return `the last payment paid exactly 1 XLM, ${explorer(last)}; the page reads finished with no button (the first payment was ${explorer(paid)}, the second was sent by the command line ${explorer(meanwhile)})`;
  });
} finally {
  await browser?.close();
  await app?.close();
}

stopPools();
scratch.remove();
finish(TITLE);
