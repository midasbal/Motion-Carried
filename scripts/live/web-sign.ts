import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildAuditPack,
  DEFAULT_ALLOWED_ORIGINS,
  formatUnits,
  PoolClient,
  parsePasskeySignerText,
  passkeyOriginsWith,
  readRentSubject,
  readSmartState,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { Keypair, Networks, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { contentSecurityPolicy, webOrigins } from "../web-config.js";
import {
  type AppServer,
  type Browser,
  findChrome,
  freePort,
  launchBrowser,
  serveApp,
  sleep,
  type Tab,
} from "./browser.js";
import { carried, carriedOk, keystoreAs, LIVE_PASSPHRASE, text } from "./carried-driver.js";
import { decodeBlock, keyLines, missingKeyLines } from "./decode-compare.js";
import { assertPayingKeysNotStored, faucetRequests } from "./key-scan.js";
import { startPool, stopPools } from "./localpool.js";
import { repoPath } from "./repo.js";
import { scratchDir } from "./scratch.js";
import {
  confirmationAnswers,
  exportedTransactions,
  otherTransaction,
  signedExport,
} from "./signing-pages.js";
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
 * The web app's signing pages in a real headless Chrome with a virtual passkey authenticator, on
 * the test network, against a local pool. A smart treasury is made with a passkey signer and a
 * command line key, and a classic 2 of 3 treasury with a key held here. The app is built into a
 * scratch folder for that pool (VITE_LAB=off, as the hosted site is) and served on localhost with
 * the Content-Security-Policy the hosted site sends. Then:
 *   - the passkey approves a payout from its page, the command line key approves the second
 *     approval, and the page executes it with a fee payer whose signature is pasted back;
 *   - a classic payout is approved from a pasted result, and wrong pastes are refused;
 *   - the tokens page turns private reads on, issues a read token and revokes it, with the passkey.
 *
 * The wallet extension cannot run headless: the paste path stands for it here (a wallet is a
 * program that signs the text the page shows), and the extension is a manual check.
 *
 * Needs a Chrome or Chromium: CHROME_PATH, or the puppeteer cache (see browser.ts). Without one the
 * set is a single SKIP with the reason.
 */
const TITLE = "the web app's signing pages";

const chrome = findChrome();
if (!chrome) {
  skip(
    "the web app's signing pages work in a real browser: a passkey approval, an execution with a pasted signature, a classic approval pasted back with wrong pastes refused, and read access with a passkey, with no policy violation",
    "no Chrome or Chromium binary: set CHROME_PATH to one, or install Chrome for Testing into the puppeteer cache, and run it again",
  );
  finish(TITLE);
}

const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing: an earlier setup failed`);
  return value;
};

const scratch = scratchDir("web-sign");
const keys = scratch.path("keys");
const PASS = LIVE_PASSPHRASE;
const as = keystoreAs(keys);

// A passkey belongs to a host name: the app is served on localhost, at an address the pool and the
// command line must be told before it exists, because they accept passkey approvals from it.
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
const secondSigner = Keypair.random();
const payees = { smart: Keypair.random(), classic: Keypair.random() } as const;

let smartTreasury: string | undefined;
let payoutRule: number | undefined;
let smartId: string | undefined;
let classicId: string | undefined;
let app: AppServer | undefined;
let browser: Browser | undefined;
let tab: Tab | undefined;
const visited = new Set<string>();

const client = (tokens?: readonly string[]): PoolClient =>
  new PoolClient({
    baseUrl: pool.url,
    chain: false,
    passkey: passkeyOriginsWith([origin]),
    ...(tokens ? { readTokens: () => tokens } : {}),
  });

// ------------------------------------------------------------------ the world

await setup(
  "keystore keys: the command line's signer of the smart treasury, one of the classic treasury's and the classic account itself",
  async () => {
    for (const n of ["bob", "carol", "c1"]) {
      await carriedOk(["key", "new", n, "--keys-dir", keys, "--passphrase-stdin"], {
        stdin: [PASS],
      });
    }
    await carriedOk(
      ["key", "import", "bank", "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
      { stdin: [classicAccount.secret(), PASS] },
    );
    return "4 keys in a throwaway keystore";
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
    await addVirtualAuthenticator(tab);
    const version = await browser.cdp.send<{ product: string }>("Browser.getVersion");
    return `${version.product} at ${origin}; policy: ${policy}`;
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
    visited.add("/passkey");
    return `signer line of ${passkeyLine.length} characters, check ${parsePasskeySignerText(passkeyLine).fingerprint}`;
  },
);

await setup(
  "the payees' accounts and the classic treasury's account are created",
  async () =>
    explorer(await createAccounts(funder, [payees.smart, payees.classic])) +
    ` ${explorer(await createAccounts(funder, [classicAccount], "5"))}`,
);

await setup(
  "`carried treasury create smart` takes the signer line with two keys of this machine, and the treasury is funded at its address",
  async () => {
    const deployer = Keypair.random();
    await createAccounts(funder, [deployer], await creationXlm(funder));
    await carriedOk(
      ["key", "import", "deployer", "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
      { stdin: [deployer.secret(), PASS] },
    );
    const args = [
      "treasury",
      "create",
      "smart",
      ...where,
      "--name",
      "signing pages",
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
    if (!plan.stderr.includes("passkey, approves on the web app"))
      throw new Error("the plan does not name the passkey signer");
    const made = await run([...args, "--expect", code], [PASS, PASS, PASS]);
    if (made.mode !== "full" || !made.safeToFund)
      throw new Error(`mode ${made.mode}, safe to fund ${made.safeToFund}`);
    smartTreasury = made.account as string;
    payoutRule = made.payoutRuleId as number;
    const sent = await sendNative(funder, smartTreasury, 30n * XLM);
    return `${smartTreasury}, funded with 30 XLM from the check's own account: ${explorer(sent)}`;
  },
);

await setup(
  "`carried treasury create classic` makes a 2 of 3 treasury of c1, a key held by this check and a third signer",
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
      "signing pages",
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

await setup(
  "one payout of 1 XLM is proposed for each treasury through `carried propose`",
  async () => {
    const treasury = need(smartTreasury, "the smart treasury");
    const bob = as("bob");
    const smart = await run(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        treasury,
        "--rule",
        String(need(payoutRule, "the payout rule")),
        "--payee",
        `${payees.smart.publicKey()}:1`,
        "--label",
        "signing pages",
        ...bob.args,
        "--yes",
      ],
      bob.stdin,
    );
    smartId = smart.id as string;
    const c1 = as("c1");
    const classic = await run(
      [
        "propose",
        "classic",
        ...where,
        "--treasury",
        classicAccount.publicKey(),
        "--payee",
        `${payees.classic.publicKey()}:1`,
        "--label",
        "signing pages classic",
        ...c1.args,
        "--yes",
      ],
      c1.stdin,
    );
    classicId = classic.id as string;
    return `smart proposal ${smartId.slice(0, 12)}, classic proposal ${classicId.slice(0, 12)}`;
  },
);

// ------------------------------------------------------------------ helpers of the claims

const APPROVE = '[data-testid="approve"]';
const EXECUTE = '[data-testid="execute"]';
const ACCESS = '[data-testid="access"]';
const tid = (name: string): string => `[data-testid="${name}"]`;
const json = JSON.stringify;

/** Open a page of the app. */
async function open(path: string): Promise<Tab> {
  const t = need(tab, "the browser tab");
  visited.add(path);
  await t.goto(`${origin}${path}`);
  return t;
}

async function proposalPage(proposal: string): Promise<Tab> {
  const t = await open(`/proposal/${proposal}`);
  await t.waitReady();
  return t;
}

/**
 * Wait until a section is in one of the states wanted. A section that says it is in error, or
 * unavailable, when that is not what was wanted fails the claim with the words it shows.
 */
async function awaitState(
  t: Tab,
  selector: string,
  wanted: readonly string[],
  timeoutMs = 90_000,
): Promise<string> {
  const answer = await t.waitFor<string>(
    `(() => {
      const e = document.querySelector(${json(selector)});
      const s = e?.dataset.state;
      if (!s) return false;
      if (${json(wanted)}.includes(s)) return s;
      if (s === 'error' || s === 'unavailable')
        { const text = (e.textContent ?? '').trim(); return 'STOP:' + s + ': ' + text.slice(0, 200) + (text.length > 200 ? ' ... ' + text.slice(-400) : ''); }
      return false;
    })()`,
    `${selector} to be ${wanted.join(" or ")}`,
    timeoutMs,
  );
  if (answer.startsWith("STOP:")) throw new Error(`${selector} is in the state ${answer.slice(5)}`);
  return answer;
}

/** Wait until an element shows some words and return them. */
const wordsOf = (t: Tab, selector: string, timeoutMs = 90_000): Promise<string> =>
  t.waitFor<string>(
    `(() => { const w = (document.querySelector(${json(selector)})?.textContent ?? '').trim(); return w === '' ? false : w; })()`,
    `${selector} to say something`,
    timeoutMs,
  );

/** The items of a list, one per line. */
const linesOf = (t: Tab, selector: string): Promise<string> =>
  t.evaluate<string>(
    `[...document.querySelectorAll(${json(`${selector} li`)})].map((li) => li.textContent ?? '').join('\\n')`,
  );

/** Type what the section's typed confirmation asks for, by the page contract, and say which inputs it showed. */
async function confirmTyped(
  t: Tab,
  section: string,
  code: string,
  payees: readonly string[],
): Promise<string[]> {
  const names = await t.evaluate<string[]>(
    `[...document.querySelectorAll(${json(`${section} input[name^="confirm-"]`)})].map((e) => e.name)`,
  );
  for (const a of confirmationAnswers(names, code, payees)) {
    const selector = `${section} input[name="${a.name}"]`;
    if ("check" in a) {
      if (!(await t.click(selector))) throw new Error(`${a.name} cannot be ticked`);
    } else await t.fill(selector, a.type);
  }
  return names;
}

/** What the build records about the independent checker file: the page must say it ran this one. */
const recordedChecker = JSON.parse(
  readFileSync(repoPath("contracts", "artifacts", "digest_check.toolchain.json"), "utf8"),
) as { sha256: string };

const BROWSER_CHECK = new RegExp(
  `Independent check in this browser \\(a second implementation written in Rust, compiled to WebAssembly, loaded from this site, sha256 ${recordedChecker.sha256.slice(0, 12)}\\): (\\d+) of \\1 comparisons agree\\.`,
);

/** The facts of the approve section say the browser's independent check ran, with the recorded file, and every comparison agreed. */
async function browserCheckAgreed(t: Tab): Promise<string> {
  const facts = await linesOf(t, tid("confirm-facts"));
  const found = BROWSER_CHECK.exec(facts);
  if (!found || Number(found[1]) < 2)
    throw new Error(
      `the approve section does not say the browser's independent check agreed: ${facts.slice(0, 900)}`,
    );
  if (!/does not guard against this site serving a changed page/.test(facts))
    throw new Error(
      "the approve section does not say what the browser check does not guard against",
    );
  if (
    await t.evaluate<boolean>(
      `document.querySelector(${json(tid("independent-blocked"))}) !== null`,
    )
  )
    throw new Error("the page blocks approval although the check agreed");
  if (t.problems.length > 0) throw new Error(t.problems.slice(0, 5).join(" | "));
  return `${found[1]} of ${found[1]} comparisons agree`;
}

/**
 * Milliseconds from `since` until the proposal page shows what the proposal now is (`reflects`, a
 * condition on the page) and no signing section is still reading (a placeholder is on the page): the time to
 * controls that are ready or give their reason. Printed, so a change to how the sections read can be compared.
 */
async function controlsSettled(t: Tab, since: number, reflects: string): Promise<number> {
  await t.waitFor(
    `(() => {
      const main = document.querySelector('main');
      if (!main || main.dataset.state !== 'ready' || main.querySelector('[aria-busy="true"]')) return false;
      const ended = !!document.querySelector('[data-testid="ended"]');
      for (const id of ['approve', 'execute', 'lifecycle']) {
        const s = document.querySelector('[data-testid="' + id + '"]');
        // A proposal that has ended says so once and keeps no signing section that has nothing to offer.
        if (!s && ended) continue;
        if (!s || s.dataset.state === 'working') return false;
      }
      return ${reflects};
    })()`,
    "the signing sections to settle",
    180_000,
  );
  return Date.now() - since;
}

/** Every request the tab sent since `since`, in order, with when it started and how long it took: what a page read, for a profile. */
function readProfile(t: Tab, since: number): string[] {
  const methodOf = (body: string): string => {
    try {
      const m = (JSON.parse(body) as { method?: unknown }).method;
      return typeof m === "string" ? ` ${m}` : "";
    } catch {
      return "";
    }
  };
  return t.requests
    .filter((r) => r.at >= since)
    .map((r) => {
      const where = new URL(r.url);
      const took = r.ended === undefined ? "open" : `${r.ended - r.at} ms`;
      return `+${r.at - since} ms, ${took}: ${r.method} ${where.host}${where.pathname.slice(0, 60)}${methodOf(r.body)}`;
    });
}

const measuredTimes: string[] = [];
const measured = (what: string, ms: number): void => {
  measuredTimes.push(`${what} ${ms} ms`);
  console.log(`measured: ${what} ${ms} ms`);
};

const approvalsInPool = async (proposal: string): Promise<number> =>
  (await client().fetch(proposal)).proposal.approvals.length;

/** What `carried verify --full` prints for the proposal, from its proposal line to the closing rule. */
async function cliDecode(proposal: string): Promise<string> {
  const r = await carried(["verify", proposal, "--full", ...where], { env: cliEnv });
  if (r.code !== 0) throw new Error(`carried verify exited ${r.code}: ${text(r).slice(-300)}`);
  return decodeBlock(r.stdout);
}

/**
 * Waits until the approve section's result line says an approval was posted. The section arms again
 * once the proposal has been read after the approval, so it may already be idle by the time this looks:
 * the line is what stays, and an error state stops the wait.
 */
async function awaitApproved(t: Tab, timeoutMs = 90_000): Promise<void> {
  const answer = await t.waitFor<string>(
    `(() => {
      const section = document.querySelector(${json(APPROVE)});
      const line = document.querySelector(${json(`${APPROVE} ${tid("approve-result")}`)})?.textContent ?? '';
      if (/^Approved/.test(line.trim())) return 'ok';
      const s = section?.dataset.state;
      if (s === 'error' || s === 'unavailable') return 'STOP:' + s + ': ' + line.slice(0, 300);
      return false;
    })()`,
    `${APPROVE} to say an approval was posted`,
    timeoutMs,
  );
  if (answer.startsWith("STOP:")) throw new Error(`${APPROVE} is in the state ${answer.slice(5)}`);
}

/** The facts the approve section shows before any signature, against the key lines of the command line's decode. */
async function compareFacts(t: Tab, proposal: string, payee: string): Promise<string> {
  const facts = await linesOf(t, tid("confirm-facts"));
  const lines = keyLines(await cliDecode(proposal));
  if (!lines.addresses.includes(payee))
    throw new Error(`the command line does not print the payee ${payee} in full`);
  if (lines.fingerprints.length !== 1)
    throw new Error(`the command line prints ${lines.fingerprints.length} fingerprint lines`);
  if (lines.amounts.length !== 1)
    throw new Error(`the command line prints ${lines.amounts.length} amounts, not 1`);
  // The page words each warning for its own list; the payee, the amount and the fingerprint must be alike.
  // The facts name what is paid, to whom and the fingerprint; the treasury, creator and token addresses are in the decode above them.
  const missing = missingKeyLines({ ...lines, addresses: [payee], warnings: [] }, facts);
  if (missing.length > 0)
    throw new Error(
      `the page's facts lack: ${missing.join(" | ")}; the page showed: ${facts.slice(0, 1500)}`,
    );
  return `the payee in full, amount ${lines.amounts.join(", ")}, ${lines.fingerprints[0]}`;
}

// ------------------------------------------------------------------ the claims

try {
  const smartPayeeBefore = await nativeBalance(payees.smart.publicKey());

  await step(
    "a passkey approves a payout from its page: the facts show the command line's payee in full, amount and fingerprint, the typed confirmation is asked, the virtual authenticator answers, and a second approval from the command line makes it ready",
    async () => {
      const proposal = need(smartId, "the smart proposal");
      const opened = Date.now();
      const t = await proposalPage(proposal);
      measured("fresh proposal: page ready", Date.now() - opened);
      await awaitState(t, APPROVE, ["idle"]);
      measured("fresh proposal: controls ready", await controlsSettled(t, opened, "true"));
      for (const line of readProfile(t, opened)) console.log(`profile fresh proposal: ${line}`);
      const compared = await compareFacts(t, proposal, payees.smart.publicKey());
      const browserCheck = await browserCheckAgreed(t);
      const button = `${APPROVE} ${tid("approve-passkey")}`;
      const locked = await t.evaluate<boolean>(
        `document.querySelector(${json(button)})?.disabled === true`,
      );
      if (!locked) throw new Error("the passkey can be used before anything is typed");
      const typed = await confirmTyped(t, APPROVE, proposal.slice(0, 12), [
        payees.smart.publicKey(),
      ]);
      if (typed.length === 0) throw new Error("the page asks for no typed confirmation");
      await t.waitEnabled(button, 10_000);
      await t.click(button);
      await awaitApproved(t);
      const approvedAt = Date.now();
      measured(
        "after the approval: controls ready",
        await controlsSettled(
          t,
          approvedAt,
          `document.querySelectorAll('[data-testid="approvals"] li').length >= 1 && document.querySelector('[data-testid="approve"]').dataset.state === 'idle'`,
        ),
      );
      const said = await wordsOf(t, tid("approve-result"));
      if (!/Approved/.test(said) || !/\b1\b/.test(said))
        throw new Error(`the page does not say one signer approved: ${said.slice(0, 200)}`);
      const held = await approvalsInPool(proposal);
      if (held !== 1) throw new Error(`the pool holds ${held} approvals, not 1`);

      const bob = as("bob");
      const second = await run(["approve", proposal, ...where, ...bob.args, "--yes"], bob.stdin);
      if (second.status !== "ready") throw new Error(`status ${second.status} after two approvals`);

      const after = await proposalPage(proposal);
      const status = (await wordsOf(after, tid("status"))).toLowerCase();
      const approvers = await after.evaluate<number>(
        `document.querySelectorAll(${json(`${tid("approvals")} li`)}).length`,
      );
      if (!status.includes("ready") || approvers !== 2)
        throw new Error(`the page shows "${status}" with ${approvers} approvals, not ready with 2`);
      const readPage = await wordsOf(after, tid("independent"));
      if (!BROWSER_CHECK.test(readPage))
        throw new Error(
          `the proposal page does not show the agreeing check: ${readPage.slice(0, 300)}`,
        );
      return `facts: ${compared}; the browser's independent check: ${browserCheck}; typed ${typed.join(", ") || "nothing"}; page said "${said.slice(0, 80)}"; after the command line's approval the page shows ready with 2 approvals`;
    },
  );

  await step(
    "the page executes the ready payout with a fee payer whose signature is pasted back: the chunk lands with its hash, the payee gets exactly 1 XLM, the pool says executed and the page then describes it as run",
    async () => {
      const proposal = need(smartId, "the smart proposal");
      const t = await proposalPage(proposal);
      await awaitState(t, EXECUTE, ["idle"]);
      await t.fill(`${EXECUTE} input[name="executor"]`, funder.publicKey());
      // The page asks for the short id before anything is sent, as the command line does; the id it
      // prints is the one to type (and it must be a prefix of this proposal's id).
      const asked = /\b([0-9a-f]{8,12})\b/.exec(await t.text(EXECUTE))?.[1];
      if (!asked || !proposal.startsWith(asked))
        throw new Error("the execute section does not print the short id it asks for");
      await confirmTyped(t, EXECUTE, asked, []);
      const prepare = `${EXECUTE} ${tid("execute-paste")}`;
      await t.waitEnabled(prepare, 10_000);
      await t.click(prepare);
      const exported = await t.waitFor<string>(
        `document.querySelector(${json(`${EXECUTE} ${tid("paste-export")}`)})?.value || false`,
        "the transaction to sign",
      );
      const signed = signedExport(exported, network.passphrase, funder);
      await t.fill(`${EXECUTE} textarea[name="paste-signed"]`, signed);
      const submit = `${EXECUTE} ${tid("paste-submit")}`;
      await t.waitEnabled(submit, 10_000);
      await t.click(submit);
      await awaitState(t, EXECUTE, ["done"], 240_000);
      const sentAt = Date.now();
      const said = await wordsOf(t, tid("execute-result"));
      measured(
        "after the execute: controls ready",
        await controlsSettled(
          t,
          sentAt,
          `/landed|executed/.test(document.querySelector('[data-testid="chunks"]')?.textContent ?? '')`,
        ),
      );
      // The page reads the proposal again after the send: give the list a moment to show the landed chunk.
      for (let i = 0; i < 30 && !/landed|executed/.test(await linesOf(t, tid("chunks"))); i++)
        await sleep(2000);
      const chunks = await linesOf(t, tid("chunks"));
      const hash = /\b[0-9a-f]{64}\b/.exec(chunks)?.[0];
      if (!/landed|executed/.test(chunks) || !hash)
        throw new Error(
          `the chunk list does not show a landed chunk with its hash: ${chunks}; the page said: ${said.slice(0, 600)}`,
        );
      await allOnChain([hash]);
      const got = (await nativeBalance(payees.smart.publicKey())) - smartPayeeBefore;
      if (got !== XLM) throw new Error(`the payee received ${got} stroops, not 1 XLM`);
      const view = await client().fetch(proposal);
      if (view.proposal.status !== "executed")
        throw new Error(`the pool says ${view.proposal.status}`);
      // Read again as a visitor would: the page describes a payment that ran, not one that waits.
      const after = await proposalPage(proposal);
      await after.waitFor(
        `document.querySelector(${json(tid("decode"))})?.textContent.includes(${json(`Executed in transaction ${hash}`)})`,
        "the screen of the executed proposal",
        90_000,
      );
      const shown = await after.text("body");
      const stale = /counts:|Checked against the chain now|Expires at|is free now/.exec(shown)?.[0];
      if (stale) throw new Error(`the page of the executed proposal still says "${stale}"`);
      if (!/in the transaction that ran/.test(shown))
        throw new Error("the page does not say which approvals the transaction carried");
      return `${said.slice(0, 80)}; ${explorer(hash)}; the payee's balance rose by exactly 1 XLM; the pool says executed; read again, the page says it ran and which approvals the transaction carried`;
    },
  );

  await step(
    "a classic approval is pasted back: wrong pastes (another network, another transaction) are refused in words and post nothing, and the right one is accepted",
    async () => {
      const proposal = need(classicId, "the classic proposal");
      const payee = payees.classic.publicKey();
      const before = await approvalsInPool(proposal);

      /** The page's paste area, opened afresh, and the text it asks to have signed. */
      const prepare = async (): Promise<{ t: Tab; exported: string }> => {
        const t = await proposalPage(proposal);
        await awaitState(t, APPROVE, ["idle"]);
        await confirmTyped(t, APPROVE, proposal.slice(0, 12), [payee]);
        const choose = `${APPROVE} ${tid("approve-paste")}`;
        await t.waitEnabled(choose, 10_000);
        await t.click(choose);
        const exported = await t.waitFor<string>(
          `document.querySelector(${json(`${APPROVE} ${tid("paste-export")}`)})?.value || false`,
          "the transaction to sign",
        );
        return { t, exported };
      };
      const paste = async (t: Tab, text_: string): Promise<string> => {
        await t.fill(`${APPROVE} textarea[name="paste-signed"]`, text_);
        const submit = `${APPROVE} ${tid("paste-submit")}`;
        await t.waitEnabled(submit, 10_000);
        await t.click(submit);
        return wordsOf(t, tid("approve-result"));
      };
      const refused = async (t: Tab, text_: string, what: string, why: RegExp) => {
        const said = await paste(t, text_);
        if ((await t.state(APPROVE)) !== "error" || !why.test(said))
          throw new Error(`${what} was not refused for what it is: ${said.slice(0, 300)}`);
        if ((await approvalsInPool(proposal)) !== before)
          throw new Error(`${what} was refused but the pool holds a new approval`);
        return said.slice(0, 160);
      };

      const wrongNetwork = await prepare();
      const sentence1 = await refused(
        wrongNetwork.t,
        signedExport(wrongNetwork.exported, network.passphrase, secondSigner, Networks.PUBLIC),
        "a signature for another network",
        /nothing was posted\..*does not verify against the transaction hash/,
      );

      const wrongTransaction = await prepare();
      const [first] = exportedTransactions(wrongTransaction.exported, network.passphrase);
      const tx = TransactionBuilder.fromXDR(
        need(first, "the exported transaction"),
        network.passphrase,
      );
      const sentence2 = await refused(
        wrongTransaction.t,
        signedExport(
          otherTransaction(tx as Transaction, Keypair.random().publicKey(), network.passphrase),
          network.passphrase,
          secondSigner,
        ),
        "a signature of another transaction",
        /is not a chunk of this proposal\. It has the same account and sequence number as chunk 1/,
      );

      const right = await prepare();
      const classicCheck = await browserCheckAgreed(right.t);
      const said = await paste(
        right.t,
        signedExport(right.exported, network.passphrase, secondSigner),
      );
      await awaitState(right.t, APPROVE, ["done"]);
      if (!/Approved/.test(said))
        throw new Error(`the right paste was not accepted: ${said.slice(0, 200)}`);
      const after = await approvalsInPool(proposal);
      if (after <= before) throw new Error("the pool holds no new approval");
      return `another network refused: "${sentence1}"; another transaction refused: "${sentence2}"; both left the pool at ${before} approvals; the right paste was accepted: "${said.slice(0, 100)}" (${after}); the browser's independent check: ${classicCheck}`;
    },
  );

  await step(
    "read access from the tokens page with the passkey: private reads on, a token issued and shown on the page, the pool lists proposals with it and not without, and with the revoked token it lists none",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const t = await open("/tokens");
      await t.waitForSelector(`${ACCESS} input[name="access-treasury"]`);
      await t.fill(`${ACCESS} input[name="access-treasury"]`, treasury);
      if (!(await t.click(`${ACCESS} input[name="proof"][value="passkey"]`)))
        throw new Error("there is no passkey proof to choose");

      /** Run one action of the access section and return the words it ends with. */
      const act = async (button: string): Promise<string> => {
        const before = (await t.text(tid("access-result"))).trim();
        await confirmTyped(t, ACCESS, treasury.slice(-8), []);
        const box = `${ACCESS} input[name="access-confirm"]`;
        await t.waitForSelector(box, 30_000);
        if (!(await t.evaluate<boolean>(`document.querySelector(${json(box)})?.checked === true`)))
          if (!(await t.click(box))) throw new Error("there is no confirmation box to tick");
        const selector = `${ACCESS} ${tid(button)}`;
        await t.waitEnabled(selector, 15_000);
        await t.click(selector);
        const words = await t.waitFor<string>(
          `(() => {
            const w = (document.querySelector(${json(tid("access-result"))})?.textContent ?? '').trim();
            const s = document.querySelector(${json(ACCESS)})?.dataset.state;
            return w !== '' && w !== ${json(before)} && s !== 'working' ? w : false;
          })()`,
          `${button} to answer`,
          90_000,
        );
        if ((await t.state(ACCESS)) === "error") throw new Error(`${button} failed: ${words}`);
        return words;
      };
      // A pool that hides a treasury answers with an empty list; an error is a failure here.
      const listed = async (token?: string): Promise<number> => {
        const read = await client(token ? [token] : undefined).list(treasury, {
          status: ["executed"],
        });
        return read.items.length;
      };
      // The pool keeps a treasury's privacy flag and its tokens for a few seconds.
      const settle = async (token: string | undefined, want: (n: number) => boolean) => {
        let n = await listed(token);
        for (let i = 0; i < 6 && !want(n); i++) {
          await sleep(2500);
          n = await listed(token);
        }
        return n;
      };

      if ((await listed()) < 1)
        throw new Error("the executed payout is not listed before private reads");
      const on = await act("private-on");
      const hidden = await settle(undefined, (n) => n === 0);
      if (hidden !== 0)
        throw new Error(`${hidden} proposals are listed without a token after: ${on}`);

      await t.fill(`${ACCESS} input[name="token-days"]`, "7");
      const issuedWords = await act("token-issue");
      const token = (await wordsOf(t, tid("issued-token"))).trim();
      if (token === "" || /\s/.test(token)) throw new Error(`the page shows no token: ${token}`);
      const withToken = await settle(token, (n) => n >= 1);
      if (withToken < 1) throw new Error("the pool does not answer with the token the page issued");
      if ((await listed()) !== 0) throw new Error("the pool answers without the token");

      await t.waitForSelector(`${ACCESS} ${tid("issued")} ${tid("token-revoke")}`, 30_000);
      const revoked = await act("token-revoke");
      if (await t.evaluate<boolean>(`document.body.textContent.includes(${json(token)})`))
        throw new Error("the page still shows the token after the next action");
      const afterRevoke = await settle(token, (n) => n === 0);
      if (afterRevoke !== 0)
        throw new Error(`the pool still answers with the revoked token (${afterRevoke})`);
      return `private on ("${on.slice(0, 60)}"), nothing listed without a token; issued ("${issuedWords.slice(0, 60)}"), ${withToken} listed with it; revoked ("${revoked.slice(0, 60)}"), the token is refused`;
    },
  );

  await step(
    "no page the browser opened, with the hosted site's policy, raised a policy violation, a console error or an uncaught exception",
    async () => {
      const t = need(tab, "the browser tab");
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 5).join(" | "));
      return `${visited.size} pages opened (${[...visited].map((p) => p.replace(/[GC][A-Z2-7]{55}|[0-9a-f]{64}/g, "ID")).join(", ")}); ${t.statusErrors.length} failed loads with an HTTP status, which are answers the app handles`;
    },
  );
  await step(
    "an audit pack uploaded to the verify page is attested with the passkey, and `carried audit verify` says that signer vouched for exactly this content",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      // The claim above left private reads on; a pack is read with them off.
      const bob = as("bob");
      await run(
        ["treasury", "private", "off", treasury, ...where, ...bob.args, "--yes"],
        bob.stdin,
      );
      const pack = scratch.path("audit.json");
      await run(["audit", "pack", treasury, ...where, "--out", pack]);
      const t = await open("/verify");
      await t.waitForSelector('input[type="file"]');
      const page = await t.send<{ root: { nodeId: number } }>("DOM.getDocument");
      const input = await t.send<{ nodeId: number }>("DOM.querySelector", {
        nodeId: page.root.nodeId,
        selector: 'input[type="file"]',
      });
      await t.send("DOM.setFileInputFiles", { files: [pack], nodeId: input.nodeId });
      const button = `${tid("attest")} button`;
      if (!(await t.waitForSelector(button, 180_000)))
        throw new Error(
          `the page offers no attestation: ${(await t.text(tid("result"))).slice(0, 600)}`,
        );
      await t.click(button);
      const download = tid("attest-download");
      if (!(await t.waitForSelector(download, 120_000)))
        throw new Error(await t.text(tid("attest-note")));
      const folder = scratch.path("downloads");
      mkdirSync(folder, { recursive: true });
      await need(browser, "the browser").cdp.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: folder,
      });
      await t.click(download);
      let saved: string | undefined;
      for (let i = 0; i < 50 && !saved; i++) {
        await sleep(200);
        saved = readdirSync(folder).find((f) => f.endsWith(".json"));
      }
      if (!saved) throw new Error("no file was saved");
      const checked = await run(["audit", "verify", join(folder, saved)]);
      const vouched = (checked.checks as { id: string; status: string; text: string }[]).filter(
        (c) => c.id === "attestation",
      );
      const fingerprint = parsePasskeySignerText(need(passkeyLine, "the signer line")).fingerprint;
      if (
        vouched.length !== 1 ||
        vouched[0]?.status !== "holds" ||
        !vouched[0].text.startsWith(`passkey ${fingerprint}`)
      )
        throw new Error(JSON.stringify(checked.checks));
      // The saved file is the uploaded pack with the attestation added, and nothing else changed.
      const content = (file: string): { digest: string; rest: string } => {
        const { attestations: _, ...rest } = JSON.parse(readFileSync(file, "utf8"));
        return { digest: rest.digest, rest: JSON.stringify(rest) };
      };
      const uploaded = content(pack);
      const signedOver = content(join(folder, saved));
      if (!uploaded.digest || signedOver.rest !== uploaded.rest)
        throw new Error("the attested file is not the uploaded pack");
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 5).join(" | "));
      return `attested on the page and saved; the command line: ${vouched[0].text.slice(0, 90)}...`;
    },
  );

  await step(
    "a checker file that is not the recorded one is not trusted: the same build is served with one byte of the WebAssembly file changed, the approve section says the file is not the recorded one, every approve button stays disabled after the confirmation is typed, and the pool still holds no approval of the proposal",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const bob = as("bob");
      const proposed = await run(
        [
          "propose",
          "smart",
          ...where,
          "--treasury",
          treasury,
          "--rule",
          String(need(payoutRule, "the payout rule")),
          "--payee",
          `${payees.smart.publicKey()}:1`,
          "--label",
          "altered checker",
          ...bob.args,
          "--yes",
        ],
        bob.stdin,
      );
      const proposal = proposed.id as string;
      const before = await approvalsInPool(proposal);
      if (before !== 0) throw new Error(`the new proposal holds ${before} approvals, not 0`);

      // The same build and policy, on the same address, with one byte of the checker file changed.
      const dist = scratch.path("app");
      const wasmName = readdirSync(join(dist, "assets")).find((f) => f.endsWith(".wasm"));
      if (!wasmName) throw new Error("the build holds no WebAssembly file");
      await need(app, "the app server").close();
      app = await serveApp(
        dist,
        contentSecurityPolicy(
          webOrigins({
            ...process.env,
            VITE_POOL_URL: pool.url,
            VITE_NETWORK: "testnet",
            VITE_LAB: "off",
          }),
        ),
        appPort,
        (path, body) => {
          if (!path.endsWith(wasmName)) return body;
          const changed = Buffer.from(body);
          const at = Math.floor(changed.length / 2);
          changed[at] = (changed[at] ?? 0) ^ 1;
          return changed;
        },
      );
      const t = await proposalPage(proposal);
      await awaitState(t, APPROVE, ["idle"]);
      const facts = await linesOf(t, tid("confirm-facts"));
      if (
        !/Independent check in this browser: FAILED\. The checker file is not the recorded one/.test(
          facts,
        )
      )
        throw new Error(
          `the approve section does not say the file is not the recorded one: ${facts.slice(0, 900)}`,
        );
      const blocked = await wordsOf(t, tid("independent-blocked"));
      if (
        !/Approving is blocked here\. The independent check disagrees.*Nothing was signed/.test(
          blocked,
        )
      )
        throw new Error(`the page does not say why approving is blocked: ${blocked.slice(0, 300)}`);
      await confirmTyped(t, APPROVE, proposal.slice(0, 12), [payees.smart.publicKey()]);
      const enabled = await t.evaluate<string[]>(
        `[...document.querySelectorAll(${json(`${APPROVE} button`)})].filter((b) => !b.disabled).map((b) => b.textContent)`,
      );
      if (enabled.length > 0)
        throw new Error(`these buttons are enabled with a changed checker: ${enabled.join(", ")}`);
      const buttons = await t.evaluate<number>(
        `document.querySelectorAll(${json(`${APPROVE} button`)}).length`,
      );
      if (buttons < 2)
        throw new Error(`the approve section shows ${buttons} buttons, not the approve ones`);
      const after = await approvalsInPool(proposal);
      if (after !== before) throw new Error(`the pool holds ${after} approvals, not ${before}`);
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 5).join(" | "));
      return `the page says "${blocked.slice(0, 120)}"; ${buttons} approve buttons stay disabled after the confirmation; the pool still holds ${after} approvals`;
    },
  );

  await step(
    "a check that cannot run blocks approving by default and goes on only with the ticked box, and a ready payout is then executed with no wallet at all: the page makes a paying key, asks the faucet once only after the typed id, pays the fees with it, the payee gets exactly 1 XLM, and the key is in no storage and no request",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const bob = as("bob");
      const proposed = await run(
        [
          "propose",
          "smart",
          ...where,
          "--treasury",
          treasury,
          "--rule",
          String(need(payoutRule, "the payout rule")),
          "--payee",
          `${payees.smart.publicKey()}:1`,
          "--label",
          "no second check, no wallet",
          ...bob.args,
          "--yes",
        ],
        bob.stdin,
      );
      const proposal = proposed.id as string;
      const policy = contentSecurityPolicy(
        webOrigins({
          ...process.env,
          VITE_POOL_URL: pool.url,
          VITE_NETWORK: "testnet",
          VITE_LAB: "off",
        }),
      );
      const dist = scratch.path("app");
      const wasmName = readdirSync(join(dist, "assets")).find((f) => f.endsWith(".wasm"));
      if (!wasmName) throw new Error("the build holds no WebAssembly file");

      // The site serves an error page where the checker file should be: the check cannot run.
      await need(app, "the app server").close();
      app = await serveApp(dist, policy, appPort, (path, body) =>
        path.endsWith(wasmName) ? Buffer.from("<html>not found</html>") : body,
      );
      const t = await proposalPage(proposal);
      await awaitState(t, APPROVE, ["idle"]);
      const blocked = await wordsOf(t, tid("independent-blocked"));
      if (!/could not run, so approving and posting are blocked/.test(blocked))
        throw new Error(`the page does not say approving is blocked: ${blocked.slice(0, 300)}`);
      const button = `${APPROVE} ${tid("approve-passkey")}`;
      await confirmTyped(t, APPROVE, proposal.slice(0, 12), [payees.smart.publicKey()]);
      if (await t.evaluate<boolean>(`document.querySelector(${json(button)})?.disabled === false`))
        throw new Error(
          "the passkey button is enabled with the check not run and the box unticked",
        );
      const box = `${APPROVE} ${tid("without-second-check")}`;
      const note = await wordsOf(t, `${APPROVE} ${tid("without-second-check-note")}`);
      if (!/nothing in this proposal was recomputed by a second implementation/.test(note))
        throw new Error(`the page does not say what is lost: ${note}`);
      if (!(await t.click(box))) throw new Error("there is no box to approve without the check");
      await t.waitEnabled(button, 10_000);
      await t.click(button);
      await awaitApproved(t);
      if ((await approvalsInPool(proposal)) !== 1)
        throw new Error("the pool does not hold the one approval made with the box ticked");

      // The normal site again; the second approval makes it ready.
      await need(app, "the app server").close();
      app = await serveApp(dist, policy, appPort);
      const second = await run(["approve", proposal, ...where, ...bob.args, "--yes"], bob.stdin);
      if (second.status !== "ready") throw new Error(`status ${second.status} after two approvals`);

      const page = await proposalPage(proposal);
      await awaitState(page, EXECUTE, ["idle"]);
      const coverage = await linesOf(page, tid("independent-coverage"));
      if (!/recomputed|did not read|decoded by one implementation/.test(coverage))
        throw new Error(`the page shows no coverage line for the chunk: ${coverage.slice(0, 400)}`);
      if ((await faucetRequests(page)) !== 0)
        throw new Error("the page asked the faucet before anything was typed");
      const payeeBefore = await nativeBalance(payees.smart.publicKey());
      const asked = /\b([0-9a-f]{8,12})\b/.exec(await page.text(EXECUTE))?.[1];
      if (!asked || !proposal.startsWith(asked))
        throw new Error("the execute section does not print the short id it asks for");
      const noteText = await page.text(tid("execute-page-key-note"));
      if (!/approvals, not the key, authorize/.test(noteText) || !/never a signer/.test(noteText))
        throw new Error(`the page does not say what the key is: ${noteText}`);
      const keyButton = `${EXECUTE} ${tid("execute-page-key")}`;
      if (
        await page.evaluate<boolean>(
          `document.querySelector(${json(keyButton)})?.disabled === false`,
        )
      )
        throw new Error("the page-key button is enabled before the id is typed");
      await confirmTyped(page, EXECUTE, asked, []);
      await page.waitEnabled(keyButton, 10_000);
      if ((await faucetRequests(page)) !== 0)
        throw new Error("the page asked the faucet before the button was pressed");
      await page.click(keyButton);
      noteFaucetCall();
      await awaitState(page, EXECUTE, ["done"], 300_000);
      const said = await wordsOf(page, tid("execute-result"));
      const asks = faucetRequests(page);
      if (asks !== 1) throw new Error(`the faucet was asked ${asks} times, not once`);
      for (let i = 0; i < 30 && !/landed|executed/.test(await linesOf(page, tid("chunks"))); i++)
        await sleep(2000);
      const chunks = await linesOf(page, tid("chunks"));
      const hash = /\b[0-9a-f]{64}\b/.exec(chunks)?.[0];
      if (!hash) throw new Error(`no landed chunk with a hash: ${chunks}; the page said: ${said}`);
      await allOnChain([hash]);
      const got = (await nativeBalance(payees.smart.publicKey())) - payeeBefore;
      if (got !== XLM) throw new Error(`the payee received ${got} stroops, not 1 XLM`);
      if ((await client().fetch(proposal)).proposal.status !== "executed")
        throw new Error("the pool does not say executed");
      const kept = await assertPayingKeysNotStored(page, 1);
      if (page.problems.length > 0) throw new Error(page.problems.slice(0, 5).join(" | "));
      return `blocked: "${blocked.slice(0, 90)}"; approved with the box ticked; coverage: "${coverage.split("\n")[0]?.slice(0, 160)}"; executed with a page key (${explorer(hash)}), one faucet request, ${kept}`;
    },
  );

  /** A fresh payout of 1 XLM to the smart payee, approved by two command line keys: ready to execute. */
  const readyProposal = async (label: string): Promise<string> => {
    const treasury = need(smartTreasury, "the smart treasury");
    const bob = as("bob");
    const carol = as("carol");
    const proposed = await run(
      [
        "propose",
        "smart",
        ...where,
        "--treasury",
        treasury,
        "--rule",
        String(need(payoutRule, "the payout rule")),
        "--payee",
        `${payees.smart.publicKey()}:1`,
        "--label",
        label,
        ...bob.args,
        "--yes",
      ],
      bob.stdin,
    );
    const id = proposed.id as string;
    await run(["approve", id, ...where, ...bob.args, "--yes"], bob.stdin);
    const ready = await run(["approve", id, ...where, ...carol.args, "--yes"], carol.stdin);
    if (ready.status !== "ready") throw new Error(`status ${ready.status} after two approvals`);
    return id;
  };

  const sentKey = (proposal: string): string => `motion-carried-sent:testnet:${proposal}`;
  const sendRequests = (t: Tab): number =>
    t.requests.filter((r) => r.method === "POST" && /"method":\s*"sendTransaction"/.test(r.body))
      .length;

  /** In an execute section opened afresh: type the id, prepare the transaction and have the funder sign it. */
  const prepareAndSign = async (t: Tab, proposal: string): Promise<string> => {
    await awaitState(t, EXECUTE, ["idle"]);
    await t.fill(`${EXECUTE} input[name="executor"]`, funder.publicKey());
    const asked = /\b([0-9a-f]{8,12})\b/.exec(await t.text(EXECUTE))?.[1];
    if (!asked || !proposal.startsWith(asked)) throw new Error("no short id is asked for");
    await confirmTyped(t, EXECUTE, asked, []);
    const prepare = `${EXECUTE} ${tid("execute-paste")}`;
    await t.waitEnabled(prepare, 10_000);
    await t.click(prepare);
    const exported = await t.waitFor<string>(
      `document.querySelector(${json(`${EXECUTE} ${tid("paste-export")}`)})?.value || false`,
      "the transaction to sign",
    );
    await t.fill(
      `${EXECUTE} textarea[name="paste-signed"]`,
      signedExport(exported, network.passphrase, funder),
    );
    return `${EXECUTE} ${tid("paste-submit")}`;
  };

  await step(
    "a tab closed right after its transaction left does not make a second payment: a note of the sent transaction was kept in the browser, the payee gains exactly 1 XLM, the pool says executed, and the page opened again sends no transaction and asks the faucet for nothing",
    async () => {
      const proposal = await readyProposal("tab closed during execution");
      const before = await nativeBalance(payees.smart.publicKey());
      const b = need(browser, "the browser");
      const first = await b.newTab();
      await first.goto(`${origin}/proposal/${proposal}`);
      await first.waitReady();
      const submit = await prepareAndSign(first, proposal);
      await first.waitEnabled(submit, 10_000);
      await first.click(submit);
      const left = await (async () => {
        const end = Date.now() + 60_000;
        while (Date.now() < end) {
          if (sendRequests(first) > 0) return true;
          await sleep(50);
        }
        return false;
      })();
      if (!left) throw new Error("the page never sent the transaction");
      const noteWritten = await first
        .evaluate<boolean>(`window.localStorage.getItem(${json(sentKey(proposal))}) !== null`)
        .catch(() => false);
      await first.close();
      // Whatever the closed page was doing is over; the transaction is on its way or has landed.
      const second = await b.newTab();
      await second.goto(`${origin}/proposal/${proposal}`);
      await second.waitReady();
      const section = await second.waitFor<string>(
        `(() => { const s = document.querySelector(${json(EXECUTE)})?.dataset.state; return s && s !== 'working' ? s : false; })()`,
        "the execute section to load",
        90_000,
      );
      let said = "";
      let seen = false;
      if (section === "idle") {
        // Whatever the page says while it runs is kept, because it is replaced when the proposal is read again.
        await second.evaluate(
          `(() => {
            window.__said = new Set();
            const take = () => {
              for (const id of ['execute-notes', 'execute-result']) {
                const e = document.querySelector('[data-testid="' + id + '"]');
                if (e && e.textContent) window.__said.add(e.textContent);
              }
            };
            new MutationObserver(take).observe(document.body, { subtree: true, childList: true, characterData: true });
          })()`,
        );
        const asked = /\b([0-9a-f]{8,12})\b/.exec(await second.text(EXECUTE))?.[1];
        if (!asked || !proposal.startsWith(asked)) throw new Error("no short id is asked for");
        await confirmTyped(second, EXECUTE, asked, []);
        const keyButton = `${EXECUTE} ${tid("execute-page-key")}`;
        for (let attempt = 0; attempt < 12 && !seen; attempt++) {
          await second.waitEnabled(keyButton, 20_000);
          await second.click(keyButton);
          await second.waitFor<string>(
            `(() => { const s = document.querySelector(${json(EXECUTE)})?.dataset.state; return s === 'done' || s === 'error' || s === 'unavailable' ? s : false; })()`,
            "the reopened page to settle or stop",
            120_000,
          );
          said = (await second.evaluate<string[]>("[...(window.__said ?? [])]"))
            .join(" ")
            .replace(/\s+/g, " ");
          seen = /Earlier transaction for chunk 1 \([0-9a-f]{64}\)/.test(said);
          if (!seen) {
            // The earlier transaction may not have landed yet: the page must then send nothing and say so.
            if (
              !/may still land|Nothing was sent/.test(said) &&
              (await second.state(EXECUTE)) !== "unavailable"
            )
              throw new Error(
                `the reopened page neither settled the earlier transaction nor waited for it: ${said.slice(0, 400)}`,
              );
            if ((await second.state(EXECUTE)) === "unavailable") break;
            await sleep(6000);
          }
        }
        if (faucetRequests(second) > 0)
          throw new Error("the reopened page asked the faucet although nothing was left to send");
      } else said = await second.text(EXECUTE);
      // Give the first transaction its time to land and the pool to be told.
      let status = "";
      for (let i = 0; i < 60; i++) {
        status = (await client().fetch(proposal)).proposal.status;
        if (status === "executed") break;
        await sleep(3000);
      }
      if (status !== "executed")
        throw new Error(
          `the pool says ${status} after the page was reopened; it said: ${said.slice(0, 300)}`,
        );
      const got = (await nativeBalance(payees.smart.publicKey())) - before;
      if (got !== XLM) throw new Error(`the payee received ${got} stroops, not 1 XLM`);
      if (sendRequests(second) > 0) throw new Error("the reopened page sent a transaction");
      const how = seen
        ? "settled the earlier transaction from the chain before sending anything"
        : "was not seen settling it (the pool had already recorded the payment from the chain, and the page said every chunk had run)";
      return `the first tab was closed once its transaction had left (a note was kept: ${noteWritten}); the reopened page ${how}: "${said.replace(/\s+/g, " ").slice(0, 200)}"; it sent no transaction and asked the faucet for nothing; the pool says executed and the payee gained exactly 1 XLM`;
    },
  );

  await step(
    "two tabs executing the same proposal pay a chunk once: the payee gains exactly 1 XLM and the tab that was too late is told in words that the payment is already made or settling",
    async () => {
      const proposal = await readyProposal("two tabs at once");
      const before = await nativeBalance(payees.smart.publicKey());
      const b = need(browser, "the browser");
      const one = await b.newTab();
      const two = await b.newTab();
      const submits: string[] = [];
      for (const t of [one, two]) {
        await t.goto(`${origin}/proposal/${proposal}`);
        await t.waitReady();
        submits.push(await prepareAndSign(t, proposal));
      }
      await one.click(submits[0] ?? "");
      await two.click(submits[1] ?? "");
      const ends = async (t: Tab): Promise<string> =>
        t.waitFor<string>(
          `(() => { const s = document.querySelector(${json(EXECUTE)})?.dataset.state; return s === 'done' || s === 'error' || s === 'unavailable' ? s : false; })()`,
          "the execute section to end",
          300_000,
        );
      const states = [await ends(one), await ends(two)];
      const words = [await one.text(EXECUTE), await two.text(EXECUTE)].map((w) =>
        w.replace(/\s+/g, " "),
      );
      let status = "";
      for (let i = 0; i < 40; i++) {
        status = (await client().fetch(proposal)).proposal.status;
        if (status === "executed") break;
        await sleep(3000);
      }
      if (status !== "executed") throw new Error(`the pool says ${status}`);
      const got = (await nativeBalance(payees.smart.publicKey())) - before;
      if (got !== XLM)
        throw new Error(
          `the payee received ${got} stroops, not 1 XLM (${words.join(" | ").slice(0, 400)})`,
        );
      const late = states.findIndex((s) => s !== "done");
      const told =
        late >= 0 ? words[late] : words.find((w) => /already|settled|still land|has run/i.test(w));
      if (
        !told ||
        !/already|settled|still land|has run|landed|executed|nothing was sent|sequence|duplicate/i.test(
          told,
        )
      )
        throw new Error(
          `neither tab says the payment was made once: ${words.join(" | ").slice(0, 600)}`,
        );
      return `tab one ended ${states[0]}, tab two ${states[1]}; the payee gained exactly 1 XLM, the pool says executed; the other tab said: "${told.slice(0, 200)}"`;
    },
  );

  // ---------------------------------------------------------------- rent, audit pack and drill pages

  /** The page's plan screen and its code, after the plan button of `kind` was pressed. */
  async function rentPlan(
    t: Tab,
    kind: "extend" | "restore",
  ): Promise<{ text: string; code: string }> {
    await t.waitEnabled(tid(`rent-plan-${kind}`), 30_000);
    await t.click(tid(`rent-plan-${kind}`));
    await t.waitForOrRetry<boolean>(
      `!!document.querySelector(${json(tid("rent-plan"))}) || (document.querySelector(${json(tid("rent-message"))})?.textContent ?? '').length > 0`,
      "the rent page to show the plan",
      120_000,
    );
    if (!(await t.waitForSelector(tid("rent-plan"), 1000)))
      throw new Error(`no plan: ${await t.text(tid("rent-message")).catch(() => "")}`);
    const planText = await t.text(tid("rent-plan-text"));
    const code = /plan code ([0-9a-f]+)/.exec(planText)?.[1];
    if (!code) throw new Error(`the plan shows no code: ${planText.slice(0, 300)}`);
    const sentence = await t.text(tid("rent-confirm-sentence"));
    if (!sentence.includes(code) || !/XLM/.test(sentence) || !/faucet/.test(sentence))
      throw new Error(`the confirmation does not name the price and the key: ${sentence}`);
    return { text: planText, code };
  }

  /** Type the code, press the send button and wait for the page's result; returns its text. */
  async function rentSend(t: Tab, code: string): Promise<string> {
    await t.fill(tid("rent-code"), code);
    await t.waitEnabled(tid("rent-send"), 10_000);
    noteFaucetCall();
    await t.click(tid("rent-send"));
    const ended = await t.waitFor<string>(
      `(() => {
        if (document.querySelector(${json(tid("rent-done"))})) return 'done';
        const m = document.querySelector(${json(tid("rent-message"))});
        return m && (m.textContent ?? '').length > 0 && document.querySelector('main')?.dataset.state === 'ready' ? 'message' : false;
      })()`,
      "the rent page to finish",
      240_000,
    );
    if (ended !== "done")
      throw new Error(`the page did not finish: ${await t.text(tid("rent-message"))}`);
    return t.text(tid("rent-done-text"));
  }

  const PROBE = "CBZLXMAZXDSM2QVECPQH5RS7OGAPZHVC4BV27LUXNRPWT5AGFIXRVPED";
  const RESTORE_CLAIM =
    "the archived probe account is restored from the app's rent page with a key made in the page after the typed code, and the chain then shows its instance live";
  const probeBefore = await readRentSubject(server, network, PROBE);
  if (!probeBefore.entries.some((e) => e.state === "archived")) {
    skip(
      RESTORE_CLAIM,
      `no entry of ${PROBE} is archived now (it was restored by an earlier run): there is nothing to restore`,
    );
  } else {
    await step(RESTORE_CLAIM, async () => {
      const t = await open(`/rent/${PROBE}`);
      await t.waitReady("main[data-state]", 120_000);
      const health = await t.text(tid("rent-health"));
      if (!/archived/i.test(health))
        throw new Error(`the page does not say it is archived: ${health.slice(0, 300)}`);
      const plan = await rentPlan(t, "restore");
      if (!/Archived entries to restore \(\d+\)/.test(plan.text) || !/Price: /.test(plan.text))
        throw new Error(`the restore plan lacks its entries or price: ${plan.text.slice(0, 400)}`);
      const done = await rentSend(t, plan.code);
      const hash = /transactions?\/([0-9a-f]{64})|tx\/([0-9a-f]{64})/.exec(done);
      const hashes = [...done.matchAll(/tx\/([0-9a-f]{64})/g)].map((m) => m[1]);
      const fee = /network charged ([0-9.]+ XLM)/.exec(done)?.[1];
      if (hashes.length === 0 || !fee)
        throw new Error(`the page's result lacks a hash or a fee: ${done}`);
      void hash;
      const after = await readRentSubject(server, network, PROBE);
      const stillArchived = after.entries.filter((e) => e.state === "archived");
      const instance = after.entries.find(
        (e) => e.kind === "contract-instance" && e.address === PROBE,
      );
      if (!instance || instance.state === "archived" || instance.liveUntil === undefined)
        throw new Error(
          `the chain does not show the instance live: ${after.entries.map((e) => `${e.label} ${e.state}`).join(", ")}`,
        );
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return `restored through the page: ${explorer(hashes[0] as string)}, fee ${fee}; the chain shows the instance live until ledger ${instance.liveUntil} (${instance.daysLeft?.toFixed(1)} days); ${stillArchived.length} entries still archived`;
    });
  }

  await step(
    "the treasury's entries are extended from the app's rent page to a horizon the person typed, the plan shows the price first, and the chain shows each entry below it now reaches it",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const HORIZON = 100;
      const before = await readRentSubject(server, network, treasury);
      const below = before.entries.filter(
        (e) => e.daysLeft !== undefined && e.daysLeft < HORIZON - 1,
      );
      if (below.length === 0)
        throw new Error(
          "every entry of the treasury already reaches the horizon: nothing to extend",
        );
      const t = await open(`/rent/${treasury}`);
      await t.waitReady("main[data-state]", 120_000);
      await t.fill(tid("rent-days"), String(HORIZON));
      const plan = await rentPlan(t, "extend");
      const named = /Entries to extend \((\d+)\)/.exec(plan.text)?.[1];
      if (Number(named) !== below.length || !new RegExp(`to ${HORIZON} days`).test(plan.text))
        throw new Error(
          `the plan names ${named} entries to ${HORIZON} days, the chain has ${below.length} below it: ${plan.text.slice(0, 500)}`,
        );
      const done = await rentSend(t, plan.code);
      const hashes = [...done.matchAll(/tx\/([0-9a-f]{64})/g)].map((m) => m[1]);
      const fee = /network charged ([0-9.]+ XLM)/.exec(done)?.[1];
      if (hashes.length === 0 || !fee)
        throw new Error(`the page's result lacks a hash or a fee: ${done}`);
      const after = await readRentSubject(server, network, treasury);
      const short = below.filter((b) => {
        const n = after.entries.find((e) => e.keyXdr === b.keyXdr);
        return n?.daysLeft === undefined || n.daysLeft < HORIZON - 1;
      });
      if (short.length > 0)
        throw new Error(
          `${short.length} entries still end before ${HORIZON} days: ${short.map((e) => e.label).join(", ")}`,
        );
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return `${below.length} entries (${Math.min(...below.map((e) => e.daysLeft as number)).toFixed(1)} days at least before) now reach ${HORIZON} days on the chain; ${explorer(hashes[0] as string)}, fee ${fee}`;
    },
  );

  await step(
    "an audit pack is made on the treasury page and downloaded, and `carried audit verify` finds its digest right and no check failed",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const t = await open(`/treasury/${treasury}`);
      await t.waitReady("main[data-state]", 180_000);
      await t.waitForSelector(tid("audit-pack-make"), 120_000);
      await t.click(tid("audit-pack-make"));
      const made = await t.waitForOrRetry<boolean>(
        `!!document.querySelector(${json(tid("audit-pack-done"))}) || !!document.querySelector('[data-testid="audit-pack"] [role="alert"]')`,
        "the page to make the audit pack",
        180_000,
      );
      if (!made || !(await t.waitForSelector(tid("audit-pack-done"), 1000)))
        throw new Error(await t.text(tid("audit-pack")));
      const summary = await t.text(tid("audit-pack-done"));
      const digest = /digest is ([0-9a-f]{64})/.exec(summary)?.[1];
      if (!digest) throw new Error(`the page shows no digest: ${summary}`);
      const folder = scratch.path("pack-downloads");
      mkdirSync(folder, { recursive: true });
      await need(browser, "the browser").cdp.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: folder,
      });
      await t.click(tid("audit-pack-download"));
      let saved: string | undefined;
      for (let i = 0; i < 50 && !saved; i++) {
        await sleep(200);
        saved = readdirSync(folder).find((f) => f.endsWith(".json"));
      }
      if (!saved) throw new Error("no file was saved");
      const file = join(folder, saved);
      const pack = JSON.parse(readFileSync(file, "utf8")) as { digest: string };
      if (pack.digest !== digest)
        throw new Error("the file's digest is not the one the page showed");
      const checked = await run(["audit", "verify", file, ...where]);
      const checks = checked.checks as { id: string; status: string; text: string }[];
      const failed = checks.filter((c) => c.status === "failed");
      const held = checks.filter((c) => c.status === "holds");
      if (failed.length > 0 || held.length === 0)
        throw new Error(JSON.stringify(checks).slice(0, 800));
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return `${summary.replace(/\s+/g, " ").slice(0, 200)} The command line: ${held.length} checks hold, ${checks.length - held.length} cannot be checked, none failed (the reverse, a pack of the command line checked on the verify page, is the attestation claim above)`;
    },
  );

  await step(
    "the drill runs on the treasury page for a key marked lost and for every key in turn, and says what the command line's drill says for the same treasury",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const t = await open(`/treasury/${treasury}`);
      await t.waitReady("main[data-state]", 180_000);
      await t.waitFor<boolean>(
        `document.querySelector(${json(tid("drill"))})?.dataset.state === 'idle'`,
        "the drill to list the signers",
        90_000,
      );
      const signers = await t.evaluate<{ id: string; label: string }[]>(
        `[...document.querySelectorAll(${json(tid("drill-lost"))})].map((e) => ({ id: e.dataset.id, label: e.dataset.label }))`,
      );
      if (signers.length < 2) throw new Error(`the drill lists ${signers.length} signers`);
      const lost = signers[0] as { id: string; label: string };
      await t.evaluate(`document.querySelector(${json(tid("drill-lost"))}).click()`);
      await t.click(tid("drill-run"));
      await t.waitForOrRetry<boolean>(
        `!!document.querySelector(${json(tid("drill-answer"))}) || !!document.querySelector(${json(tid("drill-error"))})`,
        "the drill to answer",
        90_000,
      );
      if (!(await t.waitForSelector(tid("drill-answer"), 1000)))
        throw new Error(await t.text(tid("drill-error")));
      const pageText = await t.text(tid("drill-result"));
      const pageRecovery = await t.evaluate<string>(
        `document.querySelector(${json(tid("drill-answer"))}).dataset.recovery`,
      );
      await t.click(tid("drill-each"));
      await t.waitFor<boolean>(
        `document.querySelector(${json(tid("drill-answer"))})?.dataset.recovery === 'each'`,
        "the each-key drill to answer",
        90_000,
      );
      const eachText = await t.text(tid("drill-result"));
      // The same treasury through the command line.
      const cli = await carried(["drill", treasury, "--lose", lost.id, ...where], { env: cliEnv });
      const cliJson = await run(["drill", treasury, "--lose", lost.id, "--json", ...where]);
      const cliEach = await carried(["drill", treasury, "--each", ...where], { env: cliEnv });
      const cliEachJson = await run(["drill", treasury, "--each", "--json", ...where]);
      if (cli.code !== 0 || cliEach.code !== 0) throw new Error(text(cli) + text(cliEach));
      const possible = (cliJson.recovery as { possible: boolean }).possible;
      if ((pageRecovery === "possible") !== possible)
        throw new Error(
          `the page says recovery is ${pageRecovery}, the command line says ${possible}`,
        );
      // Names differ (the page names the passkey it registered, the command line its keystore); the ids do not.
      const names = new Map<string, string[]>();
      for (const s of signers) names.set(s.id, [s.label]);
      for (const row of (cliEachJson.rows as { id: string; label: string }[]) ?? [])
        names.set(row.id, [...(names.get(row.id) ?? []), row.label]);
      for (const l of (cliJson.lost as { id?: string; label: string }[]) ?? [])
        if (l.id) names.set(l.id, [...(names.get(l.id) ?? []), l.label]);
      const normal = (raw: string): string => {
        let out = raw.replace(/\s+$/g, "");
        const pairs = [...names.entries()].flatMap(([id, labels]) =>
          labels.map((label) => [label, `<${id.slice(-8)}>`] as const),
        );
        for (const [label, id] of pairs.sort((a, b) => b[0].length - a[0].length))
          out = out.split(label).join(id);
        return out;
      };
      if (normal(pageText) !== normal(cli.stdout))
        throw new Error(
          `the page's drill differs from the command line's:\n--- page\n${normal(pageText).slice(0, 900)}\n--- command line\n${normal(cli.stdout).slice(0, 900)}`,
        );
      if (normal(eachText) !== normal(cliEach.stdout))
        throw new Error(
          `the page's each-key drill differs from the command line's:\n--- page\n${normal(eachText).slice(0, 900)}\n--- command line\n${normal(cliEach.stdout).slice(0, 900)}`,
        );
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return `losing ${lost.label}: recovery ${pageRecovery}, the page and the command line print the same ${pageText.split("\n").length} lines; every key in turn: the same ${eachText.split("\n").length} lines`;
    },
  );

  /** The verify page's answer to a pack file, once it has finished. */
  const verifyOnPage = async (
    file: string,
  ): Promise<{ text: string; attest: boolean; attestOff: boolean }> => {
    const t = await open("/verify");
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
      attestOff: await t.evaluate<boolean>(
        `document.querySelector(${json(tid("attest-off"))})?.disabled === true`,
      ),
    };
  };

  await step(
    "a pack with one payee changed and its digest recomputed is refused by the verify page and by `carried audit verify`, each naming the differing counterparty, while the unchanged pack holds on both",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const honest = scratch.path("honest-audit.json");
      await run(["audit", "pack", treasury, ...where, "--out", honest]);
      const pack = JSON.parse(readFileSync(honest, "utf8")) as {
        statement: { assets: { lines: { movement: Record<string, unknown> }[] }[] };
        provenance: never;
        proposals: never;
        createdAt: string;
      };
      const stranger = Keypair.random().publicKey();
      let changed = 0;
      for (const a of pack.statement.assets)
        for (const l of a.lines)
          if (l.movement.kind === "transfer" && BigInt(String(l.movement.delta)) < 0n) {
            l.movement.counterparty = stranger;
            changed++;
          }
      if (changed === 0) throw new Error("the treasury has no payment to change the payee of");
      const forged = buildAuditPack({
        statement: pack.statement as never,
        provenance: pack.provenance,
        proposals: pack.proposals,
        createdAt: pack.createdAt as never,
      });
      const tampered = scratch.path("tampered-audit.json");
      writeFileSync(tampered, JSON.stringify(forged));
      const cli = await carried(["audit", "verify", tampered, "--json", ...where], {
        env: cliEnv,
      });
      const cliChecks = (
        JSON.parse(cli.stdout) as { checks: { id: string; status: string; text: string }[] }
      ).checks;
      const cliFailed = cliChecks.find((c) => c.id === "movements" && c.status === "failed");
      if (cli.code !== 1 || !cliFailed || !cliFailed.text.includes(stranger))
        throw new Error(`exit ${cli.code}: ${cli.stdout.slice(0, 700)}`);
      const page = await verifyOnPage(tampered);
      if (!/FAILED/.test(page.text) || !page.text.includes(stranger) || page.attest)
        throw new Error(
          `the verify page said: ${page.text.slice(0, 700)} (attest offered: ${page.attest})`,
        );
      const unchanged = await verifyOnPage(honest);
      if (/FAILED/.test(unchanged.text) || !/HOLDS/.test(unchanged.text))
        throw new Error(`the verify page refused the honest pack: ${unchanged.text.slice(0, 700)}`);
      const unchangedCli = await carried(["audit", "verify", honest, "--json", ...where], {
        env: cliEnv,
      });
      if (unchangedCli.code !== 0) throw new Error(unchangedCli.stdout.slice(0, 500));
      return `changed ${changed} payee line(s); the command line exited ${cli.code}: ${cliFailed.text.slice(0, 160)}; the page: ${page.text.replace(/\s+/g, " ").slice(0, 200)}`;
    },
  );

  await step(
    "a drill answer is dropped as soon as its question changes: after the drill answered for one lost key, ticking another key removes the old answer and its recovery commands until the drill is run again",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const t = await open(`/treasury/${treasury}`);
      await t.waitReady("main[data-state]", 180_000);
      await t.waitFor<boolean>(
        `document.querySelector(${json(tid("drill"))})?.dataset.state === 'idle'`,
        "the drill to list the signers",
        90_000,
      );
      const boxes = await t.evaluate<number>(
        `document.querySelectorAll(${json(tid("drill-lost"))}).length`,
      );
      if (boxes < 2) throw new Error(`the drill lists ${boxes} signers`);
      await t.evaluate(`document.querySelectorAll(${json(tid("drill-lost"))})[0].click()`);
      await t.click(tid("drill-run"));
      await t.waitForOrRetry<boolean>(
        `!!document.querySelector(${json(tid("drill-answer"))}) || !!document.querySelector(${json(tid("drill-error"))})`,
        "the drill to answer",
        90_000,
      );
      if (!(await t.waitForSelector(tid("drill-answer"), 1000)))
        throw new Error(await t.text(tid("drill-error")));
      await t.evaluate(`document.querySelectorAll(${json(tid("drill-lost"))})[1].click()`);
      const stale = await t.waitFor<boolean>(
        `!document.querySelector(${json(tid("drill-answer"))})`,
        "the old answer to go when another key is ticked",
        10_000,
      );
      if (!stale) throw new Error("the old drill answer stays after the question changed");
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return "the answer for the first lost key was on the page; ticking a second key removed it";
    },
  );

  await step(
    "the reference treasury's committed audit pack is checked on the verify page and holds, and the control that attests it is off with the reason that its passkeys were discarded, while a pack of any other treasury offers the attestation",
    async () => {
      const file = repoPath("packages", "web", "public", "reference", "audit-pack.json");
      const page = await verifyOnPage(file);
      if (/FAILED/.test(page.text))
        throw new Error(`the page refused the reference pack: ${page.text.slice(0, 700)}`);
      if (!page.attest)
        throw new Error(`the page shows no attestation section: ${page.text.slice(0, 500)}`);
      if (!page.attestOff) throw new Error("the attest control is not off for the reference pack");
      return `the reference pack: ${page.text.replace(/\s+/g, " ").slice(0, 200)}; the attest control is off`;
    },
  );
  await step(
    "the treasury page's authority section says what the payout limit of 10 XLM has already spent this period and what is left, the same figures the policy reports on the chain, and the page is usable within its time budget",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const rule = need(payoutRule, "the payout rule");
      const started = Date.now();
      const t = await open(`/treasury/${treasury}`);
      await t.waitReady("main[data-state]", 180_000);
      const usable = (Date.now() - started) / 1000;
      const shown = await t.waitFor<boolean>(
        `/spent this period|could not be read just now/.test(document.querySelector(${json(tid("authority"))})?.textContent ?? '')`,
        "the authority section to say what the limit has spent",
        60_000,
      );
      const words = (await t.text(tid("authority"))).replace(/\s+/g, " ");
      if (!shown)
        throw new Error(`the section never says what the limit spent: ${words.slice(0, 500)}`);
      const said = /10 XLM per about [^:]+: ([\d.]+) spent this period, ([\d.]+) left/.exec(words);
      if (!said) throw new Error(`the limit line is not there: ${words.slice(0, 600)}`);
      const state = await readSmartState(
        server,
        network,
        treasury,
        TESTNET_READ_SOURCE,
        TESTNET_POLICIES,
        {},
      );
      const room = state.headroom?.[rule];
      if (!room) throw new Error("the chain reports no headroom for the payout rule");
      const spent = formatUnits(room.spent, { decimals: 7 });
      const left = formatUnits(room.remaining < 0n ? 0n : room.remaining, { decimals: 7 });
      if (said[1] !== spent || said[2] !== left)
        throw new Error(
          `the page says ${said[1]} spent and ${said[2]} left, the chain ${spent} and ${left}`,
        );
      if (room.spent === 0n)
        throw new Error("the walk paid out, yet the policy reports nothing spent");
      if (/not part of the map|as set, not what is spent/.test(words))
        throw new Error("the old caveat is still on the page");
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return `page usable in ${usable.toFixed(1)} s; "${said[0]}" equals the policy's own figures (${spent} spent, ${left} left, as of ledger ${room.ledger})`;
    },
  );

  // ---------------------------------------------------------------- the send cases a stranger could not walk

  const isSend = (r: { method: string; body: string }): boolean =>
    r.method === "POST" && /"method":\s*"sendTransaction"/.test(r.body);

  /** Wait until the page's transaction has left it. */
  const untilSent = async (t: Tab): Promise<void> => {
    const end = Date.now() + 60_000;
    while (Date.now() < end) {
      if (t.requests.some(isSend)) return;
      await sleep(30);
    }
    throw new Error("the page never sent the transaction");
  };

  /**
   * A page opened on a proposal whose transaction an earlier page sent: what it says once it has
   * settled the earlier transaction (pressing the page key button lets it look and, if the earlier
   * one is gone, send; the earlier one is on the chain, so it must not).
   */
  const laterPageSays = async (t: Tab): Promise<string> => {
    await t.waitReady();
    const section = await t.waitFor<string>(
      `(() => { const s = document.querySelector(${json(EXECUTE)})?.dataset.state; return s && s !== 'working' ? s : false; })()`,
      "the execute section to load",
      90_000,
    );
    if (section !== "idle") return (await t.text(EXECUTE)).replace(/\s+/g, " ");
    await t.evaluate(
      `(() => {
        window.__said = new Set();
        const take = () => {
          for (const id of ['execute-notes', 'execute-result']) {
            const e = document.querySelector('[data-testid="' + id + '"]');
            if (e && e.textContent) window.__said.add(e.textContent);
          }
        };
        new MutationObserver(take).observe(document.body, { subtree: true, childList: true, characterData: true });
      })()`,
    );
    const asked = /\b([0-9a-f]{8,12})\b/.exec(await t.text(EXECUTE))?.[1];
    if (!asked) throw new Error("no short id is asked for");
    await confirmTyped(t, EXECUTE, asked, []);
    const keyButton = `${EXECUTE} ${tid("execute-page-key")}`;
    let said = "";
    for (let attempt = 0; attempt < 12; attempt++) {
      await t.waitEnabled(keyButton, 20_000);
      await t.click(keyButton);
      await t.waitFor<string>(
        `(() => { const s = document.querySelector(${json(EXECUTE)})?.dataset.state; return s === 'done' || s === 'error' || s === 'unavailable' ? s : false; })()`,
        "the later page to settle or stop",
        120_000,
      );
      said = (await t.evaluate<string[]>("[...(window.__said ?? [])]"))
        .join(" ")
        .replace(/\s+/g, " ");
      if (/Earlier transaction for chunk 1 \([0-9a-f]{64}\)/.test(said)) break;
      if ((await t.state(EXECUTE)) === "unavailable") break;
      await sleep(6000);
    }
    return said || (await t.text(EXECUTE)).replace(/\s+/g, " ");
  };

  /** The pool's status once the first transaction has landed, and the payee's gain. */
  const landed = async (proposal: string, before: bigint): Promise<bigint> => {
    let status = "";
    for (let i = 0; i < 60; i++) {
      status = (await client().fetch(proposal)).proposal.status;
      if (status === "executed") break;
      await sleep(3000);
    }
    if (status !== "executed") throw new Error(`the pool says ${status} and not executed`);
    return (await nativeBalance(payees.smart.publicKey())) - before;
  };

  await step(
    "a reload right after the transaction left, before its result, makes no second payment: the payee gains exactly 1 XLM, the pool says executed, the reloaded page sends nothing and says what happened",
    async () => {
      const proposal = await readyProposal("reload during execution");
      const before = await nativeBalance(payees.smart.publicKey());
      const t = await need(browser, "the browser").newTab();
      await t.goto(`${origin}/proposal/${proposal}`);
      await t.waitReady();
      const submit = await prepareAndSign(t, proposal);
      await t.waitEnabled(submit, 10_000);
      await t.click(submit);
      await untilSent(t);
      const noteWritten = await t
        .evaluate<boolean>(`window.localStorage.getItem(${json(sentKey(proposal))}) !== null`)
        .catch(() => false);
      // A reload while a send runs gets the browser's own leave prompt; a person who reloads says yes.
      t.refuseDialogs = false;
      await t.goto(`${origin}/proposal/${proposal}`);
      const mark = t.requests.length;
      const said = await laterPageSays(t);
      const gained = await landed(proposal, before);
      if (gained !== XLM) throw new Error(`the payee received ${gained} stroops, not 1 XLM`);
      const again = t.requests.slice(mark).filter(isSend).length;
      if (again > 0) throw new Error(`the reloaded page sent ${again} transaction(s)`);
      if (faucetRequests(t) > 0) throw new Error("the reloaded page asked the faucet");
      if (
        !/Earlier transaction|already|has run|executed|may still land|Nothing was sent|no chunk/i.test(
          said,
        )
      )
        throw new Error(`the reloaded page does not say what happened: ${said.slice(0, 400)}`);
      return `reloaded once the transaction had left (a note was kept: ${noteWritten}, the browser's leave prompt asked ${t.dialogs.length} time(s)); the payee gained exactly 1 XLM, the pool says executed, the reloaded page sent no transaction and said: "${said.slice(0, 200)}"`;
    },
  );

  await step(
    "pressing Back while a send runs asks first and a no keeps the page and its address, a yes leaves the page and the send still lands once: the payee gains exactly 1 XLM, one transaction was sent, and the page opened again says what happened",
    async () => {
      const proposal = await readyProposal("back during execution");
      const treasury = need(smartTreasury, "the smart treasury");
      const before = await nativeBalance(payees.smart.publicKey());
      const t = await need(browser, "the browser").newTab();
      // The app's own navigation, so Back has an entry of the app to return to.
      await t.goto(`${origin}/treasury/${treasury}`);
      await t.waitReady("main[data-state]", 180_000);
      await t.evaluate(
        `(() => { window.history.pushState(null, '', ${json(`/proposal/${proposal}`)}); window.dispatchEvent(new PopStateEvent('popstate')); })()`,
      );
      await t.waitReady();
      const submit = await prepareAndSign(t, proposal);
      await t.waitEnabled(submit, 10_000);
      await t.click(submit);
      await untilSent(t);
      // First Back: answered no. The page asks, stays, and its address is put back.
      t.refuseDialogs = true;
      await t.evaluate("window.history.back()");
      await sleep(1500);
      const path = await t.evaluate<string>("window.location.pathname");
      if (t.dialogs.length === 0) throw new Error("Back during a send did not ask");
      if (!/prepared or sent from this page/.test(t.dialogs[0] ?? ""))
        throw new Error(`the question does not say what is running: ${t.dialogs[0]}`);
      if (path !== `/proposal/${proposal}`) throw new Error(`a no left the address at ${path}`);
      const working = await t.state(EXECUTE);
      // Second Back: answered yes. The page is left while the send is still running (if it already ended, Back does not ask).
      t.refuseDialogs = false;
      await t.evaluate("window.history.back()");
      await sleep(1500);
      const left = await t.evaluate<string>("window.location.pathname");
      if (left !== `/treasury/${treasury}`) throw new Error(`a yes did not leave: ${left}`);
      const gained = await landed(proposal, before);
      if (gained !== XLM) throw new Error(`the payee received ${gained} stroops, not 1 XLM`);
      const bodies = new Set(t.requests.filter(isSend).map((r) => r.body));
      if (bodies.size !== 1) throw new Error(`${bodies.size} different transactions were sent`);
      // Open the proposal again: it says it was paid, and sends nothing.
      const mark = t.requests.length;
      await t.goto(`${origin}/proposal/${proposal}`);
      const said = await laterPageSays(t);
      if (t.requests.slice(mark).some(isSend))
        throw new Error("the page opened again sent a transaction");
      if (
        !/Earlier transaction|already|has run|executed|may still land|Nothing was sent|no chunk/i.test(
          said,
        )
      )
        throw new Error(`the page opened again does not say what happened: ${said.slice(0, 400)}`);
      return `Back asked ${t.dialogs.length} time(s) ("${(t.dialogs[0] ?? "").slice(0, 80)}"), a no kept ${path} (the section was ${working}), a yes left to ${left}; the payee gained exactly 1 XLM from one transaction, the pool says executed, and the page opened again said: "${said.slice(0, 160)}"`;
    },
  );

  await step(
    "the proposal page's status line says what the approval result says without a reload: after the passkey's approval completes a second approval of a payout, the status reads ready on the same open page, the result line says the proposal is ready, and no reload happened between",
    async () => {
      const treasury = need(smartTreasury, "the smart treasury");
      const bob = as("bob");
      const proposed = await run(
        [
          "propose",
          "smart",
          ...where,
          "--treasury",
          treasury,
          "--rule",
          String(need(payoutRule, "the payout rule")),
          "--payee",
          `${payees.smart.publicKey()}:1`,
          "--label",
          "status line",
          ...bob.args,
          "--yes",
        ],
        bob.stdin,
      );
      const proposal = proposed.id as string;
      const first = await run(["approve", proposal, ...where, ...bob.args, "--yes"], bob.stdin);
      if (first.status === "ready") throw new Error("one approval already made it ready");
      const t = await proposalPage(proposal);
      await awaitState(t, APPROVE, ["idle"]);
      const before = (await wordsOf(t, tid("status"))).toLowerCase();
      if (before.includes("ready"))
        throw new Error(`the page says "${before}" before the second approval`);
      await t.evaluate("window.__stay = true");
      await confirmTyped(t, APPROVE, proposal.slice(0, 12), [payees.smart.publicKey()]);
      const button = `${APPROVE} ${tid("approve-passkey")}`;
      await t.waitEnabled(button, 10_000);
      await t.click(button);
      await awaitApproved(t);
      const result = await wordsOf(t, tid("approve-result"));
      const shown = await t.waitFor<string>(
        `(() => { const s = (document.querySelector(${json(tid("status"))})?.textContent ?? '').trim(); return /ready/i.test(s) ? s : false; })()`,
        "the status line to say ready",
        30_000,
      );
      if (!/ready/i.test(result)) throw new Error(`the result line says "${result.slice(0, 120)}"`);
      if (!(await t.evaluate<boolean>("window.__stay === true")))
        throw new Error("the page was reloaded between the approval and the status");
      return `before the second approval the page said "${before}"; after it, on the same open page and with no reload, the result said "${result.slice(0, 80)}" and the status line "${shown}"`;
    },
  );
} finally {
  await browser?.close();
  await app?.close();
}

stopPools();
scratch.remove();
finish(TITLE);
