import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  address,
  asTxSigner,
  createHorizon,
  i128,
  invokeAsSource,
  loadClassicAccount,
  prepareSorobanTransaction,
  readContract,
  readRentSubject,
  sendSoroban,
  TESTNET_READ_SOURCE,
  waitForTransaction,
} from "@motion-carried/core";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { type Browser, findChrome, launchBrowser, sleep, type Tab } from "./browser.js";
import { assertPayingKeysNotStored } from "./key-scan.js";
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
import { submitClassic } from "./submit.js";
import {
  allOnChain,
  createAccounts,
  directFaucetCalls,
  explorer,
  finish,
  funded,
  nativeBalance,
  network,
  noteFaucetCall,
  server,
  setup,
  skip,
  step,
  XLM,
} from "./support.js";
import { addVirtualAuthenticator } from "./virtual-authenticator.js";

/**
 * Builds the reference treasury on the HOSTED site, the way a person would: in headless Chrome with
 * virtual passkey authenticators, through the hosted pages only. Every write reaches the hosted pool
 * through those pages (creation, proposals, approvals, executions, orders sent from the treasury page,
 * rent from the rent page); the script itself writes to the test network only to fund throwaway
 * accounts and the second token, and never calls the pool.
 *
 * It does nothing unless REFERENCE_SESSION=hosted is set. With REFERENCE_TREASURY=ADDRESS it makes no
 * new treasury: it runs only the parts that need no signer (the order's payments, the rent, the audit
 * pack and the look from a browser that holds no passkey). The passkeys exist only in this process
 * and are gone when it ends.
 *
 * Needs a Chrome: CHROME_PATH. REFERENCE_OUT names the folder the audit pack is saved in.
 */
const TITLE = "the reference treasury, built and read on the hosted site";
const SITE = "https://motion-carried.vercel.app";

if (process.env.REFERENCE_SESSION !== "hosted") {
  console.error(
    "This writes to the hosted pool through the hosted site. Set REFERENCE_SESSION=hosted to run it.",
  );
  process.exit(2);
}
const chrome = findChrome();
if (!chrome) {
  skip("the reference treasury on the hosted site", "no Chrome: set CHROME_PATH");
  finish(TITLE);
}

const LIMIT = "250.1234567";
const NEW_LIMIT = "300";
const AMOUNT = "1.2345678";
const AMOUNT_STROOPS = 12_345_678n;
const TOKEN_LIMIT = "5.5";
const TOKEN_AMOUNT = "1.5";
const TOKEN_AMOUNT_STROOPS = 15_000_000n;
const LABEL = "Q4 contractor payout";

const scratch = scratchDir("reference");
const outDir = process.env.REFERENCE_OUT ?? scratch.path("out");
mkdirSync(outDir, { recursive: true });
const existing = process.env.REFERENCE_TREASURY;
/** With an existing treasury, REFERENCE_PARTS (orders, rent, pack, look; comma separated) limits what runs: the default is all four. */
const parts = new Set((process.env.REFERENCE_PARTS ?? "orders,rent,pack,look").split(","));
const want = (name: string): boolean => parts.has(name);
const json = JSON.stringify;
const tid = (name: string): string => `[data-testid="${name}"]`;
const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing: an earlier part failed`);
  return value;
};
const seconds = (since: number): string => `${((Date.now() - since) / 1000).toFixed(1)} s`;

/** Every transaction this session made or watched, by what it was, for the notes. */
const record: { what: string; hashes: string[] }[] = [];
const keep = (what: string, hashes: readonly string[]): void => {
  record.push({ what, hashes: [...hashes] });
};

const root = existing ? undefined : await funded("standard");
const payee = Keypair.random();
const orderPayee = Keypair.random();
const issuer = Keypair.random();
const tokenPayee = Keypair.random();
const TOKEN = new Asset("WALK", issuer.publicKey());
const tokenContract = TOKEN.contractId(network.passphrase);

let browser: Browser | undefined;
let tab: Tab | undefined;
let authenticator: string | undefined;
let counter: ReturnType<typeof watchCeremonies> | undefined;
let world: (PasskeyTreasury & { plan: string }) | undefined;
let treasury = existing ?? "";
const proposals: { what: string; id: string }[] = [];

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

/** Execute a ready proposal on its page with the key the page makes: the typed short id, then one faucet request. */
async function executeWithPageKey(t: Tab, id: string): Promise<string[]> {
  const section = tid("execute");
  await t.goto(`${SITE}/proposal/${id}`);
  await t.waitReady("main[data-state]", 120_000);
  await t.waitFor<boolean>(
    `document.querySelector(${json(section)})?.dataset.state === 'idle'`,
    "the execute section",
    120_000,
  );
  const asked = /Type (?:the proposal's short id )?([^\s,]+),?[^.]*? to execute/.exec(
    await t.text(section),
  )?.[1];
  if (!asked) throw new Error("the execute section prints no short id");
  await t.fill(`${section} input[name="confirm-id"]`, asked);
  const button = `${section} ${tid("execute-page-key")}`;
  await t.waitEnabled(button, 10_000);
  noteFaucetCall();
  await t.click(button);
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

/** Propose a payout on its page as the first signer; returns the proposal's id. */
async function proposeOnPage(opts: {
  readonly line: string;
  readonly label: string;
  readonly payeeAddress: string;
  readonly amountText: string;
  readonly pickToken?: string;
}): Promise<string> {
  const { line, label, payeeAddress, amountText, pickToken } = opts;
  const w = need(world, "the treasury");
  const x = await asOne(need(browser, "the browser"), w, 0);
  await x.goto(`${SITE}/propose/${treasury}`);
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
  return id;
}

async function choosePayIn(x: Tab, label: string): Promise<void> {
  const ok = await x.evaluate<boolean>(
    `(() => {
      const s = document.querySelector(${json(tid("propose-token"))});
      const o = [...(s?.options ?? [])].find((e) => e.textContent.trim() === ${json(label)});
      if (!s || !o) return false;
      s.value = o.value;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  if (!ok) throw new Error(`the propose page offers no "${label}" to pay in`);
}

/** The select named `name`: choose the option whose text includes `text`. */
async function choose(t: Tab, name: string, text: string): Promise<void> {
  const ok = await t.evaluate<boolean>(
    `(() => {
      const s = document.querySelector('select[name=${json(name)}]');
      const o = [...(s?.options ?? [])].find((x) => x.textContent.includes(${json(text)}));
      if (!s || !o) return false;
      s.value = o.value;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  if (!ok) throw new Error(`no option "${text}" in ${name}`);
}

/** Approve with the passkeys of signers 2 and 3, each in a browser that holds only its own. */
async function approveWithOthers(id: string): Promise<string> {
  const w = need(world, "the treasury");
  const b = need(browser, "the browser");
  const out: string[] = [];
  for (const n of [1, 2]) {
    const t0 = Date.now();
    await approveOnPage(await asOne(b, w, n), SITE, id);
    out.push(`signer ${n + 1} in ${seconds(t0)}`);
  }
  return out.join(", ");
}

const tokenBalance = async (who: string): Promise<bigint> =>
  scValToNative(
    await readContract(server, network, TESTNET_READ_SOURCE, tokenContract, "balance", [
      address(who),
    ]),
  ) as bigint;

try {
  await setup(
    "Chrome starts with an empty profile and one virtual passkey authenticator, aimed at the hosted site",
    async () => {
      browser = await launchBrowser(chrome);
      counter = watchCeremonies(browser);
      tab = await browser.newTab();
      await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await tab.send("Page.bringToFront");
      authenticator = await addVirtualAuthenticator(tab);
      const version = await browser.cdp.send<{ product: string }>("Browser.getVersion");
      return `${version.product} at ${SITE}`;
    },
  );

  if (!existing) {
    await setup(
      "a payee that has never been paid, the order's payee, a throwaway issuer of the second token WALK with its asset contract deployed, and a payee holding a trustline to it",
      async () => {
        const made = await createAccounts(need(root, "the root key"), [
          payee,
          orderPayee,
          issuer,
          tokenPayee,
        ]);
        const account = await server.getAccount(issuer.publicKey());
        const tx = new TransactionBuilder(account, {
          fee: "1000000",
          networkPassphrase: network.passphrase,
        })
          .addOperation(Operation.createStellarAssetContract({ asset: TOKEN }) as never)
          .setTimeout(120)
          .build();
        const { hash } = await sendSoroban(
          server,
          asTxSigner(issuer),
          await prepareSorobanTransaction(server, tx),
          network.passphrase,
        );
        const done = await waitForTransaction(server, hash);
        if (done.status !== "SUCCESS") throw new Error(`the asset contract failed (${hash})`);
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
        keep("accounts made by the script (payees and issuer)", [made]);
        keep(`asset contract of WALK (${tokenContract})`, [hash]);
        keep("trustline of the WALK payee", [trust]);
        return `${tokenContract}: ${explorer(made)} ${explorer(hash)} ${explorer(trust)}`;
      },
    );

    await step(
      "a treasury of three passkeys, governance 2, payout 2, with a weekly limit of 250.1234567 XLM and 5.5 WALK, is made on the hosted creation page; two passkeys are made in this browser, the third in another",
      async () => {
        const t = need(tab, "the browser tab");
        const b = need(browser, "the browser");
        const c = need(counter, "the ceremony counter");
        const started = Date.now();
        const before = c.mark();
        await t.goto(`${SITE}/create`);
        await t.waitReady();
        await t.waitForSelector(tid("create-add-passkey"));
        const count = (): Promise<number> =>
          t.evaluate<number>(
            `document.querySelector(${json(tid("create-signers"))}).value.split('\\n').filter(Boolean).length`,
          );
        for (const name of ["ada", "ben"]) {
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
        await elsewhere.goto(`${SITE}/passkey`);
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
        await t.waitEnabled(tid("create-go"), 10_000);
        noteFaucetCall(2);
        await t.click(tid("create-go"));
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
        const result = await t.text(tid("create-result"));
        keep(
          `creation of ${treasury}`,
          [...result.matchAll(/\b[0-9a-f]{64}\b/g)].map((m) => m[0]),
        );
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
        if (
          !rules.some((r) => r.name === "payout WALK") ||
          !rules.some((r) => r.name === "payout XLM")
        )
          throw new Error("the treasury lacks a payout rule per token");
        console.log(`REFERENCE TREASURY ${treasury}`);
        return `${treasury} created in ${seconds(started)}; ${ceremonyText(c.since(before))}; the creation page said: ${result.replace(/\s+/g, " ").slice(0, 400)}`;
      },
    );

    await step(
      "the hosted treasury page funds the new treasury from the faucet on one press",
      async () => {
        const t = need(tab, "the browser tab");
        await t.goto(`${SITE}/treasury/${treasury}`);
        await t.waitReady("main[data-state]", 180_000);
        await settledBooks(t);
        noteFaucetCall();
        await t.click(tid("treasury-fund"));
        await t.waitFor<boolean>(
          `/funded/.test(document.querySelector(${json(tid("treasury-fund-result"))})?.textContent ?? '')`,
          "the faucet to fund the treasury",
          120_000,
        );
        return (await t.text(tid("treasury-fund-result"))).slice(0, 200);
      },
    );

    await step(
      "a payout of 1.2345678 XLM to a payee the treasury never paid is proposed on the hosted page, approved by two signers each in a browser holding one passkey, and executed with a key the page makes: the payee gains exactly 1.2345678 XLM",
      async () => {
        const c = need(counter, "the ceremony counter");
        const before = c.mark();
        const id = await proposeOnPage({
          line: `${payee.publicKey()},${AMOUNT}`,
          label: LABEL,
          payeeAddress: payee.publicKey(),
          amountText: "1.2345678",
        });
        proposals.push({ what: "payout of 1.2345678 XLM", id });
        console.log(`PROPOSAL payout ${id}`);
        const approvals = await approveWithOthers(id);
        const payeeBefore = await nativeBalance(payee.publicKey());
        const t = need(tab, "the browser tab");
        const hashes = await executeWithPageKey(t, id);
        keep(`payout of 1.2345678 XLM, proposal ${id}`, hashes);
        const got = (await nativeBalance(payee.publicKey())) - payeeBefore;
        if (got !== AMOUNT_STROOPS)
          throw new Error(`the payee gained ${got} stroops, not ${AMOUNT_STROOPS}`);
        const kept = await assertPayingKeysNotStored(t, 1);
        return `proposal ${id}; approvals ${approvals}; ${hashes.map(explorer).join(" ")}; ${ceremonyText(c.since(before))}; ${kept}`;
      },
    );

    await step(
      "the issuer sends the treasury 100 WALK, and a payout of 1.5 WALK is proposed by choosing WALK on the hosted propose page, approved by two signers and executed with a page key: the payee gains exactly 1.5 WALK",
      async () => {
        const funding = 100n * XLM;
        const out = await invokeAsSource(server, network, issuer, {
          contract: tokenContract,
          function: "transfer",
          args: [address(issuer.publicKey()), address(treasury), i128(funding)],
        });
        if (out.status !== "SUCCESS") throw new Error(`the token transfer failed (${out.hash})`);
        keep("100 WALK sent to the treasury by the issuer", [out.hash]);
        const id = await proposeOnPage({
          line: `${tokenPayee.publicKey()},${TOKEN_AMOUNT}`,
          label: "WALK payout",
          payeeAddress: tokenPayee.publicKey(),
          amountText: TOKEN_AMOUNT,
          pickToken: "WALK",
        });
        proposals.push({ what: "payout of 1.5 WALK", id });
        console.log(`PROPOSAL walk ${id}`);
        const approvals = await approveWithOthers(id);
        const before = await tokenBalance(tokenPayee.publicKey());
        const hashes = await executeWithPageKey(need(tab, "the browser tab"), id);
        keep(`payout of 1.5 WALK, proposal ${id}`, hashes);
        const got = (await tokenBalance(tokenPayee.publicKey())) - before;
        if (got !== TOKEN_AMOUNT_STROOPS)
          throw new Error(`the payee gained ${got} stroops of WALK`);
        return `proposal ${id}; approvals ${approvals}; ${hashes.map(explorer).join(" ")}; the issuer's transfer ${explorer(out.hash)}`;
      },
    );

    await step(
      "a standing order of two payments of 1 XLM, one a minute, is proposed on the hosted treasury page, approved by two other browsers and executed with a page key",
      async () => {
        const w = need(world, "the treasury");
        const x = await asOne(need(browser, "the browser"), w, 0);
        await x.goto(`${SITE}/treasury/${treasury}`);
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
        proposals.push({ what: "standing order of two payments of 1 XLM", id: posted.id });
        console.log(`PROPOSAL order ${posted.id}`);
        const approvals = await approveWithOthers(posted.id);
        const hashes = await executeWithPageKey(need(tab, "the browser tab"), posted.id);
        keep(`standing order, proposal ${posted.id}`, hashes);
        return `proposal ${posted.id}; approvals ${approvals}; ${hashes.map(explorer).join(" ")}`;
      },
    );

    await step(
      "the payout rule's weekly spending limit is changed on the hosted governance page from 250.1234567 to 300 XLM: drafted, approved by two signers, executed with a page key, and the chain holds the new limit",
      async () => {
        const w = need(world, "the treasury");
        const x = await asOne(need(browser, "the browser"), w, 0);
        await x.goto(`${SITE}/treasury/${treasury}`);
        await x.waitReady("main[data-state]", 180_000);
        if (!(await x.waitForSelector(tid("govern-open"), 90_000)))
          throw new Error("the treasury page has no link to the governance page");
        await x.click(tid("govern-open"));
        if (!(await x.waitForSelector(tid("govern-threshold"), 90_000)))
          throw new Error(`the governance page did not load: ${await x.text("main")}`);
        await x.waitForSelector(`${tid("govern-panel")} select[name="govern-signer"]`, 90_000);
        await choose(x, "govern-kind", "spending limit");
        if (!(await x.waitForSelector(tid("govern-limit"), 60_000)))
          throw new Error(`the spending limit form did not open: ${await x.text("main")}`);
        await x.waitForSelector(`${tid("govern-panel")} select[name="govern-signer"]`, 90_000);
        await pickSigner(x, "govern-signer", w, 0);
        await choose(x, "rule", "payout XLM");
        await x.fill('input[name="amount"]', NEW_LIMIT);
        const posted = await postDrafted(x);
        proposals.push({ what: "change of the XLM payout limit to 300", id: posted.id });
        console.log(`PROPOSAL limit ${posted.id}`);
        const approvals = await approveWithOthers(posted.id);
        const hashes = await executeWithPageKey(need(tab, "the browser tab"), posted.id);
        keep(`change of the payout limit, proposal ${posted.id}`, hashes);
        const after = (await rulesOnChain(treasury))
          .find((r) => r.name === "payout XLM")
          ?.policies.find((p) => p.kind === "spending-limit")?.limit;
        if (after !== 3_000_000_000n) throw new Error(`the XLM payout limit is ${after}, not 300`);
        return `proposal ${posted.id}; approvals ${approvals}; ${hashes.map(explorer).join(" ")}; the limit on the chain is ${after} stroops`;
      },
    );
  }

  // From here on nothing needs a signer: a run on an existing treasury starts here.
  if (want("orders"))
    await step(
      "the order is sent from the hosted treasury page by Send, once and again, and it finishes after its two payments",
      async () => {
        const t = need(tab, "the browser tab");
        const found = (await rulesOnChain(treasury)).find((r) => r.name === "rent");
        const rule = need(found, "the order's rule").id;
        const box = tid(`order-${rule}`);
        const sent: string[] = [];
        const before = existing ? 0n : await nativeBalance(orderPayee.publicKey());
        for (let payment = 1; payment <= 2; payment++) {
          let status = "";
          for (let i = 0; i < 90; i++) {
            await t.goto(`${SITE}/treasury/${treasury}`);
            await t.waitReady("main[data-state]", 120_000);
            await t.waitFor<boolean>(
              `document.querySelector(${json(tid("orders"))})?.getAttribute('data-state') === 'ready'`,
              "the orders section",
              90_000,
            );
            status = await t.evaluate<string>(
              `document.querySelector(${json(box)})?.getAttribute('data-status') ?? ''`,
            );
            if (status === "due" || status === "overdue" || status === "finished") break;
            await sleep(10_000);
          }
          if (status === "finished") break;
          if (status !== "due" && status !== "overdue")
            throw new Error(`payment ${payment} never became due (status "${status}")`);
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
          const hash = /\b[0-9a-f]{64}\b/.exec(await t.text(`${box} ${tid("order-sent")}`))?.[0];
          if (!hash) throw new Error("the page shows no transaction for the payment");
          sent.push(hash);
          await allOnChain([hash]);
        }
        keep("standing order payments, sent from the treasury page", sent);
        await t.goto(`${SITE}/treasury/${treasury}`);
        await t.waitReady("main[data-state]", 120_000);
        await t.waitFor<boolean>(
          `document.querySelector(${json(tid("orders"))})?.getAttribute('data-state') === 'ready'`,
          "the orders section",
          90_000,
        );
        const last = await t.evaluate<string>(
          `document.querySelector(${json(box)})?.getAttribute('data-status') ?? ''`,
        );
        if (last !== "finished") throw new Error(`the order shows "${last}", not finished`);
        if (!existing) {
          const got = (await nativeBalance(orderPayee.publicKey())) - before;
          if (got !== 2n * XLM)
            throw new Error(`the order's payee gained ${got} stroops, not 2 XLM`);
        }
        return `${sent.length} payments sent from the page (${sent.map(explorer).join(" ")}); the order reads finished: ${(await t.text(box)).replace(/\s+/g, " ").slice(0, 300)}`;
      },
    );

  if (want("rent"))
    await step(
      "every rent entry of the treasury is extended from the hosted rent page to the network's maximum, and the chain shows each one there",
      async () => {
        const t = need(tab, "the browser tab");
        await t.goto(`${SITE}/rent/${treasury}`);
        await t.waitReady("main[data-state]", 120_000);
        // Ask for far too much: the page's refusal names the maximum.
        await t.fill(tid("rent-days"), "9999");
        await t.waitEnabled(tid("rent-plan-extend"), 30_000);
        await t.click(tid("rent-plan-extend"));
        await t.waitFor<boolean>(
          `(document.querySelector(${json(tid("rent-message"))})?.textContent ?? '').length > 0`,
          "the rent page to refuse a horizon beyond the maximum",
          120_000,
        );
        const refusal = await t.text(tid("rent-message"));
        const max = Number(/Ask for at most (?:--)?days:? (\d+)/.exec(refusal)?.[1]);
        if (!Number.isInteger(max) || max < 30)
          throw new Error(`the refusal names no maximum: ${refusal}`);
        const hashes: string[] = [];
        const said: string[] = [];
        for (let round = 0; round < 3; round++) {
          await t.goto(`${SITE}/rent/${treasury}`);
          await t.waitReady("main[data-state]", 120_000);
          const archived = !/No entry is archived/.test(await t.text("main"));
          const kind = archived ? "restore" : "extend";
          if (!archived) await t.fill(tid("rent-days"), String(max));
          await t.waitEnabled(tid(`rent-plan-${kind}`), 30_000);
          await t.click(tid(`rent-plan-${kind}`));
          await t.waitForOrRetry<boolean>(
            `!!document.querySelector(${json(tid("rent-plan"))}) || (document.querySelector(${json(tid("rent-message"))})?.textContent ?? '').length > 0`,
            "the rent page to show the plan",
            120_000,
          );
          if (!(await t.waitForSelector(tid("rent-plan"), 1000))) {
            said.push(await t.text(tid("rent-message")));
            break;
          }
          const planText = await t.text(tid("rent-plan-text"));
          const code = /plan code ([0-9a-f]+)/.exec(planText)?.[1];
          if (!code) throw new Error(`the plan shows no code: ${planText.slice(0, 300)}`);
          await t.fill(tid("rent-code"), code);
          await t.waitEnabled(tid("rent-send"), 10_000);
          noteFaucetCall();
          await t.click(tid("rent-send"));
          await t.waitFor<boolean>(
            `!!document.querySelector(${json(tid("rent-done"))})`,
            "the rent page to finish",
            300_000,
          );
          const done = await t.text(tid("rent-done-text"));
          said.push(
            `${kind}: ${planText.replace(/\s+/g, " ").slice(0, 200)} => ${done.replace(/\s+/g, " ").slice(0, 300)}`,
          );
          hashes.push(...[...done.matchAll(/tx\/([0-9a-f]{64})/g)].map((m) => m[1] as string));
          if (kind === "extend") break;
        }
        keep(`rent extended to ${max} days`, hashes);
        const after = await readRentSubject(server, network, treasury);
        const short = after.entries.filter((e) => e.daysLeft === undefined || e.daysLeft < max - 1);
        if (short.length > 0)
          throw new Error(
            `${short.length} entries are short of ${max} days: ${short.map((e) => `${e.label} ${e.state} ${e.daysLeft?.toFixed(1)}`).join(", ")}`,
          );
        return `maximum ${max} days; ${after.entries.length} entries all at ${Math.min(...after.entries.map((e) => e.daysLeft as number)).toFixed(1)} days or more; ${hashes.map(explorer).join(" ")}; ${said.join(" | ")}`;
      },
    );

  if (want("pack"))
    await step(
      "the audit pack of the finished treasury is made on the hosted treasury page after its last movement and saved",
      async () => {
        const t = need(tab, "the browser tab");
        await t.goto(`${SITE}/treasury/${treasury}`);
        await t.waitReady("main[data-state]", 180_000);
        await settledBooks(t);
        await t.waitForSelector(tid("audit-pack-make"), 60_000);
        await need(browser, "the browser").cdp.send("Browser.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: outDir,
        });
        await t.click(tid("audit-pack-make"));
        if (!(await t.waitForSelector(tid("audit-pack-download"), 240_000)))
          throw new Error(await t.text(tid("audit-pack")));
        const summary = (await t.text(tid("audit-pack-done"))).replace(/\s+/g, " ");
        await t.click(tid("audit-pack-download"));
        let saved: string | undefined;
        for (let i = 0; i < 50 && !saved; i++) {
          await sleep(200);
          saved = readdirSync(outDir).find((f) => f.endsWith(".json"));
        }
        if (!saved) throw new Error("no file was saved");
        return `${join(outDir, saved)}: ${summary.slice(0, 500)}`;
      },
    );

  if (want("look"))
    await step(
      "a browser that holds no passkey opens the finished treasury on the hosted site: the page settles, every approval of every proposal counts with no origin warning, the second check agrees on each proposal, and the books prove",
      async () => {
        const b = need(browser, "the browser");
        const t = await b.newIsolatedTab();
        await t.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        const started = Date.now();
        await t.goto(`${SITE}/treasury/${treasury}`);
        await t.waitReady("main[data-state]", 180_000);
        const usable = seconds(started);
        await settledBooks(t);
        const settled = seconds(started);
        const sections: string[] = [];
        for (const name of [
          "attention",
          "open-proposals",
          "orders",
          "authority",
          "health",
          "books",
          "events",
        ]) {
          const state = await t.evaluate<string>(
            `document.querySelector(${json(tid(name))})?.getAttribute('data-state') ?? 'absent'`,
          );
          const text = (await t.text(tid(name)).catch(() => "")).replace(/\s+/g, " ");
          sections.push(`[${name}: ${state}] ${text.slice(0, 700)}`);
        }
        const creation = (await t.text(tid("treasury-creation-record")).catch(() => "")).replace(
          /\s+/g,
          " ",
        );
        console.log(`CREATION RECORD ${creation}`);
        const proof = await t.text(tid("proof")).catch(() => "");
        if (!/prov|hold|match|agree/i.test(proof) || /fail|not proved|cannot/i.test(proof))
          throw new Error(`the books do not prove: ${proof || sections.join(" || ")}`);
        const hrefs = await t.evaluate<string[]>(
          `[...new Set([...document.querySelectorAll('a[href^="/proposal/"]')].map((a) => a.getAttribute('href').split('/').pop()))]`,
        );
        const named = (process.env.REFERENCE_PROPOSALS ?? "").split(",").filter((x) => x !== "");
        const ids = [...new Set([...proposals.map((p) => p.id), ...named, ...hrefs])];
        if (ids.length === 0) throw new Error("the page links to no proposal");
        const lines: string[] = [];
        for (const id of ids) {
          const p = await b.newIsolatedTab();
          await p.goto(`${SITE}/proposal/${id}`);
          await p.waitReady("main[data-state]", 180_000);
          const page = (await p.text("main")).replace(/\s+/g, " ");
          const status = (await p.text(tid("status"))).trim();
          const approvals = (await p.text(tid("approvals")).catch(() => "")).replace(/\s+/g, " ");
          const independent = (await p.text(tid("independent")).catch(() => "")).replace(
            /\s+/g,
            " ",
          );
          if (/not one of the sites|passkey approval was made on|relying party/i.test(page))
            throw new Error(`proposal ${id} shows an origin warning: ${page.slice(0, 600)}`);
          if (!/executed/.test(status)) throw new Error(`proposal ${id}: ${status}`);
          const rows = await p.evaluate<number>(
            `document.querySelectorAll(${json(`${tid("approvals")} li`)}).length`,
          );
          if (
            rows < 2 ||
            /not counted|does not count|cannot count|would not count/i.test(approvals)
          )
            throw new Error(`proposal ${id}: ${rows} approvals "${approvals}"`);
          if (!/agree/i.test(independent) || /disagree|differ/i.test(independent))
            throw new Error(`proposal ${id}: second check "${independent}"`);
          lines.push(
            `${id.slice(0, 12)} ${status}; approvals: ${approvals.slice(0, 300)}; second check: ${independent.slice(0, 160)}`,
          );
        }
        return `page usable ${usable}, all settled ${settled}; sections: ${sections.join(" || ")}; proposals: ${lines.join(" || ")}`;
      },
    );
} finally {
  await browser?.close();
}

console.log("RECORD");
for (const r of record) console.log(`- ${r.what}: ${r.hashes.join(" ")}`);
console.log(`REFERENCE TREASURY ${treasury}`);
console.log(
  `Friendbot requests counted from call sites: ${directFaucetCalls() + (root ? 1 : 0)} (one for the root key, the rest noted at each page press that makes a key or funds)`,
);
scratch.remove();
finish(TITLE);
