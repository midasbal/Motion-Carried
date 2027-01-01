import { Callout, Stat, StatRow, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "what-private-means",
    title: "What private means",
    body: (
      <>
        <p>
          By default, a treasury's payouts and books can be read by anyone who knows its address.
          That is how a judge, an auditor or a funder can look without asking anyone. A treasury can
          be made private when its team does not want that.
        </p>
        <p>
          When private reads are on, the pool, our server, answers reads of that treasury only to
          someone who holds a read token. This covers its proposals, their labels and approvals, its
          events, its feed and its books. Without a token, the pool answers exactly as it would for
          an address it has never heard of. It does not even say that the treasury is private.
        </p>
        <p>
          Private reads are a switch for the treasury's signers. A current signer turns them on, and
          only a current signer can issue or revoke a token. No one else can change who reads.
        </p>
        <Callout tone="note">
          A read token only reads. It cannot approve a payout, sign anything or move money.
        </Callout>
      </>
    ),
  },
  {
    id: "turn-on",
    title: "Turning private reads on",
    body: (
      <>
        <p>
          Go to the <TextLink href="/tokens">Private treasuries</TextLink> page and find{" "}
          <strong>Manage private reads</strong>. It is for a current signer of the treasury.
        </p>
        <ol>
          <li>Type the treasury's address. The page reads its signers from Stellar.</li>
          <li>
            Choose how you sign: <strong>a passkey</strong>, <strong>a wallet (Varial)</strong>, or{" "}
            <strong>a signature pasted back</strong> if the signer's key is somewhere else. The
            pasted way shows you the message to sign elsewhere, and sends nothing until you paste
            the signature back.
          </li>
          <li>
            Tick the confirmation box, which names the treasury and the action, then press{" "}
            <strong>Turn private reads on</strong>.
          </li>
        </ol>
        <p>
          Each change is signed by a current signer and checked before it is sent. A passkey that is
          not one of the treasury's signers is refused, and nothing is signed. The page then says
          private reads are on, and reminds you to issue a read token for each person and machine
          that will read it.
        </p>
        <p>
          Every change of who may read a treasury is recorded in its event log. A token's value is
          never put in an event.
        </p>
        <h3>Turning them off</h3>
        <p>
          <strong>Turn private reads off</strong> has its own confirmation box, apart from the
          others. It makes the treasury public again and revokes every read token. Anyone can then
          read its payouts and books. A button cannot take that back: you would have to turn private
          reads on again and issue new tokens.
        </p>
        <Callout tone="limit">
          Changing who may read is signed on the test network only. The product signs nothing on the
          main network.
        </Callout>
      </>
    ),
  },
  {
    id: "read-tokens",
    title: "Read tokens",
    body: (
      <>
        <p>
          A read token is a long secret, starting with <code>mcr_</code>. Whoever holds it can read
          that one treasury from the pool. It is a bearer token: the pool does not ask who you are,
          only whether the token is good.
        </p>
        <StatRow label="How long a read token lives">
          <Stat
            value="30"
            unit="days"
            label="The default life of a read token you issue"
            source="packages/core/src/pool/wire.ts"
            tone="blue"
          />
          <Stat
            value="90"
            unit="days"
            label="The longest a token can live"
            source="packages/core/src/pool/wire.ts"
            tone="amber"
          />
        </StatRow>
        <h3>Issuing one</h3>
        <p>
          In <strong>Manage private reads</strong>, set <strong>Days a new token lives</strong>,
          tick the confirmation and press <strong>Issue a read token</strong>. A signer signs it as
          above.
        </p>
        <p>
          The token is shown once, in a box that says to copy it now. The page also keeps it in this
          browser, or for this tab only if you ticked that, so you can read the treasury at once.
          Send the token to the person who needs it. Send it the way you would send a password.
        </p>
        <h3>When a token stops working</h3>
        <ul>
          <li>It reaches the end of its days.</li>
          <li>
            A signer revokes it: in the list under <strong>Tokens of this treasury</strong>,{" "}
            <strong>Revoke</strong>. This takes a signature too.
          </li>
          <li>Private reads are turned off, which revokes all of them.</li>
          <li>The signer who issued it is no longer a signer of the treasury.</li>
        </ul>
        <p>
          The list of a treasury's tokens shows each token's id, its kind, who issued it and whether
          it is valid, revoked or expired. It never shows a secret. The pool shows the list only to
          someone who holds a token for that treasury.
        </p>
        <p>
          A second kind, a feed token, is for a feed reader and goes in the feed's address. The
          Private treasuries page refuses one, because it cannot be sent as a header.
        </p>
      </>
    ),
  },
  {
    id: "use-a-token",
    title: "Using a token you were given",
    body: (
      <>
        <p>
          On the <TextLink href="/tokens">Private treasuries</TextLink> page, under{" "}
          <strong>Open a private treasury</strong>:
        </p>
        <ol>
          <li>Type the treasury's address.</li>
          <li>Paste the read token. The box hides what you type.</li>
          <li>
            Tick <strong>This tab only</strong> if you want it forgotten when the tab closes.
          </li>
          <li>
            Press <strong>Save</strong>.
          </li>
        </ol>
        <p>
          The page first asks the pool whether it accepts this token for this treasury, with this
          token alone. If it does not, the token is not kept, and the page says why it may be
          refused: revoked, expired, for another treasury or pool, or its issuer is no longer a
          signer. Nothing is signed or sent to Stellar.
        </p>
        <p>
          Once it is saved, this browser sends it with every read of that treasury, so the treasury
          page, its proposals and its books open as usual. Under <strong>Saved tokens</strong> you
          see each one: the treasury, a short id, the network, the pool, where it is kept and when
          it expires.
        </p>
        <h3>Where it is kept, and what that means</h3>
        <ul>
          <li>
            <strong>This browser</strong> is the browser's local storage. The token stays until you
            remove it or it expires.
          </li>
          <li>
            <strong>This tab only</strong> is for the one tab. It is gone when the tab closes.
          </li>
        </ul>
        <p>
          Anyone who can use this browser profile can read a token kept in it. Keep it on a device
          you trust. <strong>Remove</strong> forgets a token in this browser only. The token itself
          still works elsewhere until it expires or a signer revokes it.
        </p>
        <p>
          If a treasury page or a proposal shows nothing and you think the treasury is private, the
          page says that the pool shows nothing without the treasury's read token, and points you to
          this page.
        </p>
      </>
    ),
  },
  {
    id: "what-stays-public",
    title: "What stays public, and the limits",
    body: (
      <>
        <p>Private reads limit who the pool answers. They do not change Stellar.</p>
        <ul>
          <li>
            <strong>Stellar's record is public.</strong> Anyone can see a treasury's balances, its
            rules and its transactions with any Stellar tool. A payout, once it runs, is on Stellar
            for everyone.
          </li>
          <li>
            <strong>The pool still holds the data.</strong> It keeps the proposals in its own
            database, so whoever runs the pool can read them. Private reads keep them from everyone
            else.
          </li>
          <li>
            <strong>A token is a bearer secret.</strong> Whoever has it can read. Treat it like a
            password, and revoke it if it may have leaked.
          </li>
          <li>
            <strong>Files you make carry the data with them.</strong> An audit pack holds the
            proposals and who approved each payment. Share it only with people who should see that.
          </li>
        </ul>
        <p>
          The same is available from the command line, for a signer who holds a key file: see{" "}
          <TextLink href="/docs/command-line">The command line</TextLink>. The pool's own calls are
          in <TextLink href="/docs/pool-api">The pool's API</TextLink>. What the whole product does
          and does not protect is in{" "}
          <TextLink href="/docs/safety">Safety and the test network</TextLink>.
        </p>
      </>
    ),
  },
];
