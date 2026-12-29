import {
  address,
  DEFAULT_ALLOWED_ORIGINS,
  openProposalsOrWhy,
  PoolClient,
  passkeyOriginsWith,
  readContract,
  TESTNET_CONTRACTS,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import { Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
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
import { startLyingPool, startPool, stopPools } from "./localpool.js";
import {
  approveOnPage,
  asOne,
  type Ceremonies,
  ceremonyText,
  createPasskeyTreasury,
  executeOnPage,
  type PasskeyTreasury,
  passkeyHex8,
  pickSigner,
  postDrafted,
  rememberHere,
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
  network,
  noteFaucetCall,
  server,
  setup,
  skip,
  step,
} from "./support.js";
import { addVirtualAuthenticator } from "./virtual-authenticator.js";
import { buildWebApp } from "./web-app.js";

/**
 * The governance drafting page, in a real headless Chrome with a virtual passkey authenticator, on
 * the test network, against a local pool. A treasury of four passkeys is made on the creation page;
 * the creation page refuses a signer line it cannot sign for; the treasury page funds the treasury
 * from the faucet; a threshold change that could never be met is refused in core's words before
 * anything is posted; a threshold change is drafted on its page, previewed, confirmed with the typed
 * change id and posted with the proposer's passkey; the proposal page decodes it, runs the independent
 * check, takes the approvals of three passkeys; the proposal page executes it; and the new threshold
 * is read from the chain. A spending limit is then changed through the same pages, the approve
 * prompt is shown to ask fewer passkeys with each approval, and an approval is withdrawn and a
 * proposal cancelled from the proposal page. The ceremonies the virtual authenticator answers are counted per flow.
 *
 * Needs a Chrome or Chromium: CHROME_PATH, or the puppeteer cache (see browser.ts). Without one the
 * set is a single SKIP with the reason.
 */
const TITLE = "the governance drafting page";

const chrome = findChrome();
if (!chrome) {
  skip(
    "the web app drafts a threshold change on its own page, posts it with a passkey, decodes and checks it on the proposal page, takes passkey approvals and the command line executes it, and the chain holds the new threshold",
    "no Chrome or Chromium binary: set CHROME_PATH to one, or install Chrome for Testing into the puppeteer cache, and run it again",
  );
  finish(TITLE);
}

const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`${what} is missing: an earlier setup failed`);
  return value;
};

const scratch = scratchDir("web-govern");
const appPort = await freePort();
const origin = `http://localhost:${appPort}`;
const pool = await startPool(scratch.dir, {
  env: { POOL_ALLOWED_ORIGINS: [...DEFAULT_ALLOWED_ORIGINS, origin].join(",") },
});
const client = (): PoolClient =>
  new PoolClient({ baseUrl: pool.url, chain: false, passkey: passkeyOriginsWith([origin]) });

const funder = await funded("standard");
const executor = Keypair.random();
let app: AppServer | undefined;
let lyingApp: AppServer | undefined;
let browser: Browser | undefined;
let tab: Tab | undefined;
let authenticator: string | undefined;
let world: (PasskeyTreasury & { plan: string }) | undefined;
let counter: ReturnType<typeof watchCeremonies> | undefined;
const counts: Record<string, Ceremonies> = {};

const tid = (name: string): string => `[data-testid="${name}"]`;
const json = JSON.stringify;

const treasuryBalance = async (t: string): Promise<bigint> =>
  scValToNative(
    await readContract(
      server,
      network,
      TESTNET_READ_SOURCE,
      TESTNET_CONTRACTS.nativeAsset,
      "balance",
      [address(t)],
    ),
  ) as bigint;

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

try {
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
      counter = watchCeremonies(browser);
      tab = await browser.newTab();
      await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await tab.send("Page.bringToFront");
      authenticator = await addVirtualAuthenticator(tab);
      const version = await browser.cdp.send<{ product: string }>("Browser.getVersion");
      return `${version.product} at ${origin}`;
    },
  );

  await setup("an account that pays the fees of the executions is created", async () => {
    return explorer(await createAccounts(funder, [executor], await creationXlm(funder)));
  });

  /** A change the product drafts gives nobody the power to act alone, and the preview says so in its one form. */
  const saysNoChange = (what: string, text: string): void => {
    if (!/No change in who can act alone\./.test(text))
      throw new Error(`the ${what} does not say who can act alone: ${text.slice(0, 500)}`);
  };

  await step(
    "from an empty browser, three passkeys are registered on the creation page, the fourth comes from another device as its signer line, and a four-signer treasury is created in full mode with no Default rule left",
    async () => {
      const t = need(tab, "the browser tab");
      const c = need(counter, "the ceremony counter");
      const before = c.mark();
      world = await createPasskeyTreasury({
        origin,
        browser: need(browser, "the browser"),
        tab: t,
        authenticator: need(authenticator, "the authenticator"),
      });
      counts.creation = c.since(before);
      const rules = await rulesOnChain(world.treasury);
      if (rules.some((r) => r.scope.kind === "default" || r.id === 0))
        throw new Error("a Default rule is still on the treasury");
      const governance = rules.find((r) => /governance/i.test(r.name));
      if (governance?.signers.length !== 4) throw new Error("the governance rule is not the four");
      if (t.problems.length > 0) throw new Error(t.problems.slice(0, 3).join(" | "));
      return `${world.treasury}: rules ${rules.map((r) => `${r.id} ${r.name}`).join(", ")}; the virtual authenticator answered ${ceremonyText(counts.creation)} for the creation, the fourth passkey's registration on the other device included`;
    },
  );

  await step(
    "the creation page refuses a pasted ed25519:G... signer line with one sentence that names the command line, and shows no plan for it",
    async () => {
      const t = need(tab, "the browser tab");
      const g = Keypair.random().publicKey();
      await t.goto(`${origin}/create`);
      await t.waitReady("main[data-state]", 120_000);
      await t.waitForSelector(tid("create-signers"));
      await t.fill(tid("create-signers"), `ed25519:${g}`);
      await t.fill(tid("create-limit"), "100");
      await t.waitEnabled(tid("create-check"), 10_000);
      await t.click(tid("create-check"));
      await t.waitFor<boolean>(
        `(document.querySelector(${json(tid("create-message"))})?.textContent ?? '').length > 0`,
        "the page to refuse the line",
        30_000,
      );
      const said = await t.text(tid("create-message"));
      if (!/npm run carried -- treasury create smart/.test(said) || !/ed25519/.test(said))
        throw new Error(`the refusal does not name the command line: ${said}`);
      if (await t.evaluate<boolean>(`!!document.querySelector(${json(tid("create-plan"))})`))
        throw new Error("the page made a plan from a line it refused");
      return `refused: "${said.replace(/\s+/g, " ").slice(0, 220)}"`;
    },
  );

  await step(
    "the treasury page of an existing treasury offers the test network's faucet, and one click funds the treasury with test lumens",
    async () => {
      const w = need(world, "the treasury");
      const t = need(tab, "the browser tab");
      const before = await treasuryBalance(w.treasury);
      await t.goto(`${origin}/treasury/${w.treasury}`);
      await t.waitReady("main[data-state]", 120_000);
      if (!(await t.waitForSelector(tid("treasury-fund"), 60_000)))
        throw new Error("the treasury page has no faucet button on the test network");
      noteFaucetCall();
      await t.click(tid("treasury-fund"));
      await t.waitFor<boolean>(
        `/faucet funded/.test(document.querySelector(${json(tid("treasury-fund-result"))})?.textContent ?? '')`,
        "the faucet to fund the treasury",
        90_000,
      );
      const after = await treasuryBalance(w.treasury);
      if (after <= before) throw new Error(`the balance did not rise: ${before} to ${after}`);
      return `the treasury's balance rose from ${before} to ${after} stroops; the page said: ${await t.text(tid("treasury-fund-result"))}`;
    },
  );

  const governAs = async (n: number): Promise<Tab> => {
    const w = need(world, "the treasury");
    const x = await asOne(need(browser, "the browser"), w, n);
    await x.goto(`${origin}/treasury/${w.treasury}`);
    await x.waitReady("main[data-state]", 120_000);
    if (!(await x.waitForSelector(tid("govern-open"), 90_000)))
      throw new Error("the treasury page has no link to the governance page");
    await x.click(tid("govern-open"));
    if (!(await x.waitForSelector(tid("govern-threshold"), 90_000)))
      throw new Error(`the governance page did not load: ${await x.text("main")}`);
    await x.waitForSelector(`${tid("govern-panel")} select[name="govern-signer"]`, 90_000);
    await pickSigner(x, "govern-signer", w, n);
    return x;
  };

  await step(
    "from the treasury page's link the governance page lists the rules with what they need now, and a threshold above the number of signers is refused in the planner's own words, with nothing drafted and nothing posted",
    async () => {
      const w = need(world, "the treasury");
      const x = await governAs(0);
      const listed = await x.evaluate<string[]>(
        `[...document.querySelectorAll('select[name="rule"] option')].map((o) => o.textContent)`,
      );
      if (!listed.some((l) => /payout/.test(l) && /needs 2 of 4/.test(l)))
        throw new Error(`the rules are not listed with what they need: ${listed.join(" | ")}`);
      await choose(x, "rule", "payout");
      await x.fill('input[name="threshold"]', "5");
      await x.waitEnabled(tid("govern-check"), 10_000);
      await x.click(tid("govern-check"));
      if (!(await x.waitForSelector(tid("govern-refused"), 90_000)))
        throw new Error(`no refusal: ${await x.text(tid("govern-result"))}`);
      const said = await x.text(tid("govern-refused"));
      if (
        !/needs 5 approvals but would have only 4 signers/.test(said) ||
        !/Nothing was created/.test(said)
      )
        throw new Error(`the refusal is not the planner's: ${said}`);
      if (await x.evaluate<boolean>(`!!document.querySelector(${json(tid("govern-draft"))})`))
        throw new Error("a draft is shown for a change that was refused");
      const open = await openProposalsOrWhy(client(), w.treasury);
      if ((open.proposals ?? []).length > 0) throw new Error("something was posted");
      return `rules listed: ${listed.join(" | ")}; refused: "${said.replace(/\s+/g, " ").slice(0, 200)}"; the pool holds no proposal`;
    },
  );

  let proposalId = "";
  let limitId = "";
  let lifeId = "";
  let approvalSizes: number[] = [];
  await step(
    "a threshold change is drafted on the page for the payout rule (2 to 3): the preview shows the rules now and after and every call, a reload before posting leaves nothing in the pool, and after the typed change id the proposer's passkey posts it, and the page links to the proposal, which the pool then holds with no approvals",
    async () => {
      const w = need(world, "the treasury");
      const c = need(counter, "the ceremony counter");
      const x = await governAs(0);
      const before = c.mark();
      await choose(x, "rule", "payout");
      await x.fill('input[name="threshold"]', "3");
      await x.waitEnabled(tid("govern-check"), 10_000);
      await x.click(tid("govern-check"));
      if (!(await x.waitForSelector(tid("govern-draft"), 120_000)))
        throw new Error(`no draft: ${await x.text(tid("govern-result"))}`);
      const preview = await x.text(tid("govern-preview"));
      if (
        !/Rules, now -> after/.test(preview) ||
        !/needs 2 of 4 approvals\s+->\s+3 of 4 approvals/.test(preview) ||
        !/Set the approvals "payout XLM" \(rule 2\) needs to 3/.test(preview)
      )
        throw new Error(`the preview does not show the change: ${preview.slice(0, 600)}`);
      if (!/Change id [0-9a-f]{12}/.test(await x.text(tid("govern-change-id"))))
        throw new Error("no change id is shown");
      saysNoChange("threshold preview", preview);
      const facts = await x.text(tid("confirm-facts"));
      saysNoChange("threshold confirmation facts", facts);
      if (
        !/comparisons agree/.test(facts) ||
        !/Change the approvals needed by .*payout XLM.* to 3/.test(facts)
      )
        throw new Error(
          `the facts do not decode the change and report the independent check: ${facts.slice(0, 600)}`,
        );
      // A reload before the post: nothing is posted, and the address is in the URL.
      await x.goto(`${origin}/govern/${w.treasury}`);
      await x.waitReady("main[data-state]", 120_000);
      await x.waitForSelector(tid("govern-threshold"), 90_000);
      if (await x.evaluate<boolean>(`!!document.querySelector(${json(tid("govern-draft"))})`))
        throw new Error("a draft survived the reload");
      const open = await openProposalsOrWhy(client(), w.treasury);
      if ((open.proposals ?? []).length > 0)
        throw new Error("a proposal was posted before posting");
      await x.waitForSelector(`${tid("govern-panel")} select[name="govern-signer"]`, 90_000);
      await pickSigner(x, "govern-signer", w, 0);
      await choose(x, "rule", "payout");
      await x.fill('input[name="threshold"]', "3");
      const posted = await postDrafted(x);
      proposalId = posted.id;
      counts.threshold = c.since(before);
      const view = (await client().fetch(proposalId)).proposal;
      if (view.approvals.length !== 0) throw new Error("approvals exist before anyone approved");
      if (!/does nothing until the signers approve/.test(await x.text(tid("govern-panel"))))
        throw new Error("the page does not say the change waits for approvals");
      return `proposal ${proposalId.slice(0, 12)} is in the pool (${view.status}); the preview and the typed change id were shown; the drafting and the post answered ${ceremonyText(counts.threshold)}`;
    },
  );

  await step(
    "the proposal page decodes the governance change in plain words, runs the browser's independent check and agrees, takes the approvals of three passkeys, each held in its own browser context, executes it with its own execute section (the paste path: a local key stands in for the wallet and signs exactly the exported transaction), and the chain holds the new threshold",
    async () => {
      const w = need(world, "the treasury");
      const c = need(counter, "the ceremony counter");
      const b = need(browser, "the browser");
      const before = c.mark();
      const needed =
        (await rulesOnChain(w.treasury))
          .find((r) => /governance/i.test(r.name))
          ?.policies.find((p) => p.kind === "threshold")?.threshold ?? 0;
      if (needed < 1) throw new Error("the governance threshold is unreadable");
      let shown = "";
      const asked: string[] = [];
      for (let n = 0; n < needed; n++) {
        const x = await asOne(b, w, n);
        const text = await approveOnPage(x, origin, proposalId, asked);
        if (n === 0) {
          shown = `${text}\n${await x.text(tid("decode"))}\n${await x.text(tid("independent"))}`;
        }
      }
      if (!/Change the approvals needed by .*payout XLM.* to 3/.test(shown))
        throw new Error(`the page does not decode the change: ${shown.slice(0, 600)}`);
      if (!/comparisons agree/.test(shown))
        throw new Error(`the independent check did not agree: ${shown.slice(0, 600)}`);
      const run = need(tab, "the browser tab");
      const hashes = await executeOnPage(run, origin, proposalId, executor);
      await allOnChain(hashes);
      const after = (await rulesOnChain(w.treasury)).find((r) => /payout/.test(r.name));
      const now = after?.policies.find((p) => p.kind === "threshold")?.threshold;
      if (now !== 3) throw new Error(`the payout rule needs ${now}, not 3`);
      counts.approvals = c.since(before);
      const chunkCount = (await client().fetch(proposalId)).proposal.chunks.length;
      return `${needed} passkeys approved on the proposal page, executed on the proposal page ${explorer(hashes[0] ?? "")}; the payout rule now needs ${now} approvals on the chain; the approvals answered ${ceremonyText(counts.approvals)} (the page asked the passkey ${asked.length} times: ${asked.join(" | ")}), with the proposal holding ${chunkCount} chunk${chunkCount === 1 ? "" : "s"}; ceremonies: creation ${ceremonyText(counts.creation ?? { registrations: 0, assertions: 0 })}, drafting and post ${ceremonyText(counts.threshold ?? { registrations: 0, assertions: 0 })}`;
    },
  );

  // A second governance change, left pending: what the proposal page says about it, and what it does
  // when the pool serves the answer with another threshold than the signed bytes carry.
  let pendingId = "";
  await step(
    "a second governance change (payout rule 3 to 2) is drafted and posted on the page, and its proposal page shows the second check agreeing for the governance chunk: the row for the changes to the treasury is among the comparisons that agree, the coverage line says the checker recomputed and compared them and names nothing it did not read about them, approving is not blocked and there is no box to go without the check",
    async () => {
      const w = need(world, "the treasury");
      const x = await governAs(0);
      await choose(x, "rule", "payout");
      await x.fill('input[name="threshold"]', "2");
      const posted = await postDrafted(x);
      saysNoChange("second threshold change's draft", posted.draft);
      pendingId = posted.id;
      const view = (await client().fetch(pendingId)).proposal;
      if (view.chunks.length !== 1) throw new Error(`${view.chunks.length} chunks, not one`);
      const reader = await asOne(need(browser, "the browser"), w, 1);
      await reader.goto(`${origin}/proposal/${pendingId}`);
      await reader.waitReady("main[data-state]", 120_000);
      const approve = tid("approve");
      await reader.waitFor<boolean>(
        `document.querySelector(${json(approve)})?.dataset.state === 'idle'`,
        "the approve section",
        90_000,
      );
      const independent = await reader.text(tid("independent"));
      const coverage = await reader.text(tid("independent-coverage"));
      saysNoChange("proposal page's decode", await reader.text(tid("decode")));
      if (!/(\d+) of \1 comparisons agree\./.test(independent))
        throw new Error(`the second check did not agree: ${independent.slice(0, 500)}`);
      if (!/it recomputed and compared .*changes to the treasury/.test(coverage))
        throw new Error(`the coverage line does not say the changes were compared: ${coverage}`);
      if (
        /did not read changes to the treasury|no governance change was found|DISAGREES/.test(
          coverage,
        )
      )
        throw new Error(`the coverage line claims the wrong thing: ${coverage}`);
      for (const gone of ["independent-blocked", "without-second-check"]) {
        if (await reader.evaluate<boolean>(`document.querySelector(${json(tid(gone))}) !== null`))
          throw new Error(`the page shows ${gone} although the second check agreed`);
      }
      if (reader.problems.length > 0) throw new Error(reader.problems.slice(0, 3).join(" | "));
      return `proposal ${pendingId.slice(0, 12)}: "${independent.replace(/\s+/g, " ").slice(0, 330)}"; coverage: "${coverage.replace(/\s+/g, " ").slice(0, 330)}"`;
    },
  );

  await step(
    "a pool that serves that proposal with another threshold in the stated call than the signed bytes carry (a local proxy between the page and the pool, which the page was built to read) is refused by the page: it shows no approve section, no box to go without the second check and no way past, and the same page reads the proposal when the proxy tells the truth",
    async () => {
      if (pendingId === "") throw new Error("the second change was not posted");
      const liar = await startLyingPool(
        pool.url,
        {
          threshold: (answer) => {
            const call = answer.proposal.chunks[0].signable.call;
            const inner = xdr.ScVal.fromXDR(call.args[2], "base64");
            const items = inner.type === "scvVec" ? [...(inner.vec ?? [])] : [];
            items[0] = xdr.ScVal.scvU32(1);
            call.args[2] = xdr.ScVal.scvVec(items).toXDR("base64");
          },
        },
        { cors: true },
      );
      try {
        const port = await freePort();
        const there = `http://localhost:${port}`;
        const env = {
          ...process.env,
          VITE_POOL_URL: liar.url,
          VITE_NETWORK: "testnet",
          VITE_LAB: "off",
          // The proposer approved on the first site, so this build accepts passkey proofs from both.
          VITE_PASSKEY_ORIGINS: `${origin},${there}`,
        };
        const dist = scratch.path("app-lying");
        await buildWebApp(dist, env);
        lyingApp = await serveApp(dist, contentSecurityPolicy(webOrigins(env)), port);
        const t = await need(browser, "the browser").newTab();
        const open = async (): Promise<string> => {
          await t.goto(`${there}/proposal/${pendingId}`);
          return t.waitSettled("main[data-state]", 120_000);
        };
        const honest = await open();
        if (honest !== "ready")
          throw new Error(
            `the page did not read the proposal through the honest proxy: ${await t.text("main")}`,
          );
        const lied = await liar.lying("threshold", open);
        const said = (await t.text('main [role="alert"]')).replace(/\s+/g, " ");
        if (lied !== "error") throw new Error(`the page ended in state ${lied}, not a refusal`);
        if (!/stated call differs|does not verify|does not match|tampered/i.test(said))
          throw new Error(`the refusal does not say the proposal differs from its bytes: ${said}`);
        const shown = await t.evaluate<string[]>(
          `[${["approve", "without-second-check", "approve-passkey", "independent", "decode"].map((n) => json(tid(n))).join(",")}].filter((q) => document.querySelector(q) !== null)`,
        );
        if (shown.length > 0)
          throw new Error(`the page shows ${shown.join(", ")} for a proposal it refused`);
        const again = await open();
        if (again !== "ready")
          throw new Error(`the page did not recover with the honest proxy: ${again}`);
        return `through the honest proxy the page read the proposal; with the stated threshold changed from 2 to 1 the page ended in an error and said "${said.slice(0, 260)}", showed no approve section, no box and no decode, and read it again when the proxy told the truth`;
      } finally {
        liar.close();
      }
    },
  );

  /** The governance page open as signer `n`, switched to the kind of change, with the proposer picked after the switch (it remounts the panel). */
  const governKind = async (n: number, kind: string, form: string): Promise<Tab> => {
    const w = need(world, "the treasury");
    const x = await governAs(n);
    await choose(x, "govern-kind", kind);
    if (!(await x.waitForSelector(tid(form), 60_000)))
      throw new Error(`the ${kind} form did not open: ${await x.text("main")}`);
    await x.waitForSelector(`${tid("govern-panel")} select[name="govern-signer"]`, 90_000);
    await pickSigner(x, "govern-signer", w, n);
    return x;
  };
  const payoutLimit = async (): Promise<bigint | undefined> =>
    (await rulesOnChain(need(world, "the treasury").treasury))
      .find((r) => /payout/.test(r.name))
      ?.policies.find((p) => p.kind === "spending-limit")?.limit;
  const allowed = (lines: readonly string[]): number[] =>
    lines.map((l) => Number(/(\d+) passkeys allowed/.exec(l)?.[1] ?? Number.NaN));

  await step(
    "a governance change other than a threshold is made on the pages: the payout rule's spending limit is drafted on the governance page, the same preview, second check and typed change id apply, three passkeys approve it on the proposal page, it is executed there, and the chain holds the new limit",
    async () => {
      const w = need(world, "the treasury");
      const b = need(browser, "the browser");
      const before = await payoutLimit();
      if (before === undefined) throw new Error("the payout rule has no spending limit to change");
      const x = await governKind(0, "spending limit", "govern-limit");
      const listed = await x.evaluate<string[]>(
        `[...document.querySelectorAll('select[name="rule"] option')].map((o) => o.textContent)`,
      );
      if (!listed.some((l) => /payout/.test(l)))
        throw new Error(`the payout rule is not offered: ${listed.join(" | ")}`);
      await choose(x, "rule", "payout");
      await x.fill('input[name="amount"]', "321");
      const posted = await postDrafted(x);
      if (!/Set the spending limit|spending limit/i.test(posted.draft))
        throw new Error(`the draft does not say what it changes: ${posted.draft.slice(0, 400)}`);
      saysNoChange("spending limit draft", posted.draft);
      limitId = posted.id;
      const needed =
        (await rulesOnChain(w.treasury))
          .find((r) => /governance/i.test(r.name))
          ?.policies.find((p) => p.kind === "threshold")?.threshold ?? 0;
      if (needed < 1) throw new Error("the governance threshold is unreadable");
      let shown = "";
      const sizes: number[] = [];
      for (let n = 0; n < needed; n++) {
        const y = await asOne(b, w, n);
        const asked: string[] = [];
        const text = await approveOnPage(y, origin, limitId, asked);
        sizes.push(...allowed(asked));
        if (n === 0) shown = `${text}\n${await y.text(tid("independent"))}`;
      }
      if (!/comparisons agree/.test(shown))
        throw new Error(`the second check did not agree: ${shown.slice(0, 500)}`);
      approvalSizes = sizes;
      const hashes = await executeOnPage(need(tab, "the browser tab"), origin, limitId, executor);
      await allOnChain(hashes);
      const after = await payoutLimit();
      if (after !== 3_210_000_000n) throw new Error(`the payout limit is ${after}, not 321 XLM`);
      return `limit drafted as proposal ${limitId.slice(0, 12)}, approved by ${needed} passkeys, executed on its page ${explorer(hashes[0] ?? "")}; the payout rule's spending limit went from ${before} to ${after} stroops on the chain`;
    },
  );

  await step(
    "the approve prompt offers only the passkeys that can still approve: with four signers on the rule, each approval of a proposal is asked for fewer passkeys (4, 3, 2), the page then lists only the one passkey that has not approved, none of the three that did, and no approval is asked for a second time",
    async () => {
      const w = need(world, "the treasury");
      const b = need(browser, "the browser");
      const x = await governKind(0, "spending limit", "govern-limit");
      await choose(x, "rule", "payout");
      await x.fill('input[name="amount"]', "322");
      const posted = await postDrafted(x);
      lifeId = posted.id;
      // The fourth signer's passkey is on another device, so the three held ones approve in turn.
      const sizes: number[] = [];
      for (let n = 0; n < 3; n++) {
        const y = await asOne(b, w, n);
        const asked: string[] = [];
        await approveOnPage(y, origin, lifeId, asked);
        sizes.push(...allowed(asked));
      }
      if (sizes.join(",") !== "4,3,2")
        throw new Error(`the prompts allowed ${sizes.join(", ")} passkeys, not 4, 3, 2`);
      const again = await asOne(b, w, 0);
      await again.goto(`${origin}/proposal/${lifeId}`);
      await again.waitReady("main[data-state]", 120_000);
      await again.waitFor<boolean>(
        `/can still approve/.test(document.querySelector(${json(tid("approve-passkeys"))})?.textContent ?? '')`,
        "the page to list the passkeys that can still approve",
        90_000,
      );
      const note = await again.text(tid("approve-passkeys"));
      if (!note.includes(passkeyHex8(w, 3)))
        throw new Error(`the passkey that has not approved is not listed: ${note}`);
      for (const n of [0, 1, 2]) {
        if (note.includes(passkeyHex8(w, n)))
          throw new Error(`the page offers a passkey that already approved: ${note}`);
      }
      const first = approvalSizes.join(", ");
      return `the three approvals were asked ${sizes.join(", ")} passkeys (the earlier proposal's: ${first}); then the page said "${note.replace(/\s+/g, " ").slice(0, 260)}"`;
    },
  );

  await step(
    "from the proposal page a signer withdraws their own approval and another signer cancels the proposal: each is confirmed with what it does, signed with the passkey, the page shows the result, and the pool then holds one approval fewer and then an invalidated (cancelled) proposal",
    async () => {
      const w = need(world, "the treasury");
      const b = need(browser, "the browser");
      const act = async (n: number, kind: "cancel" | "withdraw", reason?: string) => {
        const y = await asOne(b, w, n);
        // A browser that merely holds the credential is not offered a passkey button for it; the
        // browser that registered the passkey on the page remembers it, and that is the one acting.
        await y.goto(origin);
        await y.waitSettled("main[data-state]", 120_000);
        await rememberHere(y, w, n);
        await y.goto(`${origin}/proposal/${lifeId}`);
        await y.waitReady("main[data-state]", 120_000);
        const section = tid("lifecycle");
        await y.waitFor<boolean>(
          `['done','idle','error'].includes(document.querySelector(${json(section)})?.dataset.state ?? '')`,
          "the cancel and withdraw section",
          90_000,
        );
        await pickSigner(y, "lifecycle-signer", w, n);
        const said = await y.text(section);
        if (!/does not unsign anything/.test(said) || !/not revocation/.test(said))
          throw new Error(`the section does not say what the actions do: ${said.slice(0, 500)}`);
        if (reason) await y.fill('input[name="lifecycle-reason"]', reason);
        const code =
          /Type the proposal's short id (\S+), the one in the heading of this page, to cancel or withdraw/.exec(
            said,
          )?.[1];
        if (code) await y.fill('input[name="lifecycle-id"]', code);
        else await y.click('input[name="lifecycle-yes"]');
        await y.waitEnabled(`${section} ${tid(`lifecycle-${kind}-passkey`)}`, 10_000);
        await y.click(`${section} ${tid(`lifecycle-${kind}-passkey`)}`);
        await y.waitFor<boolean>(
          `(document.querySelector(${json(tid("lifecycle-result"))})?.textContent ?? '').length > 0`,
          "the page to say what happened",
          120_000,
        );
        return y.text(tid("lifecycle-result"));
      };
      // A browser that holds the credential but did not register the passkey on the page is not
      // offered a passkey button for it, and the page says why.
      const stranger = await asOne(b, w, 1);
      await stranger.goto(`${origin}/proposal/${lifeId}`);
      await stranger.waitReady("main[data-state]", 120_000);
      await stranger.waitFor<boolean>(
        `['done','idle','error'].includes(document.querySelector(${json(tid("lifecycle"))})?.dataset.state ?? '')`,
        "the cancel and withdraw section",
        90_000,
      );
      await pickSigner(stranger, "lifecycle-signer", w, 1);
      const offeredToStranger = await stranger.evaluate<number>(
        `document.querySelectorAll(${json(tid("lifecycle-withdraw-passkey"))}).length + document.querySelectorAll(${json(tid("lifecycle-cancel-passkey"))}).length`,
      );
      const strangerNote = await stranger.text(tid("lifecycle-actor-note"));
      if (offeredToStranger !== 0 || !/does not hold/.test(strangerNote))
        throw new Error(
          `a browser that does not hold the passkey was offered ${offeredToStranger} passkey buttons, note: "${strangerNote}"`,
        );
      const beforeOwn = (await client().fetch(lifeId)).proposal.approvals.length;
      const withdrawn = await act(1, "withdraw");
      const afterOwn = (await client().fetch(lifeId)).proposal.approvals.length;
      if (!/withdrawn/.test(withdrawn) || afterOwn !== beforeOwn - 1)
        throw new Error(
          `the withdrawal did not take: "${withdrawn}", ${beforeOwn} then ${afterOwn}`,
        );
      const cancelled = await act(2, "cancel", "the amount was wrong");
      const proposal = (await client().fetch(lifeId)).proposal;
      if (proposal.status !== "invalidated" || !/is invalidated \(cancelled\)/.test(cancelled))
        throw new Error(`the proposal is ${proposal.status}: "${cancelled}"`);
      const later = await asOne(b, w, 1);
      await later.goto(`${origin}/proposal/${lifeId}`);
      await later.waitReady("main[data-state]", 120_000);
      const status = await later.text(tid("status"));
      if (!/invalidated/.test(status)) throw new Error(`the proposal page says "${status}"`);
      return `withdrawal: "${withdrawn}" (${beforeOwn} approvals, then ${afterOwn}); cancel: "${cancelled}"; the pool holds the proposal as ${proposal.status}, and its page says "${status}"`;
    },
  );
  /** Approve a posted governance proposal with the passkeys it needs, one per browser context, and execute it on its page. */
  const approveAndRun = async (id: string): Promise<string> => {
    const w = need(world, "the treasury");
    const b = need(browser, "the browser");
    const needed =
      (await rulesOnChain(w.treasury))
        .find((r) => /governance/i.test(r.name))
        ?.policies.find((p) => p.kind === "threshold")?.threshold ?? 0;
    if (needed < 1) throw new Error("the governance threshold is unreadable");
    let shown = "";
    for (let n = 0; n < needed; n++) {
      const y = await asOne(b, w, n);
      const text = await approveOnPage(y, origin, id);
      if (n === 0) shown = `${text}\n${await y.text(tid("independent"))}`;
    }
    if (!/comparisons agree/.test(shown))
      throw new Error(`the second check did not agree: ${shown.slice(0, 500)}`);
    const hashes = await executeOnPage(need(tab, "the browser tab"), origin, id, executor);
    await allOnChain(hashes);
    return explorer(hashes[0] ?? "");
  };
  const ruleNamed = async (pattern: RegExp) =>
    (await rulesOnChain(need(world, "the treasury").treasury)).find((r) => pattern.test(r.name));
  const signerIds = (rule: { signers: readonly unknown[] } | undefined): string =>
    JSON.stringify(rule?.signers ?? [], (_k, v) =>
      typeof v === "bigint"
        ? v.toString()
        : v instanceof Uint8Array
          ? Buffer.from(v).toString("hex")
          : v,
    );

  await step(
    "a signer is added on the governance page: a G account is typed into the add-a-signer form with no rule ticked, the change is drafted, approved by passkeys and executed on its proposal page, and the chain shows the account on the governance rule and on the payout rule",
    async () => {
      const g = executor.publicKey();
      const x = await governKind(0, "Add a signer", "govern-add-signer");
      await x.fill(`${tid("govern-add-signer")} textarea[name="signers"]`, `delegated:${g}`);
      const posted = await postDrafted(x);
      if (!/signer/i.test(posted.draft))
        throw new Error(`the draft does not say it adds a signer: ${posted.draft.slice(0, 400)}`);
      saysNoChange("add-a-signer draft", posted.draft);
      const link = await approveAndRun(posted.id);
      const gov = await ruleNamed(/governance/i);
      const payout = await ruleNamed(/payout/);
      if (!signerIds(gov).includes(g) || !signerIds(payout).includes(g))
        throw new Error(
          `the account is not on both rules: governance ${gov?.signers.length}, payout ${payout?.signers.length}`,
        );
      return `proposal ${posted.id.slice(0, 12)} executed ${link}; the governance rule has ${gov?.signers.length} signers and the payout rule ${payout?.signers.length}, ${g.slice(0, 8)} among them`;
    },
  );

  await step(
    "a signer is removed on the governance page: the account added before is ticked in the remove-a-signer form, the change is drafted, approved by passkeys and executed on its proposal page, and the chain no longer shows it on any rule",
    async () => {
      const g = executor.publicKey();
      const x = await governKind(0, "Remove a signer", "govern-remove-signer");
      const ticked = await x.evaluate<boolean>(
        `(() => {
          const boxes = [...document.querySelectorAll(${json(`${tid("govern-remove-signer")} input[type=checkbox][name^="signer-"]`)})];
          const box = boxes.find((b) => (b.closest('label')?.textContent ?? '').includes(${json(g)}));
          if (!box) return false;
          box.click();
          return true;
        })()`,
      );
      if (!ticked) throw new Error("the form does not list the account that was added");
      const posted = await postDrafted(x);
      saysNoChange("remove-a-signer draft", posted.draft);
      const link = await approveAndRun(posted.id);
      const gov = await ruleNamed(/governance/i);
      const payout = await ruleNamed(/payout/);
      if (signerIds(gov).includes(g) || signerIds(payout).includes(g))
        throw new Error("the account is still on a rule");
      return `proposal ${posted.id.slice(0, 12)} executed ${link}; the governance rule has ${gov?.signers.length} signers and the payout rule ${payout?.signers.length} again`;
    },
  );

  await step(
    "the end of a rule is set on the governance page: the payout rule is given an end 30 days from now in the expiry form, the change is drafted, approved by passkeys and executed on its proposal page, and the chain shows the rule with an end",
    async () => {
      const before = await ruleNamed(/payout/);
      if (before?.validUntil !== null) throw new Error("the payout rule already has an end");
      const x = await governKind(0, "When a rule ends", "govern-expiry");
      await choose(x, "rule", "payout");
      await x.fill('input[name="expiry-value"]', "30");
      const posted = await postDrafted(x);
      saysNoChange("expiry draft", posted.draft);
      const link = await approveAndRun(posted.id);
      const after = await ruleNamed(/payout/);
      if (after?.validUntil === null || after?.validUntil === undefined)
        throw new Error("the payout rule has no end on the chain");
      return `proposal ${posted.id.slice(0, 12)} executed ${link}; the payout rule now ends at ledger ${after.validUntil}`;
    },
  );

  await step(
    "an approver whose browser remembers its own passkey is asked with exactly one credential and the authenticator records exactly one assertion for the approval",
    async () => {
      const w = need(world, "the treasury");
      const c = need(counter, "the ceremony counter");
      const x = await governKind(0, "spending limit", "govern-limit");
      await choose(x, "rule", "payout");
      await x.fill('input[name="amount"]', "323");
      const posted = await postDrafted(x);
      const y = await asOne(need(browser, "the browser"), w, 1);
      await y.goto(origin);
      await y.waitSettled("main[data-state]", 120_000);
      // This browser registered passkey 2 itself, so it remembers it (the page's own storage).
      await y.evaluate(
        `localStorage.setItem('motion-carried.passkeys', JSON.stringify([{ name: 'mine', line: ${json(w.signerLines[1])}, host: location.hostname }]))`,
      );
      const asked: string[] = [];
      const before = c.mark();
      await approveOnPage(y, origin, posted.id, asked);
      const got = c.since(before);
      if (asked.length !== 1 || !/ 1 passkeys allowed/.test(asked[0] ?? ""))
        throw new Error(`the page asked ${asked.length} times: ${asked.join(" | ")}`);
      if (got.assertions !== 1)
        throw new Error(`the authenticator recorded ${got.assertions} assertions, not 1`);
      return `the approval was asked once ("${asked[0]}") and the authenticator answered ${ceremonyText(got)}`;
    },
  );

  await step(
    "a rule is removed on the governance page: the payout rule is chosen in the remove-a-rule form, the change is drafted, approved by passkeys and executed on its proposal page, and the chain no longer holds the rule while the governance rule stays",
    async () => {
      const x = await governKind(0, "Remove a rule", "govern-remove-rule");
      await choose(x, "rule", "payout");
      const posted = await postDrafted(x);
      const link = await approveAndRun(posted.id);
      const rules = await rulesOnChain(need(world, "the treasury").treasury);
      if (rules.some((r) => /payout/.test(r.name)))
        throw new Error("the payout rule is still there");
      if (!rules.some((r) => /governance/i.test(r.name)))
        throw new Error("the governance rule is gone");
      return `proposal ${posted.id.slice(0, 12)} executed ${link}; the chain holds ${rules.map((r) => `${r.id} ${r.name}`).join(", ")}`;
    },
  );
} finally {
  await browser?.close();
  await app?.close();
  await lyingApp?.close();
}

stopPools();
scratch.remove();
finish(TITLE);
