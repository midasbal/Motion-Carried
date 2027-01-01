import {
  DEFAULT_ALLOWED_ORIGINS,
  HIGH_PRICE_FACTOR,
  measurePriceFactor,
  PoolClient,
  parsePasskeySignerText,
  passkeyFingerprint,
  passkeyOriginsWith,
  readSmartState,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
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
  sleep,
  type Tab,
} from "./browser.js";
import { carried, carriedOk, keystoreAs, LIVE_PASSPHRASE } from "./carried-driver.js";
import { assertPayingKeysNotStored, faucetRequests } from "./key-scan.js";
import { startPool, stopPools } from "./localpool.js";
import { waitApproved, watchCeremonies } from "./passkey-web.js";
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
 * Creating a smart treasury from the web app, in a real headless Chrome with a virtual passkey
 * authenticator, on the test network, against a local pool. From an empty browser: four passkeys are
 * registered on the creation page, a treasury of the four is created on it (the same plan, code and
 * steps as the command line), funded, a payout is proposed on the proposing page, approved with two
 * passkeys on the proposal page and executed, and the payee is paid exactly. Also: a plan whose
 * thresholds could never be reached is refused before anything is spent, and a page closed in the
 * middle of the setup leaves a treasury the check and the books describe as it is.
 *
 * The paying key is made in the page and thrown away; the faucet funds it, so the page and the set
 * ask the faucet directly (counted with the run's faucet calls).
 *
 * Needs a Chrome or Chromium: CHROME_PATH, or the puppeteer cache (see browser.ts). Without one the
 * set is a single SKIP with the reason.
 */
const TITLE = "creating a treasury from the web app";

const chrome = findChrome();
if (!chrome) {
  skip(
    "the web app creates a four-signer treasury from an empty browser, funds it, proposes, approves and pays a payee exactly; refuses a plan that could never be reached; and a page closed mid setup leaves a treasury the check and the books describe truthfully",
    "no Chrome or Chromium binary: set CHROME_PATH to one, or install Chrome for Testing into the puppeteer cache, and run it again",
  );
  finish(TITLE);
}

const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing: an earlier setup failed`);
  return value;
};

const scratch = scratchDir("web-create");
const keys = scratch.path("keys");
const as = keystoreAs(keys);
const appPort = await freePort();
const origin = `http://localhost:${appPort}`;
const pool = await startPool(scratch.dir, {
  env: { POOL_ALLOWED_ORIGINS: [...DEFAULT_ALLOWED_ORIGINS, origin].join(",") },
});
const where = ["--pool", pool.url];
const cliEnv = { MOTION_CARRIED_PASSKEY_ORIGINS: origin };
const run = (args: readonly string[], stdin?: readonly string[]) =>
  carriedOk(args, { env: cliEnv, ...(stdin ? { stdin } : {}) });
const client = (): PoolClient =>
  new PoolClient({ baseUrl: pool.url, chain: false, passkey: passkeyOriginsWith([origin]) });

/** Only the guided route's claim (it makes and funds its own treasury with the page's buttons), or everything but it. */
const guideOnly = process.env.LIVE_ONLY_GUIDE === "1";
const skipGuide = process.env.LIVE_SKIP_GUIDE === "1";
/** The two claims about a creation cut off part way, which cost one faucet request each: left out on request, like the others. */
const skipResume = process.env.LIVE_SKIP_RESUME === "1";
const stepUnlessResume = async (text: string, run: Parameters<typeof step>[1]): Promise<void> => {
  if (!skipResume) return step(text, run);
  skip(
    text,
    "left out of this run on request (LIVE_SKIP_RESUME=1) to stay within the faucet requests of the round: each of the two costs one faucet request",
  );
};
const funder = guideOnly ? Keypair.random() : await funded("standard");
const payee = Keypair.random();
let app: AppServer | undefined;
let browser: Browser | undefined;
let tab: Tab | undefined;
let authenticator: string | undefined;
let treasury: string | undefined;
let signerLines: string[] = [];
/** The account a page left part way when it was reloaded in the middle of its setup. */
let interrupted = "";

/** Say which part of a long claim failed. */
async function at<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    throw new Error(`${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const tid = (name: string): string => `[data-testid="${name}"]`;
const json = JSON.stringify;

async function rulesOf(account: string) {
  return (await readSmartState(server, network, account, TESTNET_READ_SOURCE, TESTNET_POLICIES, {}))
    .rules;
}

const signerCount = (t: Tab): Promise<number> =>
  t.evaluate<number>(
    `document.querySelector(${json(tid("create-signers"))}).value.split('\\n').filter(Boolean).length`,
  );

/** The creation page, with the signers typed in and a limit, the way a person fills it. */
async function openCreate(t: Tab, lines: readonly string[]): Promise<void> {
  await t.goto(`${origin}/create`);
  await t.waitReady();
  await t.waitForSelector(tid("create-signers"));
  await t.fill(tid("create-signers"), lines.join("\n"));
  await t.fill(tid("create-limit"), "100");
}

/** Check the plan on the page, type its code and tick the box; returns the plan's text. */
async function confirmPlan(t: Tab): Promise<string> {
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

try {
  // ------------------------------------------------------------------ the world

  await setup(
    "the web app is built for the local pool (lab off), served on localhost with the hosted site's policy, and Chrome starts with a virtual passkey authenticator and an empty profile",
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
      tab = await browser.newTab();
      await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await tab.send("Page.bringToFront");
      authenticator = await addVirtualAuthenticator(tab);
      const version = await browser.cdp.send<{ product: string }>("Browser.getVersion");
      return `${version.product} at ${origin}`;
    },
  );

  if (!guideOnly) {
    await setup("the payee's account and a key that executes are created", async () => {
      const runner = Keypair.random();
      await carriedOk(
        ["key", "import", "executor", "--key-stdin", "--passphrase-stdin", "--keys-dir", keys],
        { stdin: [runner.secret(), LIVE_PASSPHRASE] },
      );
      return `${explorer(await createAccounts(funder, [payee]))} ${explorer(await createAccounts(funder, [runner], await creationXlm(funder)))}`;
    });

    // ------------------------------------------------------------------ the claims

    await step(
      "from an empty browser, three passkeys are registered on the creation page, the fourth (the backup) comes from another device as its signer line, and a four-signer treasury is created on it: the plan asks for a typed code, at least five of the steps shown carry a transaction, no Default rule is left, the governance rule holds all four signers, the books are registered at the creation, the page says how many passkey prompts follow and shows each as passkey n of N, the faucet is asked once and only after the confirmation, the page asks before it is left while it runs, the public record of the creation is kept, and the paying key is in no storage and no request",
      async () => {
        const t = need(tab, "the browser tab");
        await t.goto(`${origin}/create`);
        await t.waitReady();
        await t.waitForSelector(tid("create-add-passkey"));
        // The page reads the fees once when it opens: far above their usual level it says so above the form
        // before any passkey is registered, and at ordinary fees it says nothing.
        const priceNow = await measurePriceFactor(server, network, TESTNET_READ_SOURCE);
        if (priceNow.deploy >= HIGH_PRICE_FACTOR || priceNow.rent >= HIGH_PRICE_FACTOR) {
          const warned = await t.waitForSelector(tid("create-price-warning"), 30_000);
          const sentence = warned ? await t.text(tid("create-price-warning")) : "";
          if (
            !/times their usual level\. The test network is holding more data than it is meant to/.test(
              sentence,
            ) ||
            /[\u2013\u2014]/.test(sentence)
          ) {
            throw new Error(
              `the page should warn about fees ${priceNow.deploy} times usual, it said: ${sentence}`,
            );
          }
          console.log(
            `  the page warned at deploy ${priceNow.deploy}, rent ${priceNow.rent}: ${sentence}`,
          );
        }
        for (const name of ["ana", "ben", "cy"]) {
          const before = await signerCount(t);
          await t.fill(tid("create-passkey-name"), name);
          await t.click(tid("create-add-passkey"));
          await t
            .waitFor<boolean>(
              `document.querySelector(${json(tid("create-signers"))}).value.split('\\n').filter(Boolean).length > ${before}`,
              `the passkey ${name} to be registered and listed`,
              60_000,
            )
            .catch(async (e: unknown) => {
              throw new Error(`${(e as Error).message}: ${await t.text(tid("create-message"))}`);
            });
        }
        // The fourth signer is the team's backup, kept on another device: its passkey is made in a
        // browser context of its own and only its signer line is brought here.
        const elsewhere = await need(browser, "the browser").newIsolatedTab();
        await addVirtualAuthenticator(elsewhere);
        await elsewhere.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        await elsewhere.goto(`${origin}/passkey`);
        await elsewhere.waitForSelector(tid("passkey-register"));
        await elsewhere.fill('input[name="name"]', "dee");
        await elsewhere.click(tid("passkey-register"));
        if (!(await elsewhere.waitForSelector(tid("signer-line"), 30_000)))
          throw new Error(await elsewhere.text(tid("passkey-result")));
        const backup = await elsewhere.value(tid("signer-line"));
        const mine = await t.evaluate<string>(
          `document.querySelector(${json(tid("create-signers"))}).value`,
        );
        await t.fill(tid("create-signers"), `${mine.trim()}\n${backup}`);
        await t.fill(tid("create-limit"), "100");
        const lines = (
          await t.evaluate<string>(`document.querySelector(${json(tid("create-signers"))}).value`)
        )
          .split("\n")
          .filter(Boolean);
        signerLines = lines;
        const plan = await confirmPlan(t);
        if (!/Mode: FULL/.test(plan))
          throw new Error(`the plan is not a full setup: ${plan.slice(0, 300)}`);
        const held = (plan.match(/passkey, held in this browser/g) ?? []).length;
        if (held !== 3) throw new Error(`${held} of 4 signers are marked as held here, not 3`);
        for (const word of ["Signers (4)", "No Default rule is left", "Steps:"])
          if (!plan.includes(word)) throw new Error(`the plan does not say "${word}"`);
        const closed = await t.text(tid("create-closed"));
        if (!/closes before it says the treasury is finished/.test(closed))
          throw new Error(`the page does not say what happens when it closes: ${closed}`);
        // One sentence before the first prompt says how many follow and why.
        const said = await t.text(tid("create-prompts"));
        const total = Number(/asks for (\d+) passkey prompts in a row/.exec(said)?.[1]);
        if (
          !Number.isInteger(total) ||
          total < 3 ||
          !/each of the \d+ governance passkeys approves each of the \d+ setup steps/.test(said)
        )
          throw new Error(`the page does not say how many prompts follow and why: ${said}`);
        // Checking the plan and confirming it have priced it without asking the faucet for anything.
        const early = faucetRequests(t);
        if (early !== 0)
          throw new Error(`the faucet was asked ${early} times before the plan was confirmed`);
        // The line "passkey n of N, step k of K" is recorded as the page changes it.
        await t.evaluate(
          `(() => {
          window.__lines = new Set();
          const take = () => {
            const e = document.querySelector(${json(tid("create-prompt-line"))});
            if (e) window.__lines.add(e.textContent);
          };
          new MutationObserver(take).observe(document.body, { subtree: true, childList: true, characterData: true });
        })()`,
        );
        await t.waitEnabled(tid("create-go"), 10_000);
        await t.click(tid("create-go"));
        noteFaucetCall();
        await t.waitForSelector(tid("create-prompt-line"), 60_000);
        if (!(await t.hasWindowListener("beforeunload")))
          throw new Error("a creation is running and the page does not ask before it is left");
        await t.waitFor<boolean>(
          `!!document.querySelector(${json(tid("create-result"))}) || document.querySelector(${json(tid("create-stopped"))}) !== null`,
          "the page to finish the creation",
          540_000,
        );
        const shownLines = await t.evaluate<string[]>("[...(window.__lines ?? [])]");
        const numbered = shownLines
          .map((l) => /^passkey (\d+) of (\d+), step (\d+) of (\d+): \S/i.exec(l))
          .filter((m): m is RegExpExecArray => m !== null);
        const seen = new Set(numbered.map((m) => Number(m[1])));
        if (numbered.some((m) => Number(m[2]) !== total) || seen.size !== total)
          throw new Error(
            `the progress line showed ${seen.size} different prompts of ${total}: ${shownLines.join(" | ")}`,
          );
        const asked = faucetRequests(t);
        if (asked !== 1)
          throw new Error(`the faucet was asked ${asked} times for one creation, not 1`);
        const state = await t.evaluate<string>(
          `document.querySelector(${json(tid("create-result"))})?.dataset.state ?? 'stopped'`,
        );
        if (state !== "finished")
          throw new Error(
            `the creation did not finish: ${await t.text(tid("create-message"))} ${await t.text(tid("create-stopped")).catch(() => "")}`,
          );
        treasury = (await t.text(tid("create-account"))).trim();
        const steps = await t.evaluate<string[]>(
          `[...document.querySelectorAll(${json(tid("create-step"))})].map((e) => e.textContent ?? '')`,
        );
        const withTx = await t.evaluate<number>(
          `document.querySelectorAll(${json(tid("create-step-tx"))}).length`,
        );
        if (steps.length < 6 || withTx < 5)
          throw new Error(
            `${steps.length} steps shown, ${withTx} with a transaction: ${steps.join(" | ")}`,
          );
        if (!steps.some((s) => /removed rule 0|remove/i.test(s)))
          throw new Error(`no step removes rule 0: ${steps.join(" | ")}`);

        const rules = await rulesOf(treasury);
        if (rules.some((r) => r.scope.kind === "default" || r.id === 0))
          throw new Error("a Default rule is still on the treasury");
        const governance = rules.find((r) => /governance/i.test(r.name));
        if (governance?.signers.length !== 4)
          throw new Error("the governance rule is not the four");
        const book = await client().bookStatus(treasury);
        if (book.kind !== "smart" || !book.atCreation)
          throw new Error(`registration in the pool: ${json(book)}`);
        const checked = await run(["check", treasury, ...where]);
        if (/default/i.test(json(checked.findings ?? [])))
          throw new Error(`the check still reports a Default rule: ${json(checked.findings)}`);
        if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
        const keysChecked = await assertPayingKeysNotStored(t, 1);
        const kept = await t.evaluate<string>(
          "window.localStorage.getItem('motion-carried.creations') ?? ''",
        );
        if (!kept.includes(treasury) || !/"stage":"finished"/.test(kept))
          throw new Error(
            `the public record of the creation is missing or not finished: ${kept.slice(0, 300)}`,
          );
        return `${treasury}: ${steps.length} steps, ${withTx} with a transaction link, rules ${rules.map((r) => r.id).join(",")}, books registered, no Default rule; the faucet was asked once, after the confirmation; ${seen.size} prompts shown as "passkey n of ${total}"; the public record is kept; ${keysChecked}`;
      },
    );

    await step(
      "the treasury is funded, a payout proposed on the proposing page by one passkey, approved on the proposal page by two and executed, and the payee receives exactly the amount",
      async () => {
        const account = need(treasury, "the treasury");
        const t = need(tab, "the browser tab");
        const b = need(browser, "the browser");
        // The faucet button of the result is proved by the governance set; here the check's own account funds the treasury.
        await sendNative(funder, account, 20n * XLM);
        const held = await t.send<{ credentials: Record<string, unknown>[] }>(
          "WebAuthn.getCredentials",
          { authenticatorId: need(authenticator, "the authenticator") },
        );
        if (held.credentials.length !== 3)
          throw new Error(`the authenticator holds ${held.credentials.length} credentials, not 3`);
        /** The authenticator's credential of the n-th signer line. */
        const credentialOf = (n: number): Record<string, unknown> => {
          const id = Buffer.from(parsePasskeySignerText(signerLines[n] ?? "").keyData.slice(65));
          const found = held.credentials.find((c) =>
            Buffer.from(String(c.credentialId), "base64").equals(id),
          );
          if (!found) throw new Error(`no credential for signer ${n + 1}`);
          return found;
        };
        /** A context holding exactly the passkey of the n-th signer line. */
        const asOne = async (n: number): Promise<Tab> => {
          const x = await b.newIsolatedTab();
          const auth = await addVirtualAuthenticator(x);
          await x.send("WebAuthn.addCredential", {
            authenticatorId: auth,
            credential: credentialOf(n),
          });
          await x.send("Emulation.setFocusEmulationEnabled", { enabled: true });
          return x;
        };
        const before = await nativeBalance(payee.publicKey());

        const proposer = await asOne(0);
        await proposer.goto(`${origin}/propose/${account}`);
        await proposer.waitReady();
        await proposer.waitForSelector(tid("propose-list"), 90_000);
        const hex8 = passkeyFingerprint(parsePasskeySignerText(signerLines[0] ?? "").keyData);
        const picked = await proposer.evaluate<boolean>(
          `(() => {
          const s = document.querySelector('select[name="signer"]');
          const o = [...(s?.options ?? [])].find((x) => x.textContent.includes(${json(`passkey ${hex8}`)}));
          if (!s || !o) return false;
          s.value = o.value;
          s.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`,
        );
        if (!picked) throw new Error(`the proposer list has no passkey ${hex8}`);
        await proposer.fill(tid("propose-list"), `${payee.publicKey()},1`);
        await proposer.waitEnabled(tid("propose-check"), 10_000);
        await proposer.click(tid("propose-check"));
        await proposer.waitForSelector(`${tid("propose-draft")}[data-state="ready"]`, 120_000);
        const shown = await proposer.text(tid("propose-draft"));
        const token = /Type (?:the change id )?([^\s,]+),?[^.]*? to post/.exec(shown)?.[1];
        const tails = [...shown.matchAll(/never paid (G[A-Z2-7]{55})/g)].map((m) => m[1] ?? "");
        const names = await proposer.evaluate<string[]>(
          `[...document.querySelectorAll(${json(`${tid("propose-draft")} input[name^="confirm-"]`)})].map((e) => e.name)`,
        );
        for (const a of confirmationAnswers(names, token ?? "", tails)) {
          const selector = `${tid("propose-draft")} input[name="${a.name}"]`;
          if ("check" in a) await proposer.click(selector);
          else await proposer.fill(selector, a.type);
        }
        await proposer.waitEnabled(tid("propose-passkey"), 10_000);
        await proposer.click(tid("propose-passkey"));
        await at("posting the proposal", async () => {
          await proposer.waitForSelector(tid("propose-link"), 90_000);
        }).catch(async (e: unknown) => {
          throw new Error(
            `${(e as Error).message} | ${(await proposer.text(tid("propose-result"))).slice(0, 400)}`,
          );
        });
        const id = await proposer.evaluate<string>(
          `document.querySelector(${json(tid("propose-link"))}).getAttribute('href').split('/').pop()`,
        );

        for (const n of [0, 1]) {
          const x = n === 0 ? proposer : await asOne(1);
          await x.goto(`${origin}/proposal/${id}`);
          await x.waitReady();
          const section = tid("approve");
          await x.waitFor<boolean>(
            `document.querySelector(${json(section)})?.dataset.state === 'idle'`,
            "the approve section",
            90_000,
          );
          const text = await x.text(section);
          const code =
            /Type the proposal's short id (\S+), the one in the heading of this page, to approve/.exec(
              text,
            )?.[1];
          const approveTails = [...text.matchAll(/never paid (G[A-Z2-7]{55})/g)].map(
            (m) => m[1] ?? "",
          );
          const approveNames = await x.evaluate<string[]>(
            `[...document.querySelectorAll(${json(`${section} input[name^="confirm-"]`)})].map((e) => e.name)`,
          );
          for (const a of confirmationAnswers(
            approveNames,
            code ?? id.slice(0, 12),
            approveTails,
          )) {
            const selector = `${section} input[name="${a.name}"]`;
            if ("check" in a) await x.click(selector);
            else await x.fill(selector, a.type);
          }
          await x.waitEnabled(`${section} ${tid("approve-passkey")}`, 10_000);
          await x.click(`${section} ${tid("approve-passkey")}`);
          await waitApproved(x, section, `passkey ${n + 1}'s approval`, 90_000);
        }
        const view = (await client().fetch(id)).proposal;
        const signers = new Set(view.approvals.map((a) => a.signer));
        if (signers.size !== 2) throw new Error(`${signers.size} signers approved, not 2`);

        const executor = as("executor");
        const done = await run(
          ["execute", id, ...where, ...executor.args, "--expect", id.slice(0, 12)],
          executor.stdin,
        );
        if (done.status !== "executed") throw new Error(`status ${done.status}`);
        const hashes = ((done.chunks ?? []) as { txHash?: string }[]).flatMap((c) =>
          c.txHash ? [c.txHash] : [],
        );
        await allOnChain(hashes);
        const got = (await nativeBalance(payee.publicKey())) - before;
        if (got !== XLM) throw new Error(`the payee received ${got} stroops, not 1 XLM`);
        return `proposed by passkey 1, approved by passkeys 1 and 2 on the proposal page, executed (${explorer(hashes[0] ?? "")}); the payee received exactly 1 XLM`;
      },
    );

    await step(
      "the page refuses a plan whose thresholds could never be reached, says nothing was created and offers no way to start it: a governance threshold above the signers",
      async () => {
        const t = need(tab, "the browser tab");
        await openCreate(t, signerLines);
        await t.fill(tid("create-governance"), "5");
        await t.waitEnabled(tid("create-check"), 10_000);
        await t.click(tid("create-check"));
        await t.waitFor<boolean>(
          `(document.querySelector(${json(tid("create-message"))})?.textContent ?? '').length > 0`,
          "the page to refuse the plan",
          60_000,
        );
        const said = await t.text(tid("create-message"));
        if (
          !/no set of signers could ever reach it/.test(said) ||
          !/Nothing was created/.test(said)
        )
          throw new Error(`the refusal says: ${said}`);
        if (await t.evaluate<boolean>(`!!document.querySelector(${json(tid("create-go"))})`))
          throw new Error("the page offers to create a plan it refused");
        return `refused: "${said.replace(/\s+/g, " ").slice(0, 160)}"`;
      },
    );

    await stepUnlessResume(
      "a page reloaded in the middle of the setup leaves an account on the chain with its setup rule 0, which the check reports as a Default rule, shows the creation's public record on the page, and sends nothing after the reload; the books are registered at the creation",
      async () => {
        const b = need(browser, "the browser");
        const t = await b.newTab();
        await t.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        await openCreate(t, signerLines);
        await confirmPlan(t);
        await t.waitEnabled(tid("create-go"), 10_000);
        await t.click(tid("create-go"));
        noteFaucetCall();
        // The account is named by the deployment step, the first the page shows with an address.
        const account = await t.waitFor<string>(
          `(() => {
          const rows = [...document.querySelectorAll(${json(tid("create-step"))})].map((e) => e.textContent ?? '');
          const hit = rows.map((r) => /(C[A-Z2-7]{55})/.exec(r)?.[1]).find(Boolean);
          return hit ?? false;
        })()`,
          "the deployment step to name the account",
          240_000,
        );
        interrupted = account;
        const sentBefore = t.requests.length;
        await t.evaluate("window.__stale = true");
        await t.send("Page.reload");
        await t.waitFor(
          "window.__stale === undefined && document.readyState !== 'loading'",
          "the page to reload",
        );
        await t.waitReady("main[data-state]", 60_000);
        // Whatever the first page had already sent may still land; give it a little time to.
        await new Promise((r) => setTimeout(r, 8000));
        const afterwards = await t.text(tid("create-kept"));
        if (!afterwards.includes(account) || !/not finished|stopped|was started/.test(afterwards))
          throw new Error(`after the reload the page says: ${afterwards.slice(0, 300)}`);
        if (await t.evaluate<boolean>(`!!document.querySelector(${json(tid("create-steps"))})`))
          throw new Error("the reloaded page shows steps of a run it no longer has");
        const resent = t.requests
          .slice(sentBefore)
          .filter(
            (r) =>
              r.method === "POST" &&
              /sendTransaction|"method":"sendTransaction"|\/transactions/.test(
                `${r.url} ${r.body}`,
              ),
          );
        if (resent.length > 0)
          throw new Error(`the page sent ${resent.length} transaction requests after the reload`);
        const rules = await at("reading the rules", () => rulesOf(account));
        const names = rules.map((r) => r.name);
        if (new Set(names).size !== names.length)
          throw new Error(`a rule was added twice: ${names.join(", ")}`);
        if (!rules.some((r) => r.id === 0 || r.scope.kind === "default"))
          throw new Error(
            "rule 0 was already gone: the page closed too late to test a stop in the middle",
          );
        const checked = await at("carried check", () => run(["check", account, ...where]));
        if (!/default/i.test(json(checked.findings ?? [])))
          throw new Error(`the check does not report the Default rule: ${json(checked.findings)}`);
        const book = await at("the pool book status", () => client().bookStatus(account));
        if (book.kind !== "smart" || !book.atCreation)
          throw new Error(`registration in the pool: ${json(book)}`);
        const books = await carried(["books", account, ...where, "--json"], { env: cliEnv });
        if (books.code !== 0 && books.code !== 2)
          throw new Error(`the books answered ${books.code}`);
        return `${account}: rules ${rules.map((r) => r.id).join(",")} on chain without a rule twice, the check reports the Default rule, the books are registered at the creation, the reloaded page says what happened and sent nothing`;
      },
    );

    const handoverClaim =
      "when this browser holds fewer passkeys than governance needs the page creates in handover mode, says the treasury is NOT SAFE TO FUND, leaves rule 0 on the chain, and posts a proposal labelled as removing rule 0, which the pool then holds while rule 0 stays on the chain";
    const handoverRun = async (): Promise<string> => {
      const b = need(browser, "the browser");
      const t = await b.newIsolatedTab();
      await addVirtualAuthenticator(t);
      await t.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await t.goto(`${origin}/create`);
      await t.waitReady();
      await t.waitForSelector(tid("create-add-passkey"));
      for (const name of ["eve", "fay"]) {
        const before = await signerCount(t);
        await t.fill(tid("create-passkey-name"), name);
        await t.click(tid("create-add-passkey"));
        await t.waitFor<boolean>(
          `document.querySelector(${json(tid("create-signers"))}).value.split('\\n').filter(Boolean).length > ${before}`,
          `the passkey ${name} to be registered and listed`,
          60_000,
        );
      }
      const mine = await t.evaluate<string>(
        `document.querySelector(${json(tid("create-signers"))}).value`,
      );
      await t.fill(
        tid("create-signers"),
        `${mine.trim()}\n${signerLines[2] ?? ""}\n${signerLines[3] ?? ""}`,
      );
      await t.fill(tid("create-limit"), "100");
      const plan = await confirmPlan(t);
      if (!/Mode: HANDOVER/.test(plan))
        throw new Error(`the plan is not a handover: ${plan.slice(0, 200)}`);
      if (!/NOT safe to fund/i.test(plan))
        throw new Error("the plan does not say the treasury is not safe to fund");
      await t.waitEnabled(tid("create-go"), 10_000);
      await t.click(tid("create-go"));
      noteFaucetCall();
      await t.waitFor<boolean>(
        `!!document.querySelector(${json(tid("create-result"))}) || document.querySelector(${json(tid("create-stopped"))}) !== null`,
        "the page to finish the handover setup",
        540_000,
      );
      const state = await t.evaluate<string>(
        `document.querySelector(${json(tid("create-result"))})?.dataset.state ?? 'stopped'`,
      );
      if (state !== "not-finished")
        throw new Error(`state ${state}: ${await t.text(tid("create-message"))}`);
      const account = (await t.text(tid("create-account"))).trim();
      const said = await t.text(tid("create-handover"));
      if (!/not safe to fund/i.test(said)) throw new Error(`the page says: ${said.slice(0, 200)}`);
      if (await t.evaluate<boolean>(`!!document.querySelector(${json(tid("create-fund"))})`))
        throw new Error("the page offers to fund a treasury that is not safe to fund");
      const rules = await at("reading the rules", () => rulesOf(account));
      if (!rules.some((r) => r.id === 0)) throw new Error("rule 0 is gone in a handover");
      await t.click(tid("create-remove-rule"));
      await t.waitForSelector(tid("create-removal-link"), 120_000).catch(async (e: unknown) => {
        throw new Error(`${(e as Error).message}: ${await t.text(tid("create-message"))}`);
      });
      const id = await t.evaluate<string>(
        `document.querySelector(${json(tid("create-removal-link"))}).getAttribute('href').split('/').pop()`,
      );
      const held = (await at("the pool", () => client().fetch(id))).proposal;
      if (!/remove rule 0/i.test(String(held.label ?? "")))
        throw new Error(`the proposal in the pool is "${held.label}"`);
      const still = await at("reading the rules", () => rulesOf(account));
      if (!still.some((r) => r.id === 0)) throw new Error("rule 0 was removed without governance");
      return `${account}: handover, rule 0 on chain, the page named it not safe to fund, and the removal proposal ${id.slice(0, 12)} is in the pool as ${held.creator.slice(0, 20)}...`;
    };
    if (process.env.LIVE_SKIP_HANDOVER === "1") {
      skip(
        handoverClaim,
        "left out of this run on request (LIVE_SKIP_HANDOVER=1) to stay within the faucet requests of the round: the creation costs one faucet request",
      );
    } else await step(handoverClaim, handoverRun);

    await step(
      "the creation page opened in the first browser tab raised no console error, uncaught exception or policy violation under the hosted site's Content-Security-Policy",
      async () => {
        const t = need(tab, "the browser tab");
        if (t.problems.length > 0) throw new Error(t.problems.slice(0, 5).join(" | "));
        return "the creation page, the proposing page and the proposal page opened with no problem";
      },
    );
    await stepUnlessResume(
      "a creation left part way (the page reloaded in the middle of its setup) is found again from the app: the page for finishing a creation lists it, reads the chain and says what is done and what is left without naming a paying key, asks for a typed code, makes a new paying key only after that, finishes the treasury with passkey approvals, and the finished treasury has no Default rule, no rule twice and `carried check` reports no error",
      async () => {
        if (interrupted === "")
          throw new Error("no creation was left part way: an earlier claim failed");
        const b = need(browser, "the browser");
        // Whatever the dead page had already sent must have landed before the chain is read for what is left.
        let seen = "";
        for (let i = 0; i < 6; i++) {
          const now = (await at("reading the rules", () => rulesOf(interrupted)))
            .map((r) => r.id)
            .join(",");
          if (now === seen) break;
          seen = now;
          await new Promise((r) => setTimeout(r, 8000));
        }
        const t = await b.newTab();
        await t.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        // A tab has its own virtual authenticator: this one holds the same three passkeys as the first
        // tab's (the passkey lines the page remembers are shared by the browser), so the approvals can be given.
        const held = await need(tab, "the browser tab").send<{
          credentials: Record<string, unknown>[];
        }>("WebAuthn.getCredentials", {
          authenticatorId: need(authenticator, "the authenticator"),
        });
        const own = await addVirtualAuthenticator(t);
        for (const credential of held.credentials)
          await t.send("WebAuthn.addCredential", { authenticatorId: own, credential });
        await t.goto(`${origin}/create`);
        await t.waitReady();
        await t.click(tid("create-resume-link"));
        await t.waitReady("main[data-state]", 60_000);
        const listed = await t.text(tid("resume-records"));
        if (!listed.includes(interrupted))
          throw new Error(
            `the page does not list the creation left part way: ${listed.slice(0, 300)}`,
          );
        await t.evaluate(
          `(() => {
          const row = [...document.querySelectorAll(${json(tid("resume-record"))})].find((r) => r.textContent.includes(${json(interrupted)}));
          row?.querySelector('button')?.click();
        })()`,
        );
        await t.waitFor<boolean>(
          `!!document.querySelector(${json(tid("resume-plan"))}) || !!document.querySelector(${json(tid("resume-cannot"))}) || !!document.querySelector(${json(tid("resume-finished"))})`,
          "the page to read the chain",
          120_000,
        );
        if (!(await t.waitForSelector(tid("resume-plan"), 1000)))
          throw new Error(
            `the page cannot finish it: ${await t.text(tid("resume"))}`.slice(0, 500),
          );
        const lines = await t.text(tid("resume-lines"));
        const plan = await t.text(tid("resume-text"));
        if (!/deployed with the setup rule 0/.test(lines))
          throw new Error(`the page does not say the account exists with rule 0: ${lines}`);
        if (!/still has to be added|is added/.test(lines))
          throw new Error(`the page says nothing of the rules: ${lines}`);
        if (!/Passkey prompts: \d+ in a row/.test(plan) || !/nothing is deployed again/.test(plan))
          throw new Error(`the plan is not about the rest of a creation: ${plan.slice(0, 400)}`);
        if (/Paid for by G[A-Z2-7]{55}/.test(plan))
          throw new Error("the page names a paying key before the person confirmed");
        const code = /Type the code, ([0-9a-f]{8}), to finish/.exec(
          await t.text(tid("resume-plan")),
        )?.[1];
        if (!code) throw new Error("the page asks for no code");
        await t.fill(tid("resume-typed"), code);
        await t.click(tid("resume-yes"));
        await t.waitEnabled(tid("resume-go"), 10_000);
        await t.click(tid("resume-go"));
        noteFaucetCall();
        await t.waitFor<boolean>(
          `!!document.querySelector(${json(tid("resume-result"))}) || !!document.querySelector(${json(tid("resume-stopped"))}) || (document.querySelector(${json(tid("resume-message"))})?.textContent ?? '').length > 0`,
          "the page to finish the creation",
          540_000,
        );
        const state = await t.evaluate<string>(
          `document.querySelector(${json(tid("resume-result"))})?.dataset.state ?? 'stopped'`,
        );
        if (state !== "finished")
          throw new Error(
            `state ${state}: ${await t.text(tid("resume-message"))} ${await t.text(tid("resume-steps"))}`.slice(
              0,
              700,
            ),
          );
        const rules = await at("reading the rules", () => rulesOf(interrupted));
        const names = rules.map((r) => r.name);
        if (new Set(names).size !== names.length)
          throw new Error(`a rule twice: ${names.join(", ")}`);
        if (rules.some((r) => r.id === 0 || r.scope.kind === "default"))
          throw new Error("a Default rule is still on the treasury");
        if (
          !rules.some((r) => /governance/i.test(r.name)) ||
          !rules.some((r) => /payout/i.test(r.name))
        )
          throw new Error(`the rules are not the planned ones: ${names.join(", ")}`);
        const checked = await carried(["check", interrupted, ...where, "--json"], { env: cliEnv });
        const findings = (checked.json?.findings ?? []) as { severity: string; message: string }[];
        const errors = findings.filter((f) => f.severity === "error");
        if (errors.length > 0 || /default/i.test(json(findings)))
          throw new Error(
            `the check reports: ${json(errors.length > 0 ? errors : findings).slice(0, 400)} (exit ${checked.code})`,
          );
        if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
        const steps = (await t.text(tid("resume-steps"))).replace(/\s+/g, " ").slice(0, 260);
        return `${interrupted}: rules ${rules.map((r) => `${r.id} ${r.name}`).join(", ")}, no Default rule; \`carried check\` reports no error; the page said "${lines.replace(/\s+/g, " ").slice(0, 200)}" and then ran: ${steps}`;
      },
    );

    await step(
      "while a creation waits for its signing code, the form cannot be edited and a move to another page asks first (leaving is the person's choice); when the signing code cannot be loaded the page says so in a sentence, nothing is funded, and the button works again",
      async () => {
        const t = need(tab, "the browser tab");
        if (signerLines.length === 0) throw new Error("no signer lines kept by the first creation");
        await openCreate(t, signerLines);
        const before = t.requests.length;
        // The signing code is a separate file the page fetches when a run starts; hold it, so the run waits for it.
        const held: string[] = [];
        let holding = true;
        need(browser, "the browser").cdp.on("Fetch.requestPaused", (p) => {
          const id = String(p.requestId ?? "");
          if (!holding) return void t.send("Fetch.continueRequest", { requestId: id });
          held.push(id);
        });
        await t.send("Fetch.enable", {
          patterns: [{ urlPattern: "*kits*", requestStage: "Request" }],
        });
        try {
          await confirmPlan(t);
          await t.evaluate(
            `(() => { window.__asked = []; window.confirm = (m) => { window.__asked.push(String(m)); return false; }; })()`,
          );
          await t.waitEnabled(tid("create-go"), 10_000);
          await t.click(tid("create-go"));
          const stuck = Date.now() + 30_000;
          while (held.length === 0 && Date.now() < stuck)
            await new Promise((r) => setTimeout(r, 200));
          if (held.length === 0) throw new Error("the page never asked for its signing code");
          const locked = await t.evaluate<boolean>(
            `document.querySelector(${json(tid("create-form"))}).disabled === true && document.querySelector(${json(tid("create-typed"))}).disabled === true`,
          );
          if (!locked) throw new Error("the form can still be edited while the creation runs");
          await t.fill(tid("create-limit"), "7");
          const limit = await t.value(tid("create-limit"));
          if (limit !== "100") throw new Error(`the limit changed while creating: ${limit}`);
          await t.evaluate(
            `document.querySelector('[data-testid="more-pages"] a[href="/tokens"]').click()`,
          );
          const asked = await t.evaluate<string[]>("window.__asked");
          const path = await t.evaluate<string>("window.location.pathname");
          if (asked.length === 0 || !/creation/.test(asked[0] ?? ""))
            throw new Error(`the page did not ask before leaving: ${json(asked)}`);
          if (path !== "/create")
            throw new Error(`the page was left although the answer was no: ${path}`);
          // The signing code never arrives.
          for (const id of held.splice(0))
            await t.send("Fetch.failRequest", { requestId: id, errorReason: "Failed" });
          await t.waitFor<boolean>(
            `(document.querySelector(${json(tid("create-message"))})?.textContent ?? '').includes('could not be loaded')`,
            "the page to say the signing code could not be loaded",
            30_000,
          );
          const message = await t.text(tid("create-message"));
          if (!/Nothing was created and nothing was funded/.test(message))
            throw new Error(`the sentence does not say nothing happened: ${message}`);
          if (!(await t.waitEnabled(tid("create-go"), 5_000)))
            throw new Error("the Create button stays disabled after the failure");
          const open = await t.evaluate<boolean>(
            `document.querySelector(${json(tid("create-form"))}).disabled === false`,
          );
          if (!open) throw new Error("the form stays locked after the failure");
          const asks = t.requests.slice(before).filter((r) => /friendbot/i.test(r.url));
          if (asks.length > 0) throw new Error(`the faucet was asked: ${asks.length} request(s)`);
          // Leaving is allowed when the person says yes.
          await t.evaluate(`window.confirm = () => true`);
          return `the form was locked (limit stayed 100), the move to /tokens asked "${(asked[0] ?? "").slice(0, 80)}" and stayed on /create on no; after the code failed to load the page said "${message.replace(/\s+/g, " ").slice(0, 150)}", the button is enabled again and the faucet was not asked`;
        } finally {
          holding = false;
          await t.send("Fetch.disable").catch(() => undefined);
        }
      },
    );

    await step(
      "one browser that registered three of the passkeys approves a payout twice on the same open page with no reload: each approval asks the passkey once, the section arms again with its result line kept, the passkey that approved is no longer offered, and the pool then holds two approvals of two signers",
      async () => {
        const account = need(treasury, "the treasury");
        const t = need(tab, "the browser tab");
        const b = need(browser, "the browser");
        const counter = watchCeremonies(b);
        await t.goto(`${origin}/propose/${account}`);
        await t.waitReady();
        await t.waitForSelector(tid("propose-list"), 90_000);
        const hex8 = passkeyFingerprint(parsePasskeySignerText(signerLines[0] ?? "").keyData);
        const picked = await t.evaluate<boolean>(
          `(() => {
          const s = document.querySelector('select[name="signer"]');
          const o = [...(s?.options ?? [])].find((x) => x.textContent.includes(${json(`passkey ${hex8}`)}));
          if (!s || !o) return false;
          s.value = o.value;
          s.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`,
        );
        if (!picked) throw new Error(`the proposer list has no passkey ${hex8}`);
        await t.fill(tid("propose-list"), `${payee.publicKey()},1`);
        await t.waitEnabled(tid("propose-check"), 10_000);
        await t.click(tid("propose-check"));
        await t.waitForSelector(`${tid("propose-draft")}[data-state="ready"]`, 120_000);
        const confirm = async (section: string, verb: string, fallback: string): Promise<void> => {
          const said = await t.text(section);
          const code = new RegExp(
            `Type (?:the proposal's short id |the change id )?([^\\s,]+),?[^.]*? to ${verb}`,
          ).exec(said)?.[1];
          const tails = [...said.matchAll(/never paid (G[A-Z2-7]{55})/g)].map((m) => m[1] ?? "");
          const names = await t.evaluate<string[]>(
            `[...document.querySelectorAll(${json(`${section} input[name^="confirm-"]`)})].map((e) => e.name)`,
          );
          for (const a of confirmationAnswers(names, code ?? fallback, tails)) {
            const selector = `${section} input[name="${a.name}"]`;
            if ("check" in a) await t.click(selector);
            else await t.fill(selector, a.type);
          }
        };
        await confirm(tid("propose-draft"), "post", "");
        await t.waitEnabled(tid("propose-passkey"), 10_000);
        await t.click(tid("propose-passkey"));
        await t.waitForSelector(tid("propose-link"), 90_000);
        const id = await t.evaluate<string>(
          `document.querySelector(${json(tid("propose-link"))}).getAttribute('href').split('/').pop()`,
        );

        // One open page from here on: nothing below reloads it, and the marker says so.
        await t.goto(`${origin}/proposal/${id}`);
        await t.waitReady();
        const section = tid("approve");
        await t.waitFor<boolean>(
          `document.querySelector(${json(section)})?.dataset.state === 'idle'`,
          "the approve section",
          90_000,
        );
        await t.evaluate("window.__stay = true");
        const options = async (): Promise<string[]> =>
          t.evaluate<string[]>(
            `[...document.querySelectorAll(${json(`${section} ${tid("approve-as")} option`)})].map((o) => o.textContent ?? '')`,
          );
        const firstChoices = await options();
        if (firstChoices.length !== 3)
          throw new Error(
            `the page offers ${firstChoices.length} passkeys to approve as, not the 3 this browser registered`,
          );

        const approve = async (nth: number): Promise<number> => {
          const from = counter.mark();
          await confirm(section, "approve", id.slice(0, 12));
          await t.waitEnabled(`${section} ${tid("approve-passkey")}`, 10_000);
          await t.click(`${section} ${tid("approve-passkey")}`);
          await waitApproved(t, section, `approval ${nth}`, 90_000);
          const got = counter.since(from).assertions;
          if (got !== 1) throw new Error(`approval ${nth} answered ${got} assertions, not 1`);
          return got;
        };
        await approve(1);
        await t.waitFor<boolean>(
          `document.querySelector(${json(section)})?.dataset.state === 'idle'`,
          "the approve section to arm again",
          90_000,
        );
        const line = (await t.text(tid("approve-result"))).trim();
        if (!/^Approved/.test(line))
          throw new Error(`the result line was lost when the section armed again: "${line}"`);
        const secondChoices = await options();
        if (secondChoices.length !== 2)
          throw new Error(
            `after one approval the page offers ${secondChoices.length} passkeys, not 2: ${secondChoices.join(" | ")}`,
          );
        if (secondChoices.some((c) => firstChoices[0] !== undefined && c === firstChoices[0]))
          throw new Error("the passkey that approved is still offered");
        // The next one is named on the page, not left to the browser.
        await t.evaluate(
          `(() => {
          const s = document.querySelector(${json(`${section} ${tid("approve-as")}`)});
          s.value = s.options[1].value;
          s.dispatchEvent(new Event('change', { bubbles: true }));
        })()`,
        );
        await approve(2);
        const held = (await client().fetch(id)).proposal;
        const signers = new Set(held.approvals.map((a) => a.signer));
        if (signers.size !== 2)
          throw new Error(`${signers.size} signers approved on one page, not 2`);
        if (!(await t.evaluate<boolean>("window.__stay === true")))
          throw new Error("the page was reloaded between the two approvals");
        return `two approvals of two signers on one open page without a reload; each answered exactly 1 assertion; the page offered ${firstChoices.length}, then ${secondChoices.length} passkeys; the result line stayed ("${line.slice(0, 60)}")`;
      },
    );
  }

  // ------------------------------------------------------------------ the guided route, start to end

  const guidedClaim =
    "the guided route runs from the first page to the books in an empty browser with one passkey press: the first page says what the route costs and starts it, the bar names each step from the chain and the pool (3, 4, 5, 6, 7) and the first page offers to continue it, the creation page is the same page from the header's Create as from the first page's Make your own (the one-press button and the suggested limit are on it before any guide), one press makes four passkeys (three people and a backup) and the plan's defaults for four signers apply with no lockout warning, the limit is suggested and the plan is checked and typed, each button names its cost (creation's passkey prompts read from the plan and 1 faucet request, funding 2, execution 1) and nothing reaches the faucet before a press, a bar on a page that is not the step's page says Next with the step's name, no page shows the creation as unfinished once it finished, a suggested payout is proposed and approved by two of the four passkeys with the second defaulting to the next one, the page key pays the fees, the payee receives exactly 1.5 XLM, and the books step says what was done with each transaction as an explorer link and the books prove it, with the payout's id verified";
  const guidedRun = async (): Promise<string> => {
    const b = need(browser, "the browser");
    const g = await b.newIsolatedTab();
    const auth = await addVirtualAuthenticator(g);
    await g.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Counts what the page asks the browser to make: the name of every passkey requested.
    await g.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => { const c = navigator.credentials; const real = c?.create?.bind(c); if (!real) return; c.create = (o) => { try { (window.__creates = window.__creates ?? []).push(o?.publicKey?.user?.name ?? ''); } catch {} return real(o); }; })()`,
    });
    const PAYEE = "GD3DWQHHLCLDEDK3MJXAREIR6HZI3P7JNOU4PSV5AHXQFQI6UK5WECK4";
    let planText = "";
    let promptCount = 0;
    /** Every request this tab made to the faucet, whether it funds a G account or a treasury's C address. */
    const asks = (): number => g.requests.filter((r) => /friendbot/i.test(r.url)).length;
    const must = (ok: boolean, what: string): void => {
      if (!ok) throw new Error(what);
    };
    /** Wait until the bar names this step: the bar derives it from the chain and the pool, so it can take a few reads. */
    const barSays = async (n: number, what: string, ms = 120_000): Promise<void> => {
      await g
        .waitFor<boolean>(
          `new RegExp('^Step ${n} of 7').test(document.querySelector(${json(tid("guide-step"))})?.textContent?.trim() ?? '')`,
          `the bar to say step ${n} (${what})`,
          ms,
        )
        .catch(async (e: unknown) => {
          throw new Error(
            `${(e as Error).message}; it says "${await g.text(tid("guide-step"))}" / "${await g.text(tid("guide-because"))}"`,
          );
        });
    };
    /** Type what the section asks for, as a person does. */
    const confirmIn = async (section: string, verb: string, fallback: string): Promise<void> => {
      const said = await g.text(section);
      const code = new RegExp(
        `Type (?:the proposal's short id |the change id )?([^\\s,]+),?[^.]*? to ${verb}`,
      ).exec(said)?.[1];
      const tails = [...said.matchAll(/never paid (G[A-Z2-7]{55})/g)].map((m) => m[1] ?? "");
      const names = await g.evaluate<string[]>(
        `[...document.querySelectorAll(${json(`${section} input[name^="confirm-"]`)})].map((e) => e.name)`,
      );
      for (const a of confirmationAnswers(names, code ?? fallback, tails)) {
        const selector = `${section} input[name="${a.name}"]`;
        if ("check" in a) await g.click(selector);
        else await g.fill(selector, a.type);
      }
    };

    // The creation page reached from the header, before any guide: the same controls as the guide's.
    await g.goto(`${origin}/create`);
    await g.waitForSelector(tid("guide-make-passkeys"), 30_000);
    must(
      (await g.value(tid("create-limit"))) === "100" &&
        /Suggested: 100 XLM a day/.test(await g.text(tid("guide-limit-note"))),
      "the creation page reached without the guide does not suggest the limit",
    );
    must(
      (await g.text(tid("guide-make-passkeys"))).trim() ===
        "Make 4 passkeys on this device (4 passkey prompts)",
      `the one-press button on the unguided page says "${await g.text(tid("guide-make-passkeys"))}"`,
    );
    must(
      !(await g.evaluate<boolean>(`!!document.querySelector(${json(tid("guide-bar"))})`)),
      "a bar is shown on the creation page before the route was started",
    );

    // The first page: what the route costs, said before it is started, and no bar yet.
    await g.goto(`${origin}/`);
    await g.waitForSelector(tid("make-your-own"), 60_000);
    const cost = (await g.text(tid("guide-cost"))).replace(/\s+/g, " ");
    must(
      /7 steps, about 8 minutes, 4 requests for free test coins, test network only/.test(cost),
      `the first page says "${cost}"`,
    );
    must(
      !(await g.evaluate<boolean>(`!!document.querySelector(${json(tid("guide-bar"))})`)),
      "a bar is shown before the route was started",
    );
    await g.click(tid("make-your-own"));
    await g.waitForSelector(tid("guide-bar"), 30_000);
    await g.waitForSelector(tid("guide-make-passkeys"), 30_000);
    must(
      /^Step 3 of 7: Make your own$/.test((await g.text(tid("guide-step"))).trim()),
      `the bar says "${await g.text(tid("guide-step"))}"`,
    );
    must(
      /Test network only/.test(await g.text(tid("guide-honest"))),
      "the step does not say what is at stake",
    );
    must((await g.value(tid("create-limit"))) === "100", "the limit is not suggested as 100");
    must(
      /Suggested: 100 XLM a day/.test(await g.text(tid("guide-limit-note"))),
      "the limit is not shown as a suggestion",
    );
    must(asks() === 0, "the faucet was asked before any press");

    // One press: four passkeys (three people and a backup), named, held by this browser.
    const makeLabel = (await g.text(tid("guide-make-passkeys"))).trim();
    must(
      /^Make 4 passkeys on this device \(4 passkey prompts\)$/.test(makeLabel),
      `the button says "${makeLabel}"`,
    );
    await g.click(tid("guide-make-passkeys"));
    // The press asks the browser for four passkeys, each by its name (counted by the wrapper put
    // in the page at its start). A Chrome virtual authenticator holds three resident passkeys at
    // most and refuses the fourth at once (measured with a probe this round), which a real device
    // does not: when the press stops there, the page says so and the fourth, the backup, is made
    // on another virtual device, as a backup kept elsewhere would be, and added as its signer line.
    await g
      .waitFor<boolean>(
        `(window.__creates?.length ?? 0) >= 4 && /^Make 4 passkeys/.test(document.querySelector(${json(tid("guide-make-passkeys"))})?.textContent ?? '')`,
        "the press to ask for its four passkeys and end",
        180_000,
      )
      .catch(async (e: unknown) => {
        throw new Error(
          `${(e as Error).message}: message "${await g.text(tid("create-message"))}", asked for [${(await g.evaluate<string[]>("window.__creates ?? []")).join(", ")}]`,
        );
      });
    const requested = await g.evaluate<string[]>("window.__creates ?? []");
    must(
      requested.join("|") === "laptop one|laptop two|laptop three|backup",
      `the press asked for [${requested.join(", ")}]`,
    );
    const here = await g.send<{ credentials: unknown[] }>("WebAuthn.getCredentials", {
      authenticatorId: auth,
    });
    const boxLines = async (): Promise<number> =>
      (await g.value(tid("create-signers"))).split("\n").filter(Boolean).length;
    let backupNote = "the fourth was made by the same press";
    if ((await boxLines()) !== 4) {
      const said = await g.text(tid("create-message"));
      must(
        here.credentials.length === 3 && /3 of 4 passkeys were made/.test(said),
        `the press ended with ${here.credentials.length} passkeys held and the message "${said.slice(0, 200)}"`,
      );
      const elsewhere = await b.newIsolatedTab();
      await addVirtualAuthenticator(elsewhere);
      await elsewhere.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await elsewhere.goto(`${origin}/passkey`);
      await elsewhere.waitForSelector(tid("passkey-register"), 30_000);
      await elsewhere.fill('input[name="name"]', "backup");
      await elsewhere.click(tid("passkey-register"));
      must(
        await elsewhere.waitForSelector(tid("signer-line"), 30_000),
        "the backup passkey was not made on the other device",
      );
      const backupLine = await elsewhere.value(tid("signer-line"));
      const mine = await g.value(tid("create-signers"));
      await g.fill(tid("create-signers"), `${mine.trim()}\n${backupLine}`);
      backupNote =
        "the virtual device holds three passkeys at most and refused the fourth in words, so the backup was made on another virtual device and added as its signer line";
    }
    must((await boxLines()) === 4, "the signers box does not list four passkeys");
    const listed = await g.value(tid("create-signers"));
    const heldText = await g.text(tid("create-held"));
    for (const name of ["laptop one", "laptop two", "laptop three"])
      must(heldText.includes(name), `the passkeys held here do not name "${name}": ${heldText}`);
    const lines = listed.split("\n").filter(Boolean);

    // The plan is checked, the code typed; the Create button says what it costs. The plan's
    // defaults for four signers apply: no lockout warning for one lost key, and the prompt count
    // on the button is the plan's own.
    const plan = await confirmPlan(g);
    must(/Mode: FULL/.test(plan), `the plan is not a full setup: ${plan.slice(0, 200)}`);
    must(
      !/With three signers|if one key is lost/.test(plan),
      `the plan for four signers warns of a lost key: ${plan.slice(0, 400)}`,
    );
    planText = plan;
    const planPrompts = /This creation asks for (\d+) passkey prompts/.exec(plan)?.[1];
    must(planPrompts !== undefined, "the plan states no passkey prompt count");
    const createLabel = (await g.text(tid("create-go"))).replace(/\s+/g, " ").trim();
    must(
      createLabel === `Create the treasury (${planPrompts} passkey prompts, 1 faucet request)`,
      `the Create button says "${createLabel}" and the plan says ${planPrompts} prompts`,
    );
    promptCount = Number(planPrompts);
    must(asks() === 0, "the faucet was asked before Create was pressed");
    await g.waitEnabled(tid("create-go"), 10_000);
    await g.click(tid("create-go"));
    noteFaucetCall();
    await g.waitFor<boolean>(
      `!!document.querySelector(${json(tid("create-result"))}) || document.querySelector(${json(tid("create-stopped"))}) !== null`,
      "the page to finish the creation",
      540_000,
    );
    const state = await g.evaluate<string>(
      `document.querySelector(${json(tid("create-result"))})?.dataset.state ?? 'stopped'`,
    );
    must(
      state === "finished",
      `the creation did not finish: ${await g.text(tid("create-message"))} ${await g.text(tid("create-stopped")).catch(() => "")}`,
    );
    must(asks() === 1, `${asks()} faucet requests for the creation, not 1`);
    const account = (await g.text(tid("create-account"))).trim();
    // The moment the page says the creation finished, no line of the bar says it did not, and the
    // instruction to make the passkeys has given way (to what comes next, or to "reading").
    const staleBar = `${await g.text(tid("guide-because")).catch(() => "")} ${await g.text(tid("guide-next")).catch(() => "")}`;
    must(
      !/not finished|setup rule is still in place|Make the four passkeys/.test(staleBar),
      `the bar still describes the creation as unfinished: "${staleBar.trim()}"`,
    );
    await barSays(4, "the treasury exists and is empty");
    const nextWords = (await g.text(tid("guide-next"))).replace(/\s+/g, " ").trim();
    must(
      nextWords === "Next: Fund it",
      `the bar on a page that is not the step's page says "${nextWords}"`,
    );
    must(
      !/not finished|setup rule is still in place|is done on another page|Go there/.test(
        await g.text(tid("guide-bar")),
      ),
      "the bar shows a stale or old wording after the creation",
    );

    // Funding: its button names its cost; nothing reaches the faucet until it is pressed.
    const fundLabel = (await g.text(tid("create-fund"))).replace(/\s+/g, " ").trim();
    must(/\(2 faucet requests\)$/.test(fundLabel), `the funding button says "${fundLabel}"`);
    await g.click(tid("create-fund"));
    noteFaucetCall();
    noteFaucetCall();
    await barSays(5, "the treasury is funded", 300_000);
    must(asks() === 3, `${asks()} faucet requests after funding, not 3`);

    // A visitor who comes back to the first page is offered the route where it stands.
    await g.goto(`${origin}/`);
    await g.waitForSelector(tid("guide-continue"), 120_000);
    const cont = (await g.text(tid("guide-continue"))).replace(/\s+/g, " ").trim();
    must(
      /^Continue: step 5 of 7/.test(cont) && cont.includes(account.slice(0, 4)),
      `the first page offers "${cont}"`,
    );
    await g.click(tid("guide-continue"));
    await g.waitForSelector(tid("propose-list"), 90_000);
    await barSays(5, "the proposing page");
    await g.click(tid("propose-suggest"));
    const suggested = await g.value(tid("propose-list"));
    must(
      suggested.startsWith(PAYEE) && /1\.5/.test(suggested),
      `the suggestion fills "${suggested}"`,
    );
    must(asks() === 3, "proposing asked the faucet");
    await g.waitEnabled(tid("propose-check"), 10_000);
    await g.click(tid("propose-check"));
    await g.waitForSelector(`${tid("propose-draft")}[data-state="ready"]`, 120_000);
    await confirmIn(tid("propose-draft"), "post", "");
    await g.waitEnabled(tid("propose-passkey"), 10_000);
    await g.click(tid("propose-passkey"));
    await g.waitForSelector(tid("propose-link"), 90_000);
    const id = await g.evaluate<string>(
      `document.querySelector(${json(tid("propose-link"))}).getAttribute('href').split('/').pop()`,
    );

    // Two approvals on the proposal page; the second defaults to the next passkey.
    const proposalOpened = Date.now();
    await g.goto(`${origin}/proposal/${id}`);
    await g.waitReady();
    const approve = tid("approve");
    let payeeWaitLines = 0;
    await g.waitFor<boolean>(
      `(() => { window.__waits = Math.max(window.__waits ?? 0, document.querySelectorAll('[data-testid="still-waiting"]').length); return document.querySelector(${json(approve)})?.dataset.state === 'idle'; })()`,
      "the approve section",
      90_000,
    );
    // How long the payee check kept the Approve button off on a fresh treasury, and how many
    // "still waiting" lines the page showed for that one wait (one at most: the section's own).
    const payeeCheckMs = Date.now() - proposalOpened;
    payeeWaitLines = await g.evaluate<number>("window.__waits ?? 0");
    must(
      payeeWaitLines <= 1,
      `the page showed ${payeeWaitLines} still-waiting lines for one wait (${payeeCheckMs} ms)`,
    );
    await barSays(6, "a payout waits for approvals");
    const chosen = (): Promise<string> =>
      g.evaluate<string>(
        `(() => { const s = document.querySelector(${json(`${approve} ${tid("approve-as")}`)}); return s ? s.options[s.selectedIndex].textContent : ''; })()`,
      );
    const firstAs = await chosen();
    for (const nth of [1, 2]) {
      await confirmIn(approve, "approve", id.slice(0, 12));
      await g.waitEnabled(`${approve} ${tid("approve-passkey")}`, 10_000);
      await g.click(`${approve} ${tid("approve-passkey")}`);
      await waitApproved(g, approve, `approval ${nth}`, 120_000);
      if (nth === 1) {
        await g.waitFor<boolean>(
          `document.querySelector(${json(approve)})?.dataset.state === 'idle'`,
          "the approve section to arm again",
          90_000,
        );
        const next = await chosen();
        must(
          next !== "" && next !== firstAs,
          `the second approval defaults to "${next}", the one that approved ("${firstAs}")`,
        );
      }
    }

    // The status line says what the approval result says, without a reload.
    await g
      .waitFor<string>(
        `(() => { const t = (document.querySelector(${json(tid("status"))})?.textContent ?? '').trim(); return /^Status: ready$/.test(t) ? t : false; })()`,
        "the status line to say ready after the second approval",
        30_000,
      )
      .catch(async (e: unknown) => {
        throw new Error(
          `${(e as Error).message}; the status line says "${await g.text(tid("status"))}" and the result says "${(await g.text(`${approve} ${tid("approve-result")}`)).slice(0, 120)}"`,
        );
      });

    // Execution: the button names its cost; the key made in the page pays the fees.
    await g.goto(`${origin}/proposal/${id}`);
    await g.waitReady();
    const execute = tid("execute");
    await g.waitFor<boolean>(
      `document.querySelector(${json(execute)})?.dataset.state === 'idle'`,
      "the execute section",
      120_000,
    );
    const asked = /\b([0-9a-f]{8,12})\b/.exec(await g.text(execute))?.[1];
    must(asked !== undefined && id.startsWith(asked), "the execute section asks for no short id");
    await confirmIn(execute, "execute", asked ?? "");
    const keyButton = `${execute} ${tid("execute-page-key")}`;
    await g.waitEnabled(keyButton, 20_000);
    const keyLabel = (await g.text(keyButton)).replace(/\s+/g, " ").trim();
    must(/\(1 faucet request\)$/.test(keyLabel), `the execute button says "${keyLabel}"`);
    must(asks() === 3, "the faucet was asked before Execute was pressed");
    const before = await nativeBalance(PAYEE);
    await g.click(keyButton);
    noteFaucetCall();
    const ended = await g.waitFor<string>(
      `(() => { const s = document.querySelector(${json(execute)})?.dataset.state; return s === 'done' || s === 'error' || s === 'unavailable' ? s : false; })()`,
      "the execution to settle",
      300_000,
    );
    must(
      ended === "done",
      `the execution ended ${ended}: ${(await g.text(tid("execute-result"))).slice(0, 300)}`,
    );
    const got = (await nativeBalance(PAYEE)) - before;
    must(got === 15_000_000n, `the payee received ${got} stroops, not 1.5 XLM`);
    must(asks() === 4, `${asks()} faucet requests in all, not 4`);

    // The books step: what was done, each transaction as an explorer link, the books proved.
    await g.goto(`${origin}/treasury/${account}`);
    await g.waitForSelector(tid("guide-bar"), 60_000);
    await barSays(7, "the payout ran");
    // The books are read when the page opens; the pool's indexer may be a little behind the chain, so the page is opened again until it has caught up.
    let said = "";
    for (let tries = 0; tries < 8; tries++) {
      await g
        .waitFor<boolean>(
          `(document.querySelector(${json(tid("guide-end-sentence"))})?.textContent ?? '') !== ''`,
          "the route to say what was done",
          180_000,
        )
        .catch(() => false);
      said = await g.text(tid("guide-end-sentence"));
      if (/books prove it/.test(said)) break;
      await sleep(30_000);
      await g.goto(`${origin}/treasury/${account}`);
      await g.waitForSelector(tid("guide-bar"), 60_000);
    }
    must(
      /books prove it/.test(said),
      `the books did not prove the history: "${said.slice(-120)}" / "${(await g.text(tid("proof"))).slice(0, 200)}"`,
    );
    const sentence = (await g.text(tid("guide-end-sentence"))).replace(/\s+/g, " ");
    must(
      sentence.includes(account) &&
        /made a treasury/.test(sentence) &&
        /funded it/.test(sentence) &&
        /1\.5 XLM/.test(sentence) &&
        /approved by 2 signers/.test(sentence),
      `the end says "${sentence}"`,
    );
    const links = await g.evaluate<string[]>(
      `[...document.querySelectorAll(${json(`${tid("guide-end-transactions")} a`)})].map((a) => a.href)`,
    );
    must(
      links.length >= 3 &&
        links.every((h) =>
          /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[0-9a-f]{64}$/.test(h),
        ),
      `the transactions are ${links.join(", ")}`,
    );
    await g.waitForSelector(tid("guide-preview-govern"), 5000);
    await g.waitForSelector(tid("guide-preview-order"), 5000);

    // Verify the payout's id, suggested from the route.
    await g.click(tid("guide-verify"));
    await g.waitForSelector(tid("verify-suggest"), 30_000);
    must(
      /Use your payout's id/.test(await g.text(tid("verify-suggest"))),
      "the verify box does not offer the payout's id",
    );
    await g.click(tid("verify-suggest"));
    await g.click('button[type="submit"]');
    await g.waitFor<boolean>(
      `/proposal/i.test(document.querySelector(${json(tid("recognised"))})?.textContent ?? '') && !!document.querySelector(${json(`${tid("result")} ${tid("decode")}`)})`,
      "the verify page to show the payout",
      120_000,
    );

    // Leaving the guide removes the bar and keeps what was done.
    await g.goto(`${origin}/treasury/${account}`);
    await g.waitForSelector(tid("guide-leave"), 60_000);
    await g.click(tid("guide-leave"));
    await g.waitFor<boolean>(
      `!document.querySelector(${json(tid("guide-bar"))})`,
      "the bar to go",
      15_000,
    );
    must(
      await g.evaluate<boolean>(
        `JSON.parse(localStorage.getItem('motion-carried.guide') ?? '{}').testnet?.treasury === ${json(account)}`,
      ),
      "leaving the guide did not keep what was done",
    );
    const planLines = planText
      .split("\n")
      .filter((l) => /of 4|approvals/.test(l))
      .slice(0, 6)
      .map((l) => l.trim())
      .join(" | ");
    return `${account}: ${lines.length} passkeys, the press asking for ${requested.length} by name (${backupNote}; ${promptCount} prompts in the creation; the plan's approval lines: ${planLines}; the payee check kept Approve off for ${(payeeCheckMs / 1000).toFixed(1)} s counted from opening the proposal page, with ${payeeWaitLines} still-waiting line(s)); bar steps 3, 4, 5, 6, 7 read from the chain and the pool; the first page offered "${cont.slice(0, 40)}"; payout ${id.slice(0, 12)} approved as "${firstAs}" then the next passkey; payee received exactly 1.5 XLM; ${links.length} transactions linked; "${sentence.slice(-60)}"; the faucet was asked 4 times, each after a press`;
  };
  if (skipGuide) {
    skip(
      guidedClaim,
      "left out of this run on request (LIVE_SKIP_GUIDE=1) to stay within the faucet requests of the round: the walk costs four",
    );
  } else await step(guidedClaim, guidedRun);
} finally {
  await browser?.close();
  await app?.close();
}

stopPools();
scratch.remove();
finish(TITLE);
