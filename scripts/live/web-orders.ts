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
import { carriedOk } from "./carried-driver.js";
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
 * with the right status; once it is due the "Send this payment" button pays it from a key the page
 * made for that one payment and funded from the faucet, and the payee gains exactly the amount;
 * pressing it again in the same period gives the plain not-due sentence; and when the last payment
 * has gone the order is finished and shows no button.
 *
 * Needs a Chrome or Chromium: CHROME_PATH, or the puppeteer cache (see browser.ts). Without one the
 * set is a single SKIP with the reason.
 */
const TITLE = "standing orders on the treasury page";

const chrome = findChrome();
if (!chrome) {
  skip(
    "the treasury page lists an order with its status, its button pays a due order exactly, a second press in the same period gets the not-due sentence, and a finished order shows no button",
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
    "a treasury of three signers with 5 XLM, and an order of two payments of 1 XLM a minute apart",
    async () => {
      const made = await makeTreasury(
        "orders page treasury",
        ["alice", "bob", "carol"],
        "alice",
        2,
      );
      treasury = made.account as string;
      const sent = await sendNative(root, treasury, 5n * XLM);
      const res = await govern(orderArgs(treasury, "pay-page", payee.publicKey(), 2), {
        by: "alice",
        approvers: ["alice", "bob"],
      });
      const found = (await rulesOf(treasury)).find((r) => r.name === "pay-page");
      rule = need(found, "the order's rule").id;
      return `${treasury}, rule ${rule}; ${explorer(sent)} ${res.txs.map(explorer).join(" ")}`;
    },
  );

  await step(
    "the page lists the order with its status (waiting before it is due, then due), the payee, the amount, the payments left, the next due time and the plain sentence",
    async () => {
      const t = need(tab, "the browser tab");
      await openTreasury(t);
      const first = await statusOf(t);
      const box = await t.text(orderBox());
      if (!box.includes(payee.publicKey())) throw new Error(`the payee is not shown: ${box}`);
      if (!/Payments left: 2 of 2/.test(box) || !/1 XLM/.test(box) || !/Next due: \d{4}-/.test(box))
        throw new Error(`the order's facts are not as the chain has them: ${box}`);
      if (!/anyone may send exactly 1 XLM to/.test(box))
        throw new Error(`no plain sentence: ${box}`);
      // Wait for the clock of the chain to pass the first due time, then read the page again.
      for (;;) {
        await openTreasury(t);
        const status = await statusOf(t);
        if (status === "due" || status === "overdue") break;
        await sleep(10_000);
      }
      const shown = await t.text(`${orderBox()} ${tid("order-status")}`);
      if (!/DUE/.test(shown)) throw new Error(`the due order shows: ${shown}`);
      return `before it was due the page said ${first || "waiting"}; then "${shown}"; payee, 1 XLM, payments left 2 of 2 and the sentence are shown`;
    },
  );

  let paid = "";
  await step(
    "the button pays the due order from a key the page made, the payee gains exactly the amount, and the page shows the payee check, the sentence and the transaction with its explorer link",
    async () => {
      const t = need(tab, "the browser tab");
      const before = await nativeBalance(payee.publicKey());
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
      await allOnChain([hash]);
      paid = hash;
      return `the payee gained exactly 10000000 stroops; the page said: ${sentText.split("\n")[0]?.slice(0, 160)}; ${explorer(hash)}`;
    },
  );

  await step(
    "pressing the button again in the same period gives the plain not-due sentence, and nothing is sent",
    async () => {
      const t = need(tab, "the browser tab");
      // The page may still be showing its reload: wait for the button of the waiting order.
      await t.waitForSelector(`${orderBox()} ${tid("order-send")}`, 30_000);
      const before = await nativeBalance(payee.publicKey());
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
      return `the page said: ${said.slice(0, 200)}`;
    },
  );

  await step("after the last payment the order is finished and shows no button", async () => {
    const t = need(tab, "the browser tab");
    // Wait for the next period, press the button of the due order (the faucet funds another key).
    for (;;) {
      await openTreasury(t);
      const status = await statusOf(t);
      if (status === "due" || status === "overdue") break;
      await sleep(10_000);
    }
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
    await openTreasury(t);
    const status = await statusOf(t);
    const button = await present(t, `${orderBox()} ${tid("order-send")}`);
    if (status !== "finished" || button)
      throw new Error(`status ${status}, button shown ${button}`);
    return `the last payment paid exactly 1 XLM, ${explorer(last)}; the page reads finished with no button (the first payment was ${explorer(paid)})`;
  });
} finally {
  await browser?.close();
  await app?.close();
}

stopPools();
scratch.remove();
finish(TITLE);
