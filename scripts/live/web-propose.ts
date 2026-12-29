import { writeFileSync } from "node:fs";
import {
  createHorizon,
  DEFAULT_ALLOWED_ORIGINS,
  PoolClient,
  parsePasskeySignerText,
  passkeyOriginsWith,
  proposalPayments,
  signMessage,
} from "@motion-carried/core";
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
import { carried, carriedOk, keystoreAs, LIVE_PASSPHRASE, text } from "./carried-driver.js";
import { decodeBlock, keyLines, missingKeyLines } from "./decode-compare.js";
import { startPool, stopPools } from "./localpool.js";
import { waitApproved } from "./passkey-web.js";
import { scratchDir } from "./scratch.js";
import { confirmationAnswers } from "./signing-pages.js";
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
  setup,
  skip,
  step,
  XLM,
} from "./support.js";
import { addVirtualAuthenticator } from "./virtual-authenticator.js";
import { buildWebApp } from "./web-app.js";

/**
 * The web app's payout proposing page in a real headless Chrome with a virtual passkey
 * authenticator, on the test network, against a local pool. A smart treasury (a passkey, two
 * command line keys, payouts need 2, 10 XLM a day) and a classic 2 of 3 treasury are made. Then:
 *   - payees pasted on the page, signed with the passkey and posted, equal what `carried propose`
 *     makes of the same list (the same preflight words, the same payments, the same decode);
 *   - a CSV file loaded on the page does the same;
 *   - the page refuses a list over the spending limit and a formula cell in a CSV, and a proposer
 *     who is not a signer is neither offered nor accepted;
 *   - a second browser context holding the same passkey approves, the command line approves and
 *     executes, and the payees are paid exactly;
 *   - a classic proposal is posted from the page and takes the account's next sequence number.
 *
 * The wallet extension cannot run headless: the paste path stands for it (a wallet is a program
 * that signs the text the page shows), and the extension is a manual check.
 *
 * Needs a Chrome or Chromium: CHROME_PATH, or the puppeteer cache (see browser.ts). Without one the
 * set is a single SKIP with the reason.
 */
const TITLE = "the web app's payout proposing page";

const chrome = findChrome();
if (!chrome) {
  skip(
    "the web app proposes payouts in a real browser: pasted payees and a CSV file give the proposal the command line gives, a list over the limit and a formula cell are refused, a second browser context approves, and a classic proposal takes the next sequence number",
    "no Chrome or Chromium binary: set CHROME_PATH to one, or install Chrome for Testing into the puppeteer cache, and run it again",
  );
  finish(TITLE);
}

const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing: an earlier setup failed`);
  return value;
};

const scratch = scratchDir("web-propose");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;
const as = keystoreAs(keys);

// A passkey belongs to a host name: the app is served on localhost, at an address the pool and the
// command line must be told before it exists.
const appPort = await freePort();
const origin = `http://localhost:${appPort}`;
const pool = await startPool(scratch.dir, {
  env: { POOL_ALLOWED_ORIGINS: [...DEFAULT_ALLOWED_ORIGINS, origin].join(",") },
});
const where = ["--pool", pool.url];
const cliEnv = { MOTION_CARRIED_PASSKEY_ORIGINS: origin };
const run = (args: readonly string[], stdin?: readonly string[]) =>
  carriedOk(args, { env: cliEnv, ...(stdin ? { stdin } : {}) });

const funder = await funded("standard");
const classicAccount = Keypair.random();
const c1 = Keypair.random();
const secondSigner = Keypair.random();
const outsider = Keypair.random();
const payees = {
  a: Keypair.random(),
  b: Keypair.random(),
  c: Keypair.random(),
  d: Keypair.random(),
  classic: Keypair.random(),
} as const;

const pageProposal: { id?: string } = {};
let smartTreasury: string | undefined;
let payoutRule: number | undefined;
let app: AppServer | undefined;
let browser: Browser | undefined;
let tab: Tab | undefined;
let authenticator: string | undefined;
const visited = new Set<string>();

const client = (): PoolClient =>
  new PoolClient({
    baseUrl: pool.url,
    chain: false,
    passkey: passkeyOriginsWith([origin]),
  });

// ------------------------------------------------------------------ the world

await setup(
  "keystore keys: the smart treasury's two command line signers, the key that pays fees, the classic treasury's own key and one of its signers",
  async () => {
    for (const n of ["bob", "carol"]) {
      await carriedOk(["key", "new", n, "--keys-dir", keys, "--passphrase-stdin"], {
        stdin: [PASS],
      });
    }
    const deployer = Keypair.random();
    for (const [name, key] of [
      ["deployer", deployer],
      ["bank", classicAccount],
      ["c1", c1],
    ] as const) {
      await carriedOk(
        ["key", "import", name, "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
        { stdin: [key.secret(), PASS] },
      );
    }
    await createAccounts(funder, [deployer], await creationXlm(funder));
    return "5 keys in a throwaway keystore";
  },
);

await setup(
  "the web app is built for the local pool (lab off), served on localhost with the hosted site's policy, and Chrome starts with a virtual passkey authenticator",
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
    const policy = contentSecurityPolicy(webOrigins(env));
    app = await serveApp(dist, policy, appPort);
    browser = await launchBrowser(chrome);
    tab = await browser.newTab();
    await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await tab.send("Page.bringToFront");
    authenticator = await addVirtualAuthenticator(tab);
    const version = await browser.cdp.send<{ product: string }>("Browser.getVersion");
    return `${version.product} at ${origin}`;
  },
);

let passkeyLine: string | undefined;
await setup(
  "a passkey is registered on the app's own passkey page, which shows the signer line",
  async () => {
    const t = need(tab, "the browser tab");
    await t.goto(`${origin}/passkey`);
    await t.waitForSelector('[data-testid="passkey-register"]');
    await t.fill('input[name="name"]', "ana");
    if (!(await t.click('[data-testid="passkey-register"]')))
      throw new Error("there is no register button");
    if (!(await t.waitForSelector('[data-testid="signer-line"]', 30_000)))
      throw new Error(await t.text('[data-testid="passkey-result"]'));
    passkeyLine = await t.value('[data-testid="signer-line"]');
    return `signer line of ${passkeyLine.length} characters, check ${parsePasskeySignerText(passkeyLine).fingerprint}`;
  },
);

await setup(
  "the payees' accounts and the classic treasury's account are created",
  async () =>
    `${explorer(
      await createAccounts(funder, [payees.a, payees.b, payees.c, payees.d, payees.classic]),
    )} ${explorer(await createAccounts(funder, [classicAccount], "5"))}`,
);

await setup(
  "`carried treasury create smart` takes the passkey's signer line and two keys of this machine (payouts need 2, 10 XLM a day), and the faucet funds the treasury",
  async () => {
    const args = [
      "treasury",
      "create",
      "smart",
      ...where,
      "--name",
      "proposing page",
      "--signer",
      need(passkeyLine, "the passkey's signer line"),
      "--signer",
      "bob",
      "--signer",
      "carol",
      "--governance-threshold",
      "2",
      "--payout-threshold",
      "2",
      "--limit",
      "10",
      "--no-extend",
      "--key",
      "deployer",
      "--passphrase-stdin",
      "--keys-dir",
      keys,
    ];
    const plan = await carried([...args, "--json"], { env: cliEnv, stdin: [PASS] });
    const code = /--expect (\S+)/.exec(`${plan.stdout}${plan.stderr}`)?.[1];
    if (plan.code !== 2 || !code) throw new Error(`the plan run exited ${plan.code}`);
    const made = await run([...args, "--expect", code], [PASS, PASS, PASS]);
    if (made.mode !== "full" || !made.safeToFund)
      throw new Error(`mode ${made.mode}, safe to fund ${made.safeToFund}`);
    smartTreasury = made.account as string;
    payoutRule = made.payoutRuleId as number;
    const faucet = await fetch(`https://friendbot.stellar.org/?addr=${smartTreasury}`);
    noteFaucetCall();
    if (!faucet.ok) throw new Error(`the faucet answered ${faucet.status} for the treasury`);
    return `${smartTreasury}, payout rule ${payoutRule}, funded by the faucet`;
  },
);

await setup(
  "`carried treasury create classic` makes a 2 of 3 treasury of c1, a second signer and a third",
  async () => {
    const args = [
      "treasury",
      "create",
      "classic",
      "--key",
      "bank",
      "--signer",
      "c1",
      "--signer",
      `${secondSigner.publicKey()}:1`,
      "--signer",
      `${Keypair.random().publicKey()}:1`,
      "--medium",
      "2",
      "--high",
      "2",
      "--name",
      "proposing page classic",
      "--fee",
      "100",
      "--passphrase-stdin",
      "--keys-dir",
      keys,
    ];
    const dry = await run([...args, "--dry-run"], [PASS]);
    const made = await run([...args, "--expect", String(dry.token)], [PASS]);
    await allOnChain([made.transaction as string]);
    return `treasury ${classicAccount.publicKey()}, ${explorer(made.transaction as string)}`;
  },
);

// ------------------------------------------------------------------ helpers of the claims

const tid = (name: string): string => `[data-testid="${name}"]`;
const json = JSON.stringify;
const DRAFT = tid("propose-draft");
const SECTION = tid("propose");
const RESULT = tid("propose-result");

async function open(path: string, on: Tab | undefined = tab): Promise<Tab> {
  const t = need(on, "the browser tab");
  visited.add(path);
  await t.goto(`${origin}${path}`);
  await t.waitReady();
  return t;
}

/** Choose the option of a select whose words contain the text, the way a person does. */
async function choose(t: Tab, name: string, containing: string): Promise<string> {
  const chosen = await t.evaluate<string>(
    `(() => {
      const s = document.querySelector(${json(`select[name="${name}"]`)});
      const o = [...(s?.options ?? [])].find((x) => x.textContent.includes(${json(containing)}));
      if (!s || !o) return '';
      s.value = o.value;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return o.textContent;
    })()`,
  );
  if (chosen === "") throw new Error(`no ${name} option says "${containing}"`);
  return chosen;
}

const optionsOf = (t: Tab, name: string): Promise<string[]> =>
  t.evaluate<string[]>(
    `[...(document.querySelector(${json(`select[name="${name}"]`)})?.options ?? [])].map((o) => o.textContent)`,
  );

/** Put a file on the page's file input, as choosing one does. */
async function loadFile(t: Tab, name: string, content: string): Promise<void> {
  const ok = await t.evaluate<boolean>(
    `(() => {
      const input = document.querySelector(${json(tid("propose-file"))});
      if (!input) return false;
      const dt = new DataTransfer();
      dt.items.add(new File([${json(content)}], ${json(name)}, { type: 'text/csv' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  if (!ok) throw new Error("the page has no file input");
}

type DraftState = "ready" | "blocked" | "error";

/** Press the check button and wait for the page to say what became of the list. */
async function check(t: Tab): Promise<DraftState> {
  await t.waitEnabled(tid("propose-check"), 10_000);
  await t.click(tid("propose-check"));
  return t.waitFor<DraftState>(
    `(() => {
      const d = document.querySelector(${json(DRAFT)});
      if (d) return d.dataset.state;
      const s = document.querySelector(${json(SECTION)});
      return s?.dataset.state === 'error' ? 'error' : false;
    })()`,
    "the page to draft the list or refuse it",
    120_000,
  );
}

const linesOf = (t: Tab, selector: string): Promise<string> =>
  t.evaluate<string>(
    `[...document.querySelectorAll(${json(`${selector} li`)})].map((li) => li.textContent ?? '').join('\\n')`,
  );

/** Type what the draft's confirmation asks for, read from the page's own words. */
async function confirmDraft(t: Tab): Promise<string> {
  const shown = await t.text(DRAFT);
  const token = /Type (?:the change id )?([^\s,]+),?[^.]*? to post/.exec(shown)?.[1];
  const firstPayees = [...shown.matchAll(/never paid (G[A-Z2-7]{55})/g)].map((m) => m[1] ?? "");
  const names = await t.evaluate<string[]>(
    `[...document.querySelectorAll(${json(`${DRAFT} input[name^="confirm-"]`)})].map((e) => e.name)`,
  );
  if (names.length === 0) throw new Error("the page asks for no confirmation");
  for (const a of confirmationAnswers(names, token ?? "", firstPayees)) {
    const selector = `${DRAFT} input[name="${a.name}"]`;
    if ("check" in a) {
      if (!(await t.click(selector))) throw new Error(`${a.name} cannot be ticked`);
    } else await t.fill(selector, a.type);
  }
  return names.join(", ");
}

interface Page {
  readonly id: string;
  readonly preflight: string;
  readonly facts: string;
  readonly ends: string;
  readonly totals: string;
}

/**
 * The whole path of a person on the proposing page, with the passkey: open the page for a
 * treasury, give the list, check it, read what the page shows, confirm and sign.
 */
async function proposeOnPage(
  t: Tab,
  treasury: string,
  given: { list?: string; file?: { name: string; content: string } },
  proposer: string,
  signWith: "passkey" | "paste",
  label: string,
): Promise<Page> {
  await open(`/propose/${treasury}`, t);
  await t.waitSettled("main[data-state]", 120_000);
  await t.waitForSelector(SECTION, 120_000);
  await choose(t, "signer", proposer);
  await t.fill('input[name="label"]', label);
  if (given.list !== undefined) await t.fill('textarea[name="payees"]', given.list);
  if (given.file) await loadFile(t, given.file.name, given.file.content);
  const state = await check(t);
  if (state !== "ready")
    throw new Error(`the page ended in "${state}": ${(await t.text(SECTION)).slice(0, 600)}`);
  const preflight = await t.text(tid("propose-preflight"));
  const facts = await linesOf(t, tid("confirm-facts"));
  const ends = await linesOf(t, tid("propose-ends"));
  const totals = await t.text(tid("propose-totals"));
  if (
    await t.evaluate<boolean>(
      `document.querySelector(${json(tid("independent-blocked"))}) !== null`,
    )
  )
    throw new Error("the page blocks posting although the check ran");
  const button = tid(signWith === "passkey" ? "propose-passkey" : "propose-paste");
  const locked = await t.evaluate<boolean>(
    `document.querySelector(${json(button)})?.disabled === true`,
  );
  if (!locked) throw new Error("the signing button works before anything is typed");
  await confirmDraft(t);
  await t.waitEnabled(button, 10_000);
  if (signWith === "passkey") {
    await t.click(button);
  } else {
    await t.click(button);
    const message = await t.waitFor<string>(
      `document.querySelector(${json(`${DRAFT} ${tid("paste-export")}`)})?.value || false`,
      "the message to sign",
    );
    const signer = proposer.includes(c1.publicKey()) ? c1 : outsider;
    await t.fill(`${DRAFT} textarea[name="paste-signed"]`, signMessage(message, signer).signature);
    await t.waitEnabled(`${DRAFT} ${tid("paste-submit")}`, 10_000);
    await t.click(`${DRAFT} ${tid("paste-submit")}`);
  }
  await t.waitFor<boolean>(
    `['done', 'error'].includes(document.querySelector(${json(SECTION)})?.dataset.state)`,
    "the page to finish posting",
    120_000,
  );
  if ((await t.state(SECTION)) !== "done")
    throw new Error(`posting failed: ${(await t.text(RESULT)).slice(0, 400)}`);
  const href = await t.evaluate<string>(
    `document.querySelector(${json(tid("propose-link"))})?.getAttribute('href') ?? ''`,
  );
  const id = /\/proposal\/([0-9a-f]{64})$/.exec(href)?.[1];
  if (!id) throw new Error(`the page links "${href}", not to the proposal`);
  return { id, preflight, facts, ends, totals };
}

/** What `carried propose smart` prints on its error stream before the decode, and the proposal it posts. */
async function proposeOnCli(
  treasury: string,
  rule: number,
  args: readonly string[],
  label: string,
): Promise<{ id: string; stderr: string }> {
  const bob = as("bob");
  const r = await carried(
    [
      "propose",
      "smart",
      ...where,
      "--treasury",
      treasury,
      "--rule",
      String(rule),
      ...args,
      "--label",
      label,
      ...bob.args,
      "--yes",
      "--json",
    ],
    { env: cliEnv, stdin: bob.stdin },
  );
  if (r.code !== 0) throw new Error(`carried propose exited ${r.code}: ${text(r).slice(-500)}`);
  return { id: r.json.id as string, stderr: r.stderr };
}

async function cliDecode(proposal: string): Promise<string> {
  const r = await carried(["verify", proposal, "--full", ...where], { env: cliEnv });
  if (r.code !== 0) throw new Error(`carried verify exited ${r.code}: ${text(r).slice(-300)}`);
  return decodeBlock(r.stdout);
}

/**
 * A decode without what is bound to one proposal: its id, who made it, the ledger it expires at
 * and the digests, which commit to the creator and the times, so two drafts of one list never
 * share them. Everything else must be equal.
 */
const sameDecode = (block: string): string =>
  block
    .split("\n")
    .filter(
      (l) =>
        !/^Proposal [0-9a-f]{64}$/.test(l) &&
        !/^\s*(short id|created by|Expires at ledger|Fingerprint to compare)/i.test(l) &&
        !/^\s*digest 0x[0-9a-f]+$/.test(l),
    )
    .map((l) =>
      l.replace(/(digest|fingerprint) (?:[0-9a-f]{4} ){3}[0-9a-f]{4}/gi, "$1 FINGERPRINT"),
    )
    .join("\n");

const paymentsOf = async (id: string): Promise<string[]> =>
  proposalPayments((await client().fetch(id)).proposal).map(
    (p) => `${p.chunk} ${p.to} ${p.units} ${JSON.stringify(p.asset)}`,
  );

const chunkCount = async (id: string): Promise<number> =>
  (await client().fetch(id)).proposal.chunks.length;

/**
 * The known-payee note names the ledgers the node holds, which move every few seconds, and the
 * command line adds that it also read this machine's payee book. The page also names its own button
 * where the command line names its command. None of these is a difference in what the check found,
 * so each is made equal before the words of the page and the command line are compared.
 */
const calm = (words: string): string =>
  words
    .replace(/in ledgers \d+ to \d+/g, "in ledgers WINDOW")
    .replace(", and your payee book here", "")
    .replace("before carried execute sends", "before Execute sends");

/** The page's proposal and the command line's for one list agree on everything a signer reads. */
async function equalProposals(
  page: Page,
  pageId: string,
  cli: { id: string; stderr: string },
  who: readonly string[],
): Promise<string> {
  if (!calm(cli.stderr).includes(calm(page.preflight)))
    throw new Error(
      `the preflight words differ.\npage: ${page.preflight.slice(0, 500)}\ncommand line: ${cli.stderr.slice(0, 800)}`,
    );
  const pagePay = await paymentsOf(pageId);
  const cliPay = await paymentsOf(cli.id);
  if (pagePay.join("|") !== cliPay.join("|"))
    throw new Error(`the payments differ: page ${pagePay.join(" | ")}; cli ${cliPay.join(" | ")}`);
  const chunks = [await chunkCount(pageId), await chunkCount(cli.id)];
  if (chunks[0] !== chunks[1]) throw new Error(`chunks ${chunks[0]} and ${chunks[1]}`);
  const decodePage = sameDecode(await cliDecode(pageId));
  const decodeCli = sameDecode(await cliDecode(cli.id));
  if (decodePage !== decodeCli)
    throw new Error(`the decodes differ.\npage:\n${decodePage}\ncommand line:\n${decodeCli}`);
  const lines = keyLines(await cliDecode(cli.id));
  const missing = missingKeyLines(
    { ...lines, addresses: [...who], fingerprints: [], warnings: [] },
    page.facts,
  );
  if (missing.length > 0) throw new Error(`the page's facts lack: ${missing.join(" | ")}`);
  return `${pagePay.length} payment${pagePay.length === 1 ? "" : "s"} in ${chunks[0]} chunk${chunks[0] === 1 ? "" : "s"}, decode of ${decodePage.split("\n").length} lines`;
}

const openProposals = async (treasury: string): Promise<number> =>
  (await client().listAll(treasury, { status: "open" })).items.length;

const LABEL = "proposing page";
const A = payees.a.publicKey();
const B = payees.b.publicKey();
const listAB = `${A},0.5\n${B},1`;

// ------------------------------------------------------------------ the claims

try {
  await step(
    "payees pasted on the page, signed with the passkey and posted, equal what `carried propose` makes of the same list: the same preflight words, the same payments in the same chunks, the same decode, the first and last payee in full, and the pool records the passkey as proposer with no approval",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const t = need(tab, "the browser tab");
      const page = await proposeOnPage(t, treasury, { list: listAB }, "passkey", "passkey", LABEL);
      const cli = await proposeOnCli(
        treasury,
        need(payoutRule, "the payout rule"),
        ["--payee", `${A}:0.5`, "--payee", `${B}:1`],
        LABEL,
      );
      const same = await equalProposals(page, page.id, cli, [A, B]);
      if (!page.ends.includes(A) || !page.ends.includes(B))
        throw new Error(`the page does not show the first and last payee in full: ${page.ends}`);
      if (!/1\.5 XLM|1\.5000000 XLM/.test(page.totals))
        throw new Error(`the page's totals: ${page.totals}`);
      const view = (await client().fetch(page.id)).proposal;
      if (!view.creator.startsWith("external:"))
        throw new Error(`the pool names the proposer "${view.creator}", not a passkey`);
      if (view.approvals.length !== 0)
        throw new Error(`the pool holds ${view.approvals.length} approvals for a new proposal`);
      pageProposal.id = page.id;
      return `${same}; proposer ${view.creator.slice(0, 24)}..., 0 approvals; ends "${page.ends.replace(/\n/g, " / ").slice(0, 160)}"`;
    },
  );

  await step(
    "a CSV file loaded on the page gives the same: its proposal equals what `carried propose --payees-file` makes of the same file",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const t = need(tab, "the browser tab");
      const content = `address,amount\n${payees.c.publicKey()},0.5\n${payees.d.publicKey()},1\n`;
      const file = scratch.path("payees.csv");
      writeFileSync(file, content);
      const page = await proposeOnPage(
        t,
        treasury,
        { file: { name: "payees.csv", content } },
        "passkey",
        "passkey",
        LABEL,
      );
      const cli = await proposeOnCli(
        treasury,
        need(payoutRule, "the payout rule"),
        ["--payees-file", file],
        LABEL,
      );
      return await equalProposals(page, page.id, cli, [payees.c.publicKey(), payees.d.publicKey()]);
    },
  );

  await step(
    "the page refuses a list over the spending limit (the command line's words), a formula cell in a CSV, and a proposer who is not a signer: it offers only the treasury's signers, and a signature of a key that is not a signer leaves the open proposals unchanged",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const t = need(tab, "the browser tab");
      const before = await openProposals(treasury);

      // Over the limit: the same words as the command line, no way to sign.
      await open(`/propose/${treasury}`, t);
      await t.waitForSelector(SECTION, 120_000);
      await choose(t, "signer", "passkey");
      await t.fill('textarea[name="payees"]', `${A},11`);
      const over = await check(t);
      const overWords = await t.text(tid("propose-preflight"));
      if (
        over !== "blocked" ||
        (await t.evaluate<boolean>(`!!document.querySelector(${json(tid("propose-passkey"))})`))
      )
        throw new Error(`a list over the limit ended "${over}" with a signing button`);
      if (!/limit/i.test(overWords))
        throw new Error(`the page does not name the limit: ${overWords.slice(0, 400)}`);
      const bob = as("bob");
      const cliOver = await carried(
        [
          "propose",
          "smart",
          ...where,
          "--treasury",
          treasury,
          "--rule",
          String(need(payoutRule, "the payout rule")),
          "--payee",
          `${A}:11`,
          ...bob.args,
          "--yes",
        ],
        { env: cliEnv, stdin: bob.stdin },
      );
      if (cliOver.code === 0 || !calm(cliOver.stderr).includes(calm(overWords)))
        throw new Error(
          `the command line does not refuse in the page's words (exit ${cliOver.code}): ${cliOver.stderr.slice(0, 600)}`,
        );

      // A formula cell (a spreadsheet's unevaluated amount): refused with its line, nothing drafted.
      await open(`/propose/${treasury}`, t);
      await t.waitForSelector(SECTION, 120_000);
      await choose(t, "signer", "passkey");
      await loadFile(t, "payees.csv", `address,amount\n${B},1\n${A},=SUM(B2:B2)\n`);
      const formula = await check(t);
      const formulaWords = await t.text(RESULT);
      if (formula !== "error" || !/Line 3: "=SUM\(B2:B2\)" is not an amount/.test(formulaWords))
        throw new Error(
          `a formula cell ended "${formula}": ${formulaWords.replace(/\s+/g, " ").slice(0, 400)}`,
        );
      if (await t.evaluate<boolean>(`!!document.querySelector(${json(DRAFT)})`))
        throw new Error("the page drafted a list with a formula cell");

      // Who can propose: the select holds the treasury's three signers and nobody else.
      await open(`/propose/${treasury}`, t);
      await t.waitForSelector(SECTION, 120_000);
      const options = await optionsOf(t, "signer");
      const passkeys = options.filter((o) => /(^|\()passkey [0-9a-f]{8}\)?$/.test(o));
      const gKeys = options.filter((o) => /^G[A-Z2-7]{55}/.test(o));
      if (passkeys.length !== 1 || gKeys.length !== 2 || options.length !== 3)
        throw new Error(`the proposers offered: ${options.join(" | ")}`);
      if (options.some((o) => o.includes(outsider.publicKey())))
        throw new Error("a key that is not a signer is offered");

      // A signature of a key that is not the chosen signer: refused, nothing posted.
      await choose(t, "signer", gKeys[0] ?? "");
      await t.fill('textarea[name="payees"]', `${A},0.25`);
      if ((await check(t)) !== "ready") throw new Error("the list was not drafted");
      await confirmDraft(t);
      await t.waitEnabled(tid("propose-paste"), 10_000);
      await t.click(tid("propose-paste"));
      const message = await t.waitFor<string>(
        `document.querySelector(${json(`${DRAFT} ${tid("paste-export")}`)})?.value || false`,
        "the message to sign",
      );
      await t.fill(
        `${DRAFT} textarea[name="paste-signed"]`,
        signMessage(message, outsider).signature,
      );
      await t.waitEnabled(`${DRAFT} ${tid("paste-submit")}`, 10_000);
      await t.click(`${DRAFT} ${tid("paste-submit")}`);
      await t.waitFor<boolean>(
        `document.querySelector(${json(SECTION)})?.dataset.state === 'error'`,
        "the page to refuse the signature",
        60_000,
      );
      const refused = await t.text(RESULT);
      if (await t.evaluate<boolean>(`!!document.querySelector(${json(tid("propose-link"))})`))
        throw new Error("the page links to a proposal after a refused signature");
      const after = await openProposals(treasury);
      if (after !== before)
        throw new Error(`the pool holds ${after} open proposals, not ${before}`);
      return `over the limit: blocked in the command line's words ("${overWords.split("\n")[0]?.slice(0, 90)}"); formula: "${formulaWords.slice(0, 90).replace(/\s+/g, " ")}"; proposers offered: ${options.length} (1 passkey, 2 keys); an outsider's signature: "${refused.slice(0, 120)}"; open proposals unchanged at ${after}`;
    },
  );

  await step(
    "a second browser context holding the same passkey approves the page's proposal, the command line gives the second approval and executes it, and each payee receives exactly its amount",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const id = need(pageProposal.id, "the page's proposal");
      const b = need(browser, "the browser");
      const beforeA = await nativeBalance(A);
      const beforeB = await nativeBalance(B);

      // The passkey is copied into a context of its own: nothing else is shared with the first tab.
      const first = need(tab, "the browser tab");
      const second = await b.newIsolatedTab();
      const secondAuthenticator = await addVirtualAuthenticator(second);
      const held = await first.send<{ credentials: Record<string, unknown>[] }>(
        "WebAuthn.getCredentials",
        { authenticatorId: need(authenticator, "the authenticator") },
      );
      if (held.credentials.length !== 1)
        throw new Error(`the first authenticator holds ${held.credentials.length} credentials`);
      await second.send("WebAuthn.addCredential", {
        authenticatorId: secondAuthenticator,
        credential: held.credentials[0],
      });
      await second.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await second.goto(`${origin}/proposal/${id}`);
      await second.waitReady();
      const section = tid("approve");
      await second.waitFor<boolean>(
        `document.querySelector(${json(section)})?.dataset.state === 'idle'`,
        "the approve section",
        90_000,
      );
      const shown = await second.text(section);
      const token =
        /Type the proposal's short id (\S+), the one in the heading of this page, to approve/.exec(
          shown,
        )?.[1];
      const tails = [...shown.matchAll(/never paid (G[A-Z2-7]{55})/g)].map((m) => m[1] ?? "");
      const names = await second.evaluate<string[]>(
        `[...document.querySelectorAll(${json(`${section} input[name^="confirm-"]`)})].map((e) => e.name)`,
      );
      for (const a of confirmationAnswers(names, token ?? id.slice(0, 12), tails)) {
        const selector = `${section} input[name="${a.name}"]`;
        if ("check" in a) await second.click(selector);
        else await second.fill(selector, a.type);
      }
      const button = `${section} ${tid("approve-passkey")}`;
      await second.waitEnabled(button, 10_000);
      await second.click(button);
      await waitApproved(second, section, "the passkey's approval", 90_000);
      const held1 = (await client().fetch(id)).proposal;
      const approvers = new Set(held1.approvals.map((a) => a.signer));
      // One signature per chunk: the passkey approved every chunk of the payout, and only the passkey.
      if (approvers.size !== 1 || held1.approvals.length !== held1.chunks.length)
        throw new Error(
          `the pool holds ${held1.approvals.length} approvals of ${approvers.size} signers for ${held1.chunks.length} chunks; the page said: ${(await second.text(tid("approve-result"))).replace(/\s+/g, " ").slice(0, 300)}`,
        );

      const bob = as("bob");
      const ready = await run(["approve", id, ...where, ...bob.args, "--yes"], bob.stdin);
      if (ready.status !== "ready") throw new Error(`status ${ready.status} after two approvals`);
      const deployer = as("deployer");
      const done = await run(
        ["execute", id, ...where, ...deployer.args, "--expect", id.slice(0, 12)],
        deployer.stdin,
      );
      if (done.status !== "executed") throw new Error(`status ${done.status}`);
      const hashes = ((done.chunks ?? []) as { txHash?: string }[]).flatMap((c) =>
        c.txHash ? [c.txHash] : [],
      );
      if (hashes.length !== 2)
        throw new Error(`the execution lists ${hashes.length} transactions, not 2`);
      await allOnChain(hashes);
      const gotA = (await nativeBalance(A)) - beforeA;
      const gotB = (await nativeBalance(B)) - beforeB;
      if (gotA !== XLM / 2n || gotB !== XLM)
        throw new Error(`the payees received ${gotA} and ${gotB} stroops, not 0.5 and 1 XLM`);
      if (second.problems.length > 0) throw new Error(second.problems.slice(0, 3).join(" | "));
      return `approved in a second context with the copied passkey, then bob approved and the command line executed (${explorer(hashes[0] ?? "")}); ${treasury.slice(0, 6)}...: payees +0.5 and +1 XLM exactly`;
    },
  );

  await step(
    "a classic proposal posted from the page (signed as c1 with the pasted path) is on the account's next sequence number, with the proposer recorded and no approval",
    async () => {
      const t = need(tab, "the browser tab");
      const account = classicAccount.publicKey();
      const horizon = createHorizon(network);
      const sequence = BigInt((await horizon.loadAccount(account)).sequenceNumber());
      const page = await proposeOnPage(
        t,
        account,
        { list: `${payees.classic.publicKey()},1` },
        c1.publicKey(),
        "paste",
        "proposing page classic",
      );
      const view = (await client().fetch(page.id)).proposal;
      const chunk = view.chunks[0]?.signable as { sequence?: string } | undefined;
      if (BigInt(chunk?.sequence ?? "0") !== sequence + 1n)
        throw new Error(`the chunk's sequence is ${chunk?.sequence}, not ${sequence + 1n}`);
      if (view.creator !== c1.publicKey())
        throw new Error(`the pool names the proposer ${view.creator}`);
      if (view.approvals.length !== 0) throw new Error("a classic proposal has an approval");
      if (!/1 XLM|1\.0000000 XLM/.test(page.totals)) throw new Error(`totals: ${page.totals}`);
      return `sequence ${chunk?.sequence} is the account's ${sequence} plus one; proposer ${c1.publicKey().slice(0, 8)}...; ${page.totals.slice(0, 80)}`;
    },
  );

  await step(
    "no page of the proposing set raised a console error, an uncaught exception or a policy violation under the hosted site's Content-Security-Policy",
    async () => {
      const t = need(tab, "the browser tab");
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 5).join(" | "));
      return `${visited.size} pages opened (${[...visited].map((p) => p.replace(/[GC][A-Z2-7]{55}|[0-9a-f]{64}/g, "ID")).join(", ")}), none with a problem`;
    },
  );
} finally {
  await browser?.close();
  await app?.close();
}

stopPools();
scratch.remove();
finish(TITLE);
