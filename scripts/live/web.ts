import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHorizon } from "@motion-carried/core";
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
import { startPool, stopPools } from "./localpool.js";
import { LOCKED_ISSUER } from "./mainnet-accounts.js";
import { scratchDir } from "./scratch.js";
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
 * page is read without and with a read token saved on the Read tokens page.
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
      const t = await open("/");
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
    "a private treasury shows no proposals and says to save a token; with its read token saved on the Read tokens page it lists them, and with the token removed it is empty again",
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
      if (!/save the token on the Read tokens page/.test(hint))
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
} finally {
  await browser?.close();
  await app?.close();
}

stopPools();
scratch.remove();
finish(TITLE);
