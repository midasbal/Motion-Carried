import { Callout, Stat, StatRow, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "what-rent-is",
    title: "What rent is",
    body: (
      <>
        <p>
          Stellar does not store a contract's parts for free, forever. Each part is kept for a
          stretch of time, and that time has to be paid for. The payment is called rent. While a
          part has time left, it is live. When its time runs out, it is archived: Stellar puts it
          away, and nothing that needs it works until someone restores it.
        </p>
        <p>
          A smart treasury is made of several parts, and each has its own rent: the treasury's own
          contract and its code, the rule contracts it uses, the contract that pays out in batches,
          the data behind standing orders, and the treasury's balance in each token. If one of them
          is archived, a payout can fail for a reason that has nothing to do with the money or the
          approvals.
        </p>
        <p>
          A classic treasury, whose address starts with a G, has no rent. It has a reserve, a
          minimum balance that grows with every signer and entry. The rent page says so if you open
          one.
        </p>
        <StatRow label="Rent in numbers">
          <Stat
            value="17,280"
            unit="ledgers"
            label="Ledgers in one day: a ledger closes about every five seconds"
            source="packages/core/src/rent/types.ts"
            tone="blue"
          />
          <Stat
            value="30"
            unit="days"
            label="An entry with less than this left counts as expiring soon"
            source="packages/core/src/rent/types.ts"
            tone="amber"
          />
          <Stat
            value="90"
            unit="days"
            label="The time the rent page keeps an entry for unless you ask for another"
            source="packages/core/src/rent/types.ts"
            tone="green"
          />
        </StatRow>
      </>
    ),
  },
  {
    id: "the-rent-page",
    title: "What the rent page shows",
    body: (
      <>
        <p>
          The rent page is at <code>/rent/</code> followed by the treasury's address. You reach it
          from the treasury page: the <strong>Rent</strong> section has a button{" "}
          <strong>Extend or restore rent</strong>, and the side column has a link{" "}
          <strong>Rent of this treasury</strong>. It is for a contract address, which starts with C:
          a smart treasury, or a contract it uses.
        </p>
        <p>
          At the top, one line says where things stand: <strong>Nothing is archived</strong>, or how
          many parts are archived. Under <strong>How long each part lives</strong> is the verdict in
          one sentence: healthy, needs extending, archived and needs restoring, or not found. The
          worst thing the treasury depends on decides it.
        </p>
        <p>
          Open <strong>Every part, one by one and what each would cost</strong> to see each part:
        </p>
        <ul>
          <li>
            What it is, in words: for example a threshold policy, or the batch payout contract.
          </li>
          <li>Whether it is an instance, a piece of code, or stored data.</li>
          <li>
            Its state: <strong>live</strong>, <strong>expiring soon</strong>,{" "}
            <strong>archived</strong> or <strong>missing</strong>.
          </li>
          <li>How many days, and ledgers, it has left, and about which date it ends.</li>
          <li>What it would cost to extend that part.</li>
        </ul>
        <p>
          The same screen lists the treasury's balance entry in each token it checked. A token that
          is not listed was not checked. It also lists rules that have ended or will soon, and
          whether the code the treasury relies on is the code it should be. The treasury page shows
          the same verdict, and its attention list warns when rent needs someone.
        </p>
      </>
    ),
  },
  {
    id: "extend",
    title: "Extending",
    body: (
      <>
        <p>
          Extending adds time to parts that are still live. You choose how long: under{" "}
          <strong>Extend</strong>, type how many days every entry should be kept for at least. The
          box starts at 90. Press <strong>Show the extend plan and its price</strong>.
        </p>
        <p>
          That only prices it on Stellar. Nothing is sent. The plan lists the parts it would extend,
          the price in lumens and in stroops, and how many transactions it takes. A part already
          within a day of your number, or past it, is left alone, and the plan says how many. If
          every part is already that far, it says there is nothing to extend. If you ask for more
          time than Stellar allows, it says how far the limit is.
        </p>
        <p>To go ahead:</p>
        <ol>
          <li>
            Read the sentence that says what you are confirming: how many entries, to how many days,
            for what price.
          </li>
          <li>
            Type the plan code shown beside it. The code is a short fingerprint of the plan, so you
            confirm this plan and not another.
          </li>
          <li>
            Press <strong>Extend with a key made in this page</strong>. Only now does the page make
            a key for the payment and ask the test network's faucet for free test coins for it.
          </li>
        </ol>
        <p>
          The transactions are sent one after another, and the page lists each with a link to it on
          Stellar's record. Keep the page open until it finishes. Afterwards it reads the parts
          again, and the time each has left is shown from Stellar, not from the plan.
        </p>
      </>
    ),
  },
  {
    id: "restore",
    title: "Restoring",
    body: (
      <>
        <p>
          Restoring brings archived parts back. Under <strong>Restore</strong>, the page says how
          many are archived. If none are, there is nothing to restore and the button is off. If some
          are, press <strong>Show the restore plan and its price</strong>, and confirm with the plan
          code in the same way.
        </p>
        <p>
          A restored part is live again for the time Stellar gives a restored entry. The last line
          of the full text on the page says how many days that is. Extend afterwards if you want
          longer. Restore comes first: an extension cannot reach a part that is archived. Sometimes,
          once the first parts are back, more turn out to be archived, because a contract instance
          names its code. The page then offers <strong>Show the restore plan for the rest</strong>.
        </p>
        <Callout tone="note">
          Restoring does not change anything the treasury holds or decides. It only puts parts back
          where Stellar can run them.
        </Callout>
      </>
    ),
  },
  {
    id: "who-pays-and-limits",
    title: "Who can pay, and the limits",
    body: (
      <>
        <p>
          Anyone can pay a treasury's rent. It does not need the approval of the signers: whoever
          pays only pays the rent. On this page the payer is a key the page makes, for this one
          action. It is never a signer of the treasury, it is never saved, and it is gone when you
          leave the page. It is funded from the faucet, so on the test network this costs you
          nothing real.
        </p>
        <p>
          The confirmation says so before you press:{" "}
          <em>
            Asks the faucet for free test coins for a key made for this page, then sends the
            transactions to Stellar. It cannot be undone: rent paid is spent.
          </em>
        </p>
        <h3>Honest limits</h3>
        <ul>
          <li>
            <strong>Test network only.</strong> Extending and restoring send transactions, and the
            product sends on the test network only. On the main network, this page only reads.
          </li>
          <li>
            <strong>Smart treasuries only.</strong> A classic account has no rent to extend.
          </li>
          <li>
            <strong>One plan, once.</strong> If a run stops part of the way, the page tells you
            which transactions landed, and drops the plan, so it cannot be sent again as it was. Ask
            for a new plan: it reads the parts again and prices only what is still needed.
          </li>
          <li>
            <strong>Do not leave mid-run.</strong> If you leave while it is sending, the
            transactions may still reach Stellar with nothing on screen to show it. The page warns
            you before you go. Read the rent page again afterwards.
          </li>
          <li>
            <strong>Tokens not named.</strong> The screen checks the native asset and the tokens the
            treasury's rules cover. Another token's balance entry is not looked at unless it is
            named on the command line.
          </li>
          <li>
            <strong>Prices are estimates.</strong> They come from a simulation on Stellar just
            before you confirm. The network charges what it charges when it runs.
          </li>
        </ul>
        <p>
          Some things are done only from the command line, such as reading rent on the main network
          or choosing which tokens to include. See{" "}
          <TextLink href="/docs/command-line">The command line</TextLink>. To make a treasury in the
          first place, see <TextLink href="/docs/make-a-treasury">Make your own treasury</TextLink>.
          For what else the product does and does not guard, see{" "}
          <TextLink href="/docs/safety">Safety and the test network</TextLink>.
        </p>
      </>
    ),
  },
];
