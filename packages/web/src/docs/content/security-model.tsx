import { Callout, DocsTable, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "trust-by-part",
    title: "Trust by part",
    body: (
      <>
        <p>
          The design has one rule: the device that signs recomputes what it signs, and nothing it is
          told by another part is taken on trust. The table says, for each part, what it is trusted
          with and what it never holds. Everything in it is enforced or tested in the repository,
          and the sections after it say where.
        </p>
        <DocsTable label="What each part trusts and never holds">
          <table>
            <caption>What each part trusts, and what it never holds</caption>
            <thead>
              <tr>
                <th scope="col">Part</th>
                <th scope="col">Trusts</th>
                <th scope="col">Never holds</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">The page (the web app)</th>
                <td>
                  The browser's WebAssembly, crypto and WebAuthn. The recorded hash of its own
                  checker file. The chain, read from the public endpoints it is allowed to call.
                  Nothing a pool says: every answer is verified against its own signatures and the
                  chain.
                </td>
                <td>
                  A signer's key. A passkey's private key stays in the authenticator. The only keys
                  the page makes are disposable paying keys, in memory, for one action.
                </td>
              </tr>
              <tr>
                <th scope="row">The authenticator</th>
                <td>It is the signer: it holds the passkey and asks you before it signs.</td>
                <td>Nothing of the treasury. It signs a challenge, the digest.</td>
              </tr>
              <tr>
                <th scope="row">The pool, our server</th>
                <td>
                  Nothing it is not able to check. It checks a creator's proof and every approval
                  again, and reads the chain to know who the signers are.
                </td>
                <td>
                  Any key. It never signs and never pays. It keeps a read token only as a hash, and
                  never shows a webhook address or secret again.
                </td>
              </tr>
              <tr>
                <th scope="row">The chain</th>
                <td>
                  What the network says: balances, a contract's code and rules, whether a
                  transaction ran. The books compare a second RPC.
                </td>
                <td>A secret key, a read token or a webhook address of ours.</td>
              </tr>
              <tr>
                <th scope="row">The contracts</th>
                <td>
                  The signers' authorization. OpenZeppelin's smart accounts, verifiers and policies
                  decide who can act and under which rule. Our standing order policy and batch
                  contract have code hashes that the product pins.
                </td>
                <td>A secret key. Everything a contract keeps is public on the chain.</td>
              </tr>
              <tr>
                <th scope="row">The command line</th>
                <td>
                  The machine it runs on, and its keystore. It verifies a proposal locally before it
                  signs, whatever the pool says.
                </td>
                <td>
                  A secret key outside the keystore. It never takes one from an argument or an
                  environment variable, and never sends one to a pool.
                </td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <Callout tone="never">
          Nothing in the product signs on the main network. Signing and submitting work on the test
          network only, and the main network is read only.
        </Callout>
      </>
    ),
  },
  {
    id: "keys",
    title: "Keys",
    body: (
      <>
        <h3>In the browser</h3>
        <p>
          A signer approves with a passkey. The browser's WebAuthn makes and holds the private key,
          and the page receives only a public key and a credential id, which are what it may keep (
          <code>packages/web/src/data/passkey.ts</code>). The signing interfaces are in{" "}
          <code>packages/web/src/signers</code>: they ask an authenticator or a wallet extension for
          a signature, and no code there takes a secret key.
        </p>
        <p>
          The page does make keys for paying fees: a disposable paying key that funds a creation, an
          order's payment or the execution of a proposal. It is made in memory, funded from the
          faucet, never one of the team's signers, never stored and never logged. A test reads every
          source file of the web app and fails if one reads a key's secret, writes to the console
          beyond the error boundary's one line, or writes to a storage it is not listed for (
          <code>packages/web/src/data/keys-never-stored.test.ts</code>). What the page does keep in
          the browser is public: a passkey's public key and credential id, a record of a creation it
          began, and read tokens, which are described below.
        </p>
        <h3>On the command line</h3>
        <p>
          The keystore (<code>packages/cli/src/keystore.ts</code>) keeps one file for each key, in a
          folder that defaults to <code>~/.config/motion-carried/keys</code> (or{" "}
          <code>CARRIED_KEYS_DIR</code>, or <code>--keys-dir</code>).
        </p>
        <ul>
          <li>
            The 32 byte Ed25519 seed is sealed with a passphrase: scrypt (N = 2^17, r = 8, p = 1,
            with a random 16 byte salt) derives a 256 bit key, and AES-256-GCM with a random 12 byte
            nonce encrypts the seed. Everything comes from <code>node:crypto</code>.
          </li>
          <li>
            The header (format, name, public key and the derivation settings) is authenticated, so a
            file cannot be relabelled and its cost cannot be lowered without the tag failing. A cost
            below the minimum is treated as tampering.
          </li>
          <li>
            A file is written with mode 600 in a folder of mode 700 that the current user owns. Both
            are checked again on every read, and a key that other users could read is refused, not
            used.
          </li>
          <li>
            A secret key is never an argument or an environment variable. The passphrase is asked
            for without echo, or read with <code>--passphrase-stdin</code>. A one time testnet key
            can come from <code>--key-stdin</code> and is never saved.
          </li>
          <li>
            A file the program writes (an export, a signature file, a statement, an audit pack) is
            created new with mode 600 and never replaces a file or follows a link.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: "the-pool",
    title: "What the pool keeps and can do",
    body: (
      <>
        <p>
          The pool stores and relays. It cannot move funds, because it holds no key and a payout
          needs the signers' approvals, which are checked on the chain. What its database holds, by
          table:
        </p>
        <ul>
          <li>
            <strong>Proposals</strong> with the creator's proof, their approvals and their status.
          </li>
          <li>
            <strong>Events</strong> of each treasury and <strong>deliveries</strong> of
            notifications. Events carry short ids, counts and transaction links, never payees,
            amounts or labels.
          </li>
          <li>
            <strong>Webhooks</strong>: the address, a digest of it, and for a signed webhook a
            secret. With <code>POOL_SECRET_KEY</code> set the address and the secret are sealed with
            AES-256-GCM, and the pool never shows either again, only the host and a random tag.
          </li>
          <li>
            <strong>Books</strong> and their movements, and which proposal paid which transaction.
          </li>
          <li>
            <strong>Private treasuries</strong> and <strong>read tokens</strong>. A token is stored
            as the SHA-256 hash of its secret, with its id, kind, issuer, expiry and revocation
            time.
          </li>
        </ul>
        <h3>A pool that lies</h3>
        <p>
          Every client verifies what the pool says before it uses it: a proposal's id and digest are
          recomputed from its bytes, each approval is checked against its signature, and executed
          chunks are confirmed on the chain. A pool that changes the payee, the amount or the digest
          is refused. The proposal page has a closed section, "Watch this device refuse a lying
          pool", that shows it on a copy of an answer in memory. See{" "}
          <TextLink href="/docs/fingerprint">The fingerprint</TextLink> and{" "}
          <TextLink href="/docs/independent-checker">The independent checker</TextLink>.
        </p>
        <h3>Who may write</h3>
        <p>
          A write that changes a proposal, who may read a treasury or a webhook is signed by a
          creator or a current signer, and the pool checks the proof, and that its time is close to
          the pool's clock. Writes from a browser are accepted from the pool's own web app only,
          listed in <code>POOL_ALLOWED_ORIGINS</code>, and a passkey approval is accepted only from
          those sites.
        </p>
        <h3>Private reads</h3>
        <p>
          By default a treasury's proposals are readable by anyone who knows its address. A signer
          can turn private reads on. The pool then answers every read of that treasury (proposals,
          labels, approvals, events, the feed and the books) only to someone who presents a valid
          read token, and for anyone else it answers as it would for an address it knows nothing
          about, so a private treasury cannot be told from an unknown one. A test compares the two
          byte for byte, and must list every read route.
        </p>
        <ul>
          <li>
            A bearer token starts with <code>mcr_</code>, is random, and names the signer who issued
            it. It stops working when it expires (30 days by default, 90 at most), when it is
            revoked, or when that signer is removed from the treasury.
          </li>
          <li>
            A token is a bearer secret. It is shown once when it is issued. The command line keeps
            it in <code>read-tokens.json</code> of its state folder, mode 600, and sends it only to
            the pool it was issued by. The browser keeps it in local storage, or only in the tab if
            you tick the box, and anyone who can use that browser profile can read it. A token only
            reads: it cannot sign or move money.
          </li>
          <li>
            A feed token reads the Atom feed and nothing else. It is part of a URL, which ends up in
            logs and history, so it is not kept and should be revoked if it leaks.
          </li>
          <li>
            A change of who may read a treasury is recorded as an event in the same transaction as
            the change, and never carries a token value.
          </li>
        </ul>
        <h3>Webhooks</h3>
        <p>
          A webhook address is a bearer secret (whoever has it can post into your channel), so it is
          never taken from the command line. Before every delivery, not only at registration, the
          pool requires an https address on port 443 with no user name and a host name (never an IP
          address), resolves the name once under a deadline, requires every answer to be a public
          address, connects to one of those very addresses, follows no redirect and reads at most a
          kilobyte of the answer. A test only switch allows a receiver on the same machine, and the
          pool refuses to start with it on a hosted pool. A signed delivery carries{" "}
          <code>x-mc-signature</code>, an HMAC of the timestamp and the exact body with the secret
          shown once at registration, which a receiver checks with{" "}
          <code>verifyWebhookSignature</code>. The guard does not stop a registered address from
          receiving the pool's posts, only from being somewhere it should not be.
        </p>
      </>
    ),
  },
  {
    id: "content-security-policy",
    title: "The site's content security policy",
    body: (
      <>
        <p>
          The hosted site is served with the headers of <code>vercel.json</code>. The policy is a
          whitelist that starts from nothing:
        </p>
        <DocsTable label="The content security policy">
          <table>
            <caption>The content security policy of the site, directive by directive</caption>
            <thead>
              <tr>
                <th scope="col">Directive</th>
                <th scope="col">Allows</th>
                <th scope="col">So it forbids</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">
                  <code>default-src</code>
                </th>
                <td>
                  <code>'none'</code>
                </td>
                <td>Anything a more specific directive does not name.</td>
              </tr>
              <tr>
                <th scope="row">
                  <code>script-src</code>
                </th>
                <td>
                  <code>'self'</code> and <code>'wasm-unsafe-eval'</code>
                </td>
                <td>
                  Inline scripts, <code>eval</code>, and a script from any other site. The one
                  addition lets the browser compile the independent checker's WebAssembly.
                </td>
              </tr>
              <tr>
                <th scope="row">
                  <code>style-src</code>, <code>font-src</code>, <code>img-src</code>
                </th>
                <td>
                  <code>'self'</code>
                </td>
                <td>Styles, fonts and images from any other site, and inline styles.</td>
              </tr>
              <tr>
                <th scope="row">
                  <code>connect-src</code>
                </th>
                <td>
                  The site, the hosted pool, two Soroban RPCs and Horizon of the test network, the
                  test network's faucet, and Horizon of the main network.
                </td>
                <td>A request to any other address.</td>
              </tr>
              <tr>
                <th scope="row">
                  <code>base-uri</code>, <code>form-action</code>, <code>object-src</code>
                </th>
                <td>
                  <code>'none'</code>
                </td>
                <td>A changed base address, a form that posts anywhere, and plugins.</td>
              </tr>
              <tr>
                <th scope="row">
                  <code>frame-ancestors</code>
                </th>
                <td>
                  <code>'none'</code>
                </td>
                <td>
                  Putting the site in a frame. <code>X-Frame-Options: DENY</code> says the same.
                </td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <p>
          The other headers are <code>X-Content-Type-Options: nosniff</code> and{" "}
          <code>Referrer-Policy: no-referrer</code>. Files under <code>/assets</code> are cached as
          immutable. <code>npm run build:web</code> checks the policy against the build and fails if
          the two disagree, so a new address the app calls cannot ship without its entry. The
          inspect page reads the main network's Horizon only, with a handle of its own.
        </p>
        <p>
          A policy limits what a page can do if something goes wrong. It does not prove that the
          site serves the code in the repository.
        </p>
      </>
    ),
  },
  {
    id: "honest-limits",
    title: "What it does not defend against",
    body: (
      <>
        <ul>
          <li>
            <strong>A changed site.</strong> The independent check guards against a fault in one of
            two implementations. It does not guard against a site that serves a changed page and a
            changed checker together, because both come from the same site. A signer who must be
            safe from that builds from a clone and rebuilds the checker file, and compares the hash
            (see <TextLink href="/docs/independent-checker">The independent checker</TextLink>).
          </li>
          <li>
            <strong>A signer who approves what they did not read.</strong> The product shows what
            will happen in plain words, and the typed short id and the extra checks for a new payee
            are there to slow a careless approval. It cannot decide whether a payment is the right
            one.
          </li>
          <li>
            <strong>A compromised device.</strong> The decode is computed on the signer's device. If
            the device or the browser is not trustworthy, so is what it shows. The passkey's own
            dialog shows no payment details, which is why the decode is shown first.
          </li>
          <li>
            <strong>Enough signers acting together.</strong> The threshold of a treasury is what
            authorizes a payout. The lockout checks refuse a change that leaves payments or signers
            out of reach, and a treasury with three signers is told at creation what losing a key
            would cost.
          </li>
          <li>
            <strong>Reading by anyone who knows an address, unless private reads are on.</strong> A
            treasury's proposals are public by default, and a read token is a bearer secret.
          </li>
          <li>
            <strong>The pool's own availability and limits.</strong> The per address limits use a
            bounded table. While it is full of blocked addresses a new address passes uncounted, and
            only the shared budgets for reading the chain still hold. That trade-off is accepted on
            purpose.
          </li>
          <li>
            <strong>The public RPC's history.</strong> The public Soroban RPC keeps about seven days
            of history, so checks of older smart treasury movements rely on the arithmetic and the
            signed proposals. Classic treasuries are checked against Horizon, which keeps the whole
            history.
          </li>
          <li>
            <strong>The wallet button.</strong> It talks to the Varial extension through its
            published SDK, but it has never been tried with a real extension. Passkeys are the
            tested way to sign in the browser, and the tests use a software authenticator.
          </li>
          <li>
            <strong>Known advisories.</strong> <code>cargo audit</code> reports two advisories in
            crates reached only through the contract SDK's native test host. Neither is in any
            contract's WebAssembly.
          </li>
          <li>
            <strong>The main network.</strong> Nothing signs there. The repository records no
            independent audit of our two contracts.
          </li>
        </ul>
      </>
    ),
  },
];
