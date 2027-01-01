import { Callout, DocsTable, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "real-and-test",
    title: "What is real and what is test only",
    body: (
      <>
        <p>
          Motion Carried runs on the Stellar test network, so nothing you make here holds real
          money.
        </p>
        <DocsTable label="Real and test only">
          <table>
            <caption>What is real and what is test only</caption>
            <thead>
              <tr>
                <th scope="col">Real</th>
                <th scope="col">Test only</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  The treasuries, rules, payouts and standing orders are real Stellar contracts and
                  transactions, on the test network. You can look each one up with any Stellar tool.
                </td>
                <td>
                  The coins. They come free from the test network's faucet and are worth nothing.
                </td>
              </tr>
              <tr>
                <td>
                  The passkeys, the approvals and the checks on your device work as they would with
                  real money.
                </td>
                <td>
                  Signing and sending. The product signs and sends on the test network only. On the
                  main network it refuses.
                </td>
              </tr>
              <tr>
                <td>
                  The books are checked against what Stellar reports, and an audit pack can be
                  checked by anyone.
                </td>
                <td>
                  The treasuries you make. They cannot be deleted, and they hold only what you fund
                  them with from the faucet.
                </td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <h3>The main network is read only</h3>
        <p>
          The product can look at the main network, and it never signs or sends there. Asked to, it
          says: "Signing and submitting are disabled on mainnet. This product only reads from
          mainnet." The <TextLink href="/inspect">Inspect</TextLink> page reads a real main network
          account: it signs nothing, keeps nothing in your browser, and uses no pool and no key.
        </p>
        <h3>Free test coins</h3>
        <p>
          When a treasury needs funds, the page asks the test network's faucet for free test coins.
          The creation page says of its cost that it is paid by a key made for the creation and
          funded by the faucet, and that it costs you nothing real. Coins from the faucet cannot be
          returned.
        </p>
        <p>
          Every button that acts says what it asks for. There are four kinds:{" "}
          <strong>Reads only</strong>, <strong>Asks your passkey to approve</strong>,{" "}
          <strong>Sends to Stellar</strong> and <strong>Asks the faucet for free test coins</strong>
          .
        </p>
      </>
    ),
  },
  {
    id: "your-keys",
    title: "Your keys stay on your device",
    body: (
      <>
        <p>
          A signer in Motion Carried is a passkey: a key kept on a device and unlocked by you, with
          the screen lock. When you make one, your browser makes it on your device, for this site.
          It stays on that device and is never sent anywhere. You can delete it in your device's
          settings. The site never sees the key. It only sees the proof that you approved.
        </p>
        <p>
          A passkey is tied to the host name it was made on. One made on the deployed site approves
          only there, and one made on a local copy approves only on that copy.
        </p>
        <p>The other keys the product touches are few, and each is limited:</p>
        <ul>
          <li>
            <strong>The paying key.</strong> To pay the fees of a creation, a rent payment or a
            payout, the page makes a key for that one job. It lives in memory, is funded from the
            faucet, is never one of your signers, is never saved, and is gone with the page.
          </li>
          <li>
            <strong>The pool holds no key.</strong> The pool stores and relays proposals and
            approvals. It never signs and never pays.
          </li>
          <li>
            <strong>Your secret keys are never asked for.</strong> The web app does not ask for one.
            If you paste one into Verify by mistake, it refuses it and does nothing with it.
          </li>
          <li>
            <strong>A wallet.</strong> The wallet button talks to the Varial extension through its
            published SDK.
          </li>
        </ul>
        <p>
          A treasury is made with four signers by default: three people and a backup. If a passkey
          is lost, the others are what remain. On a treasury's page, a read-only drill lets you mark
          keys as lost and see what the rest could still do. It signs and sends nothing.
        </p>
      </>
    ),
  },
  {
    id: "what-it-can-never-do",
    title: "What the product can never do",
    body: (
      <>
        <Callout tone="never">
          It never signs or sends anything on the main network, and it never holds a key that can
          move your treasury.
        </Callout>
        <ul>
          <li>
            <strong>The pool cannot change a payout without you seeing it.</strong> Your device
            recomputes each proposal from its own bytes. A pool that changes the payee, the amount
            or the fingerprint is refused. The first page lets you watch this happen.
          </li>
          <li>
            <strong>The pool cannot approve for you.</strong> An approval is a signature from a
            signer's own key. The pool only carries it.
          </li>
          <li>
            <strong>A read token cannot pay or approve.</strong> It only reads. See{" "}
            <TextLink href="/docs/private-treasuries">Private treasuries</TextLink>.
          </li>
          <li>
            <strong>Paying rent cannot change a treasury.</strong> Whoever pays only pays the rent.
            See <TextLink href="/docs/rent">Rent</TextLink>.
          </li>
          <li>
            <strong>A change that would lock the treasury out is not sent.</strong> Adding or
            removing a signer, changing a threshold or a spending limit: a change that would lock
            the treasury out is refused before anything is sent.
          </li>
          <li>
            <strong>A standing order cannot pay more than it was approved for.</strong> It pays only
            its token, its payee and its amount, once per period.
          </li>
        </ul>
        <p>
          These are checks in the code and in the contracts, and each can be looked at. For how each
          part is trusted, and what no part ever holds, see{" "}
          <TextLink href="/docs/security-model">Security model</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "what-it-does-not-promise",
    title: "What it does not promise",
    body: (
      <>
        <p>This is a hackathon product on a test network. It makes a few promises, and not more.</p>
        <ul>
          <li>
            <strong>No claim of an independent security review.</strong> Nothing in the product or
            its repository says one was made. The code is under the MIT licence, and both of our
            contracts rebuild byte for byte to the deployed code hashes.
          </li>
          <li>
            <strong>Known advisories.</strong> The repository's dependency audit reports advisories
            in crates reached only through the Soroban SDK's native test host. None is in any
            contract's compiled code.
          </li>
          <li>
            <strong>The wallet button is untried.</strong> It talks to the Varial extension through
            its published SDK, but it has never been tried with a real extension. Passkeys are the
            tested way to sign in the browser.
          </li>
          <li>
            <strong>A second check is not a guard against everything.</strong> The independent
            checker guards against a fault in one of the two implementations, since both would have
            to be wrong in the same way. It does not guard against a site that serves a changed page
            and a changed checker together, because both come from the same site.
          </li>
          <li>
            <strong>Names are only names.</strong> Labels and names shown beside figures are display
            text. Nothing checks them.
          </li>
        </ul>
        <p>
          What comes after the hackathon, and what the main network would need, is in{" "}
          <TextLink href="/docs/whats-next">What's next</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "known-limits",
    title: "The limits you should know",
    body: (
      <>
        <Callout tone="limit">
          Stellar's public RPC keeps about seven days of history. For a passkey treasury, checks of
          older movements rely on the arithmetic and the signed proposals. Classic treasuries are
          checked against Horizon, which keeps the whole history.
        </Callout>
        <ul>
          <li>
            <strong>Books and packs show one moment.</strong> They are not a promise about any later
            one. See{" "}
            <TextLink href="/docs/books-and-audit-packs">The books and audit packs</TextLink>.
          </li>
          <li>
            <strong>Private reads do not hide Stellar.</strong> They limit who the pool answers, and
            whoever runs the pool can still read what it holds.
          </li>
          <li>
            <strong>Rent runs out.</strong> A treasury's parts are archived if nobody pays, and the
            treasury does not work until they are restored. The app shows how long each part lives.
          </li>
          <li>
            <strong>Some things are only on the command line</strong>, for example approving with a
            key kept on your machine, signing offline, moving a proposal with its approvals to
            another pool, and creating classic multisig treasuries. See{" "}
            <TextLink href="/docs/command-line">The command line</TextLink>.
          </li>
          <li>
            <strong>A passkey cannot be made on every device.</strong> On one that cannot, the
            guided route can still be walked read only on the example treasury.
          </li>
        </ul>
        <p>
          To try everything without risk, start at the first page, or{" "}
          <TextLink href="/create">make your own treasury</TextLink> on the test network.
        </p>
      </>
    ),
  },
];
