import { Callout, Stat, StatRow, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "two-ways-in",
    title: "Two ways in, and what you need",
    body: (
      <>
        <p>
          You need a browser that can make passkeys: a phone or laptop with a screen lock, a
          fingerprint reader or a face unlock. You do not need a wallet, an extension or a seed
          phrase. Everything runs on Stellar's test network and costs nothing real.
        </p>
        <p>
          There are two ways to reach the same page,{" "}
          <TextLink href="/create">Make your own treasury</TextLink>:
        </p>
        <ul>
          <li>
            Press "Make your own" on the first page. That starts the guided walk: a bar under the
            header that names the step you are on, says in one sentence what is real at it, and
            offers the next one. The walk goes over the real pages. Its steps are: See the claim,
            Look at a real treasury, Make your own, Fund it, Propose a payout, Approve and run, and
            See the books prove it.
          </li>
          <li>
            Open the page directly from the header. It is the same page with the same controls,
            without the bar.
          </li>
        </ul>
        <StatRow label="The guided walk">
          <Stat
            value="7"
            unit="steps"
            label="from seeing the claim to seeing the books prove it"
            source="packages/web/src/data/guide.ts"
            tone="amber"
          />
        </StatRow>
        <p>
          If your browser offers no passkeys, the page says so and the button that makes them is
          off. You can still walk the whole route read only on the example treasury: the page offers
          "Walk the same route on the example treasury".
        </p>
      </>
    ),
  },
  {
    id: "passkeys",
    title: "Step one: the passkeys",
    body: (
      <>
        <p>
          Each signer of a treasury is a passkey: a key that stays on your phone or laptop and is
          unlocked by your face, your finger or your screen lock. It is never sent anywhere, and you
          can delete it in your device's settings.
        </p>
        <p>
          One button, "Make 4 passkeys on this device (4 passkey prompts)", makes the default set:
          three people and a backup, named "laptop one", "laptop two", "laptop three" and "backup".
          Your browser asks four times, once for each. They are added below as your signers. If you
          close a prompt part way, the page says how many were made and lets you make the missing
          ones one at a time.
        </p>
        <p>
          Four is the default for a reason. With four signers the defaults are 2 of 4 approvals for
          a payout and 3 of 4 for a change to the rules, so one lost key locks nobody out. With
          three signers the plan warns you about the trade.
        </p>
        <p>
          The page also has a closed section, "Add a passkey or a wallet yourself, or edit the
          signer lines", for a team that wants its own mix: one signer per line, a passkey made
          here, a passkey line copied from the <TextLink href="/passkey">Add a passkey</TextLink>{" "}
          page, or a wallet address.
        </p>
        <Callout tone="never">
          The account that pays for the creation is a key made in the page for this one creation. It
          lives in memory, is never one of your signers and is never saved.
        </Callout>
      </>
    ),
  },
  {
    id: "the-plan",
    title: "Step two and three: the spending rule and the plan",
    body: (
      <>
        <p>
          The spending rule says how much a payout may send. The page fills in a suggestion, 100 XLM
          a day. You can change the amount, choose a week instead of a day, or tick "No limit".
          Under "More options: a second token, and how many approvals are needed" you can add one
          more token to pay, by its contract address or as CODE:ISSUER, with its own limit, and set
          how many approvals a change to the rules or a payout needs. Leave those two empty to get
          the defaults for your signers. You can also give the treasury a name, which is only your
          own label.
        </p>
        <p>
          A treasury pays XLM only unless you add a second token. A payout of any other token is
          refused by the rules until a governance proposal adds a rule for it.
        </p>
        <p>
          "Check the plan" reads Stellar and prices the plan. Nothing is sent and nothing is funded.
          The plan is then written out in words:
        </p>
        <ul>
          <li>Signers: how many there are, and how many are passkeys held in this browser.</li>
          <li>Changing the rules: how many governance signers must approve a change.</li>
          <li>Paying out: how many signers must approve a payout, and the limit.</li>
          <li>How it is set up: in full, or in two parts (see the last section).</li>
          <li>
            What it costs: the network fees and rent, paid by the key made for this creation and
            funded by the faucet.
          </li>
        </ul>
        <p>
          "The whole plan, line by line" opens the full text. If the network's fees are unusually
          high, the page warns you before you go on, and you can wait.
        </p>
      </>
    ),
  },
  {
    id: "create-it",
    title: "Step four: create it",
    body: (
      <>
        <p>
          To press "Create the treasury" you type the plan's code, a short code printed on the page,
          and tick a box that says you have read the plan and what happens if the page closes. The
          button's own label says what it will ask: how many passkey prompts and one faucet request,
          for the key that pays for the creation.
        </p>
        <StatRow label="What a creation asks of you">
          <Stat
            value="12"
            unit="prompts"
            label="to approve the setup, with four passkeys and XLM only"
            source="packages/core/src/accounts/create-plan.ts"
            tone="blue"
          />
          <Stat
            value="1"
            unit="faucet request"
            label="to fund the key that pays for the creation"
            source="packages/web/src/data/create.ts"
            tone="green"
          />
        </StatRow>
        <p>
          Why twelve: the treasury's own governance rule must authorize every setup step. Three
          governance passkeys each approve each of four setup steps: adding the governance rule,
          adding the payout rule, proving the governance rule works, and removing the temporary
          setup rule, called rule 0. A second token adds a rule, and so three more prompts. The page
          says the exact number before you press.
        </p>
        <p>
          While it runs, a list shows each step as it lands, with a link to it on Stellar's record,
          and a line says when your device is asking for a passkey. Keep the tab open: if you leave,
          the browser warns you, because a creation in progress is lost with the page.
        </p>
        <Callout tone="limit">
          Until the last step, the account exists but is not finished, and it holds no funds. Do not
          fund it. The page says when it is finished and safe to fund.
        </Callout>
      </>
    ),
  },
  {
    id: "fund-and-use",
    title: "Fund it, and what you have at the end",
    body: (
      <>
        <p>
          When the creation is finished, the page says "Your treasury is ready and safe to fund".
          Press "Fund it from the test network's faucet (2 faucet requests)". The first request pays
          the treasury with free test coins. The treasury's balance entry is then kept alive for 90
          days, paid by a second key made for the page. The faucet funds that key too. It holds
          nothing of the treasury's, signs nothing for it and is not saved.
        </p>
        <StatRow label="Funding">
          <Stat
            value="2"
            unit="faucet requests"
            label="to fund the treasury and keep its balance alive"
            source="packages/web/src/data/create.ts"
            tone="green"
          />
        </StatRow>
        <p>At the end you have:</p>
        <ul>
          <li>A treasury account on Stellar, with its address shown on the page.</li>
          <li>
            Two rules, or more if you added a token: one for changing the treasury, one for payouts
            with your limit. The temporary setup rule is gone.
          </li>
          <li>
            Books that open at zero from the creation transaction. The page says whether they were
            registered with the pool; if not, opening the treasury registers them.
          </li>
          <li>
            Its own entries kept alive for 90 days. See <TextLink href="/docs/rent">Rent</TextLink>.
          </li>
          <li>Links to "Propose a payout" and "Open the treasury".</li>
        </ul>
        <p>
          A section named "What was made: the rules, the checks and the rent" lists the rules in
          words, the checks and anything they found. Your next step is{" "}
          <TextLink href="/docs/approve-a-payout">to propose and approve a payout</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "finish-one",
    title: "Finish a treasury you started",
    body: (
      <>
        <p>
          A page can close part way: a reload, a closed tab, a step that failed. The account then
          exists on Stellar with its setup rule 0 and holds no funds. Open{" "}
          <TextLink href="/create/resume">Finish a treasury you started</TextLink>. The page always
          links it, and it lists "Creations started in this browser" when there are any.
        </p>
        <ol>
          <li>
            Choose the treasury under "Begun in this browser and not finished", or type its address,
            and press "Look at Stellar". This only reads.
          </li>
          <li>The page says what is done and what is left.</li>
          <li>
            Type the code it shows and tick the box, then press "Finish the treasury". A new paying
            key is made only now, and the remaining steps run with the same kind of passkey prompts.
          </li>
        </ol>
        <p>
          The plan comes from this browser's own record, which keeps public data only: the account,
          the plan's code and the last step reached. No key is ever kept. So a creation must be
          finished from the browser that began it. If no plan fits, the page says so and tells you
          what to do: the account holds no funds, so you can leave it unused and make a new
          treasury.
        </p>
        <p>
          Sometimes a creation is made in two parts: this browser holds too few of the signers'
          passkeys to finish alone. The treasury is then not safe to fund until the governance
          signers remove rule 0 with a proposal. If one signer's passkey is held in the browser, the
          page offers "Propose removing rule 0 as the passkey held here", and the other signers
          approve it on its proposal page.
        </p>
        <p>
          Some things about treasuries are command line only, such as a classic multisig treasury.
          See <TextLink href="/docs/command-line">The command line</TextLink>.
        </p>
      </>
    ),
  },
];
