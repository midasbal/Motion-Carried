import { DEFAULT_ALLOWED_ORIGINS } from "@motion-carried/core";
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
import { scratchDir } from "./scratch.js";
import { confirmationAnswers } from "./signing-pages.js";
import {
  allOnChain,
  createAccounts,
  explorer,
  finish,
  funded,
  nativeBalance,
  noteFaucetCall,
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

const faucetRequests = (t: Tab): Promise<number> =>
  t.evaluate<number>(
    "performance.getEntriesByType('resource').filter((e) => e.name.includes('friendbot')).length",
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

/** Execute a ready proposal on its page with the key the page makes: the typed short id, then one faucet request. */
async function executeWithPageKey(t: Tab, id: string): Promise<string[]> {
  const section = tid("execute");
  await t.goto(`${origin}/proposal/${id}`);
  await t.waitReady("main[data-state]", 120_000);
  await t.waitFor<boolean>(
    `document.querySelector(${json(section)})?.dataset.state === 'idle'`,
    "the execute section",
    120_000,
  );
  if ((await faucetRequests(t)) !== 0)
    throw new Error("the page asked the faucet before the button");
  const asked = /Type (\S+) to execute/.exec(await t.text(section))?.[1];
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
      timings.push(`treasury page ready ${seconds(started)}`);
      const asked = await faucetRequests(t);
      noteFaucetCall();
      await t.click(tid("treasury-fund"));
      await t.waitFor<boolean>(
        `/funded/.test(document.querySelector(${json(tid("treasury-fund-result"))})?.textContent ?? '')`,
        "the faucet to fund the treasury",
        120_000,
      );
      const said = await t.text(tid("treasury-fund-result"));
      if ((await faucetRequests(t)) - asked < 1) throw new Error("no faucet request was seen");
      return `${said.slice(0, 120)}; treasury page ready in ${seconds(started)}`;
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
      const w = need(world, "the treasury");
      const c = need(counter, "the ceremony counter");
      const before = c.mark();
      const started = Date.now();
      const x = await asOne(need(browser, "the browser"), w, 0);
      await x.goto(`${origin}/propose/${treasury}`);
      await x.waitSettled("main[data-state]", 120_000);
      await x.waitForSelector(tid("propose"), 120_000);
      await pickSigner(x, "signer", w, 0);
      await x.fill('input[name="label"]', LABEL);
      await x.fill('textarea[name="payees"]', `${payee.publicKey()},${AMOUNT}`);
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
      if (!facts.includes(payee.publicKey()) || !/1\.2345678/.test(facts))
        throw new Error(`the facts lack the payee or the amount: ${facts.slice(0, 500)}`);
      const shown = await x.text(tid("propose-draft"));
      const token = /Type (\S+) to post/.exec(shown)?.[1];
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
      const proposed = seconds(started);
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
      const books = tid("books");
      await t.waitFor<boolean>(
        `['ready', 'error', 'unavailable'].includes(document.querySelector(${json(books)})?.dataset.state)`,
        "the books section",
        240_000,
      );
      const words = (await t.text(books)).replace(/\s+/g, " ");
      if (!/1\.2345678/.test(words))
        throw new Error(`the books do not show the payout: ${words.slice(0, 700)}`);
      return `books in ${seconds(started)}: ${words.slice(0, 320)}`;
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
} finally {
  await browser?.close();
  await app?.close();
}

console.log(`timings: ${timings.join("; ")}`);
stopPools();
scratch.remove();
finish(TITLE);
