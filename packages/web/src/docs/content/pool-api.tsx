import { Callout, CodeBlock, DocsTable, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "endpoints",
    title: "Endpoints",
    body: (
      <>
        <p>
          The description of the API is <code>openapi.json</code> at the root of the repository
          (OpenAPI 3.1, version 1 of the API). A test compares it with the routes the pool answers,
          so the file and the service agree. Every path starts with <code>/v1</code>. The hosted
          pool is <code>https://motion-carried-production.up.railway.app</code>, and a pool you
          start with <code>npm run pool</code> answers on <code>http://localhost:8787</code>.
        </p>
        <p>
          The pool is not trusted, and the API is built for that: it stores and relays, it holds no
          key, and a client verifies every proposal and approval it gets back against its own
          signatures and the chain (see{" "}
          <TextLink href="/docs/fingerprint">The fingerprint</TextLink>
          ). Writes from a browser are accepted from the pool's own web app only; programs send no{" "}
          <code>Origin</code>.
        </p>
        <DocsTable label="The endpoints of the signature pool, by area">
          <table>
            <caption>Endpoints by area</caption>
            <thead>
              <tr>
                <th scope="col">Area</th>
                <th scope="col">Method and path</th>
                <th scope="col">What it does</th>
                <th scope="col">Who may call it</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Pool</th>
                <td>
                  <code>GET /v1/health</code>
                </td>
                <td>
                  What the pool is, what it holds and whether an operator should look.{" "}
                  <code>HEAD</code> answers the same status and headers with no body.
                </td>
                <td>Anyone.</td>
              </tr>
              <tr>
                <th scope="row">Proposals</th>
                <td>
                  <code>GET /v1/proposals</code>
                </td>
                <td>
                  A treasury's proposals, newest first, without labels. Query: <code>treasury</code>{" "}
                  (required), <code>status</code> (<code>open</code>, or statuses separated by
                  commas), <code>limit</code> (1 to 100, default 25) and <code>cursor</code>.
                </td>
                <td>Anyone; a read token when the treasury is private.</td>
              </tr>
              <tr>
                <th scope="row">Proposals</th>
                <td>
                  <code>POST /v1/proposals</code>
                </td>
                <td>Store a proposal a current signer made.</td>
                <td>
                  A proposer proof in the body: <code>ed25519</code>, <code>approval</code> or{" "}
                  <code>webauthn</code>.
                </td>
              </tr>
              <tr>
                <th scope="row">Proposals</th>
                <td>
                  <code>GET /v1/proposals/{"{id}"}</code>
                </td>
                <td>
                  One proposal with everything needed to verify it. The id is 64 hex characters.
                </td>
                <td>Anyone; a read token when the treasury is private.</td>
              </tr>
              <tr>
                <th scope="row">Proposals</th>
                <td>
                  <code>POST /v1/proposals/{"{id}"}/approvals</code>
                </td>
                <td>Add one signer's approval session, their signatures over the chunks.</td>
                <td>
                  The signatures, which the pool verifies; a read token when the treasury is
                  private.
                </td>
              </tr>
              <tr>
                <th scope="row">Proposals</th>
                <td>
                  <code>POST /v1/proposals/{"{id}"}/executions</code>
                </td>
                <td>
                  Tell the pool a chunk's transaction (<code>chunk</code>, <code>txHash</code>),
                  which it reads from the chain itself. Answers 202 while the chain does not show
                  the transaction yet.
                </td>
                <td>Anyone with the hash; a read token when the treasury is private.</td>
              </tr>
              <tr>
                <th scope="row">Proposals</th>
                <td>
                  <code>POST /v1/proposals/{"{id}"}/cancel</code>
                </td>
                <td>
                  Remove a proposal from this pool. It does not unsign an approval somebody already
                  holds.
                </td>
                <td>The proof of its creator or of a current signer.</td>
              </tr>
              <tr>
                <th scope="row">Proposals</th>
                <td>
                  <code>POST /v1/proposals/{"{id}"}/withdraw</code>
                </td>
                <td>Remove the caller's own approval from the pool's record.</td>
                <td>The approver's own proof.</td>
              </tr>
              <tr>
                <th scope="row">Proposals</th>
                <td>
                  <code>GET /v1/transactions/{"{hash}"}</code>
                </td>
                <td>Proposals with a chunk behind this transaction.</td>
                <td>Anyone; a read token when the treasury is private.</td>
              </tr>
              <tr>
                <th scope="row">Books</th>
                <td>
                  <code>POST /v1/treasuries</code>
                </td>
                <td>
                  Ask the pool to keep the books of a treasury (<code>treasury</code>, and
                  optionally <code>fromLedger</code> and <code>creationTx</code>).
                </td>
                <td>
                  Limited per address. A change without a creation proof needs a current signer's
                  proof (<code>proof</code> and <code>at</code>).
                </td>
              </tr>
              <tr>
                <th scope="row">Books</th>
                <td>
                  <code>GET /v1/treasuries/{"{address}"}/books</code>
                </td>
                <td>Where the pool's books of a treasury stand.</td>
                <td>Anyone; a read token when the treasury is private.</td>
              </tr>
              <tr>
                <th scope="row">Books</th>
                <td>
                  <code>GET /v1/treasuries/{"{address}"}/movements</code>
                </td>
                <td>
                  The movements the pool has read, a page at a time (<code>asset</code>,{" "}
                  <code>after</code>, <code>limit</code> up to 1000).
                </td>
                <td>Anyone; a read token when the treasury is private.</td>
              </tr>
              <tr>
                <th scope="row">Books</th>
                <td>
                  <code>GET /v1/treasuries/{"{address}"}/statement</code>
                </td>
                <td>
                  The statement, proved against the chain when asked. A book larger than the pool
                  builds a statement for is refused with 413 and <code>too_large</code>, and the
                  message names <code>carried books ADDRESS --direct</code>, which builds the same
                  statement on your own machine.
                </td>
                <td>Anyone; a read token when the treasury is private.</td>
              </tr>
              <tr>
                <th scope="row">Events</th>
                <td>
                  <code>GET /v1/treasuries/{"{address}"}/feed.atom</code>
                </td>
                <td>The treasury's recent events as an Atom 1.0 feed, numbers only.</td>
                <td>
                  Anyone; a feed token in the <code>token</code> query value, or a bearer token,
                  when the treasury is private.
                </td>
              </tr>
              <tr>
                <th scope="row">Events</th>
                <td>
                  <code>GET /v1/treasuries/{"{address}"}/events</code>
                </td>
                <td>
                  The newest events first, or with <code>after</code> (a <code>seq</code>) the ones
                  since, oldest first. <code>limit</code> is 1 to 100.
                </td>
                <td>Anyone; a read token when the treasury is private.</td>
              </tr>
              <tr>
                <th scope="row">Webhooks</th>
                <td>
                  <code>GET /v1/treasuries/{"{address}"}/webhooks</code>
                </td>
                <td>The treasury's webhooks, never a URL or a secret.</td>
                <td>Anyone; a read token when the treasury is private.</td>
              </tr>
              <tr>
                <th scope="row">Webhooks</th>
                <td>
                  <code>POST /v1/treasuries/{"{address}"}/webhooks</code>
                </td>
                <td>
                  Register a webhook. A <code>json</code> hook's signing secret is shown once.
                </td>
                <td>A current signer's proof.</td>
              </tr>
              <tr>
                <th scope="row">Webhooks</th>
                <td>
                  <code>
                    DELETE /v1/treasuries/{"{address}"}/webhooks/{"{hookId}"}
                  </code>
                </td>
                <td>Remove a webhook by its id (32 hex characters).</td>
                <td>A current signer's proof.</td>
              </tr>
              <tr>
                <th scope="row">Private reads</th>
                <td>
                  <code>POST</code> and <code>DELETE /v1/treasuries/{"{address}"}/private</code>
                </td>
                <td>
                  A current signer turns private reads on, or off, which revokes every read token.
                </td>
                <td>A current signer's proof.</td>
              </tr>
              <tr>
                <th scope="row">Private reads</th>
                <td>
                  <code>GET /v1/treasuries/{"{address}"}/read-tokens</code>
                </td>
                <td>The treasury's read tokens, never a secret.</td>
                <td>A valid read token of this treasury (see below).</td>
              </tr>
              <tr>
                <th scope="row">Private reads</th>
                <td>
                  <code>POST /v1/treasuries/{"{address}"}/read-tokens</code>
                </td>
                <td>
                  A current signer issues a read token: <code>kind</code> (<code>bearer</code> or{" "}
                  <code>feed</code>) and <code>lifetimeSeconds</code>.
                </td>
                <td>A current signer's proof.</td>
              </tr>
              <tr>
                <th scope="row">Private reads</th>
                <td>
                  <code>
                    DELETE /v1/treasuries/{"{address}"}/read-tokens/{"{tokenId}"}
                  </code>
                </td>
                <td>
                  A current signer revokes one read token by its public id (16 hex characters).
                </td>
                <td>A current signer's proof.</td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <h3>Proofs</h3>
        <p>
          An action on a treasury is proved by a current signer with an <code>ActionProof</code>,
          which is a message signature by a G key (the SEP-53 form, with the prefix{" "}
          <code>Stellar Signed Message:</code> and a line break) or a passkey assertion, over a
          message that names the action, the network, the treasury and the time <code>at</code>. The
          pool refuses a proof whose time is far from its own clock and accepts each proof once.
        </p>
        <p>
          The proposal list, a single proposal, the books, the movements, the statement and the feed
          return an <code>ETag</code>; send it back in <code>If-None-Match</code> and the answer is
          304 when nothing changed.
        </p>
      </>
    ),
  },
  {
    id: "worked-request",
    title: "A worked request",
    body: (
      <>
        <p>
          The spec carries no recorded example bodies, so this shows a real request, with the public
          example treasury's address from the README, and the response as the shape the schema
          gives, not as a recorded answer.
        </p>
        <CodeBlock
          label="Request: the open proposals of the example treasury"
          code={`curl "https://motion-carried-production.up.railway.app/v1/proposals?treasury=CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H&status=open&limit=25"`}
        />
        <CodeBlock
          label="Response: the shape of PoolList (types, not values)"
          code={`200 OK     ETag: changes when the answer does
{
  "items": [
    {
      "id": string,          64 hex characters
      "kind": "smart" | "classic",
      "status": string,      collecting, ready, executing, partially-executed or an ended status
      "treasury": string,
      "network": string,     "testnet" or "mainnet"
      "creator": string,
      "createdAt": integer,  unix seconds
      "expiry": object,      { "unit": "ledger" | "time", "value": integer }
      "purpose": string,     payout, governance or maintenance
      "chunks": integer,
      "executed": integer,
      "approvers": integer,
      "version": integer,
      "number": integer      optional: the pool's running number, not signed
    }
  ],
  "next": string             optional: pass it as cursor for the next page
}`}
        />
        <p>
          The list holds summaries. To check a proposal, ask for it by id with{" "}
          <code>GET /v1/proposals/{"{id}"}</code>: the answer holds the proposal, the proposer's
          proof, a <code>version</code> that rises on every change (it is the ETag), the pool's
          running <code>number</code> (not signed) and <code>serverTime</code>. Verify it yourself;
          the pool's own status is only a hint.
        </p>
      </>
    ),
  },
  {
    id: "read-tokens",
    title: "Read tokens",
    body: (
      <>
        <p>
          A treasury's proposals, books and events are readable by anyone who knows its address
          unless a signer turned private reads on. Then every read needs a read token that a current
          signer issued. A request without a valid token is answered exactly as for a treasury the
          pool knows nothing about, so a refusal never says that the address is private. For the
          same reason <code>GET .../read-tokens</code> answers 200 with an empty list, not an error,
          when the treasury has no private reads, when the request has no valid token and when the
          treasury is unknown.
        </p>
        <h3>How a token is sent</h3>
        <ul>
          <li>
            A <strong>bearer token</strong> reads everything of one treasury. Send it in the{" "}
            <code>Authorization</code> header as <code>Bearer TOKEN</code>. A request may carry up
            to eight tokens, separated by commas, for reads across several private treasuries. The
            writes that act on a proposal of a private treasury (approvals, executions, cancel,
            withdraw) take the token the same way.
          </li>
          <li>
            A <strong>feed token</strong> reads the Atom feed and nothing else. Because a feed
            reader cannot send a header, it goes in the URL, in the <code>token</code> query value
            of <code>feed.atom</code>.
          </li>
        </ul>
        <CodeBlock
          label="The shape of a token (from the pool's own pattern)"
          code={`mcr_<16 hex>_<64 hex>     bearer: the public id, then the secret
mcf_<16 hex>_<64 hex>     feed

Authorization: Bearer mcr_<16 hex>_<64 hex>
GET /v1/treasuries/ADDRESS/feed.atom?token=mcf_<16 hex>_<64 hex>`}
        />
        <h3>Issue, lifetime and revoke</h3>
        <p>
          A current signer issues a token with <code>POST .../read-tokens</code>, naming the{" "}
          <code>kind</code> and <code>lifetimeSeconds</code>, a whole number of seconds that is at
          least 1 and at most 90 days. The command line's default is 30 days. The pool stores the
          SHA-256 of the secret and answers once with the token, so the secret is never shown again.
          The proof is a signature over this message, with <code>ACTION</code> one of{" "}
          <code>on</code>, <code>off</code>, <code>issue</code> or <code>revoke</code>, and{" "}
          <code>TARGET</code> <code>none</code> for on and off, <code>KIND:SECONDS</code> for issue
          and the token's id for revoke:
        </p>
        <CodeBlock
          label="The message a signer signs to change private reads"
          code={`Motion Carried ACTION private reads TARGET on NETWORK for TREASURY at UNIX_SECONDS`}
        />
        <p>
          A token stops working when it expires, when it is revoked, when private reads are turned
          off, and when the signer who issued it is no longer a signer of the treasury: the pool
          looks at the chain again and ends the token only when the absence is certain. A token
          listing (<code>ReadTokenInfo</code>) holds the public <code>id</code>, the{" "}
          <code>kind</code>, the <code>issuer</code>, <code>issuedAt</code>, <code>expiresAt</code>{" "}
          and, when revoked, <code>revokedAt</code>, never the secret.
        </p>
        <p>
          For what this means for a team, and how the web app keeps a token in a browser, see{" "}
          <TextLink href="/docs/private-treasuries">Private treasuries</TextLink>.
        </p>
      </>
    ),
  },
  {
    id: "webhooks",
    title: "Webhooks",
    body: (
      <>
        <p>
          A current signer registers a webhook with <code>POST .../webhooks</code>. The body carries
          the <code>url</code>, a <code>format</code> of <code>json</code>, <code>slack</code> or{" "}
          <code>discord</code>, an optional <code>events</code> list (leave it out to receive every
          type), <code>includeLabels</code> (whether a proposal's label may be sent) and the proof.
          The answer is 201 with the hook's public record (<code>id</code>, <code>fingerprint</code>{" "}
          of host and tag, <code>status</code> active or disabled, and the last delivery). For a{" "}
          <code>json</code> hook it also holds a <code>secret</code>, shown once. Each registration
          makes a new secret.
        </p>
        <h3>The events</h3>
        <p>
          <code>proposal.created</code>, <code>approval.added</code>,{" "}
          <code>approval.withdrawn</code>, <code>proposal.ready</code>, <code>chunk.executed</code>,{" "}
          <code>proposal.executed</code>, <code>chunk.consumed</code>, <code>proposal.stopped</code>
          , <code>proposal.expired</code>, <code>proposal.invalidated</code>,{" "}
          <code>proposal.cancelled</code>, <code>webhook.changed</code> and{" "}
          <code>access.changed</code>. An event holds numbers only: a <code>seq</code>, a stable 32
          hex character <code>id</code>, the type, the network, the treasury, the proposal (empty
          for a treasury event), its short form, the time, and where they apply a ledger, a
          transaction, approvals (<code>have</code> and <code>need</code>) and chunks (
          <code>done</code> and <code>total</code>). No payee, amount or label is part of an event.
        </p>
        <h3>A signed delivery</h3>
        <p>
          A <code>json</code> delivery is a POST whose body is the canonical JSON of{" "}
          <code>{"{ event, label?, link? }"}</code>. It carries these headers:
        </p>
        <dl>
          <dt>
            <code>x-mc-event-id</code>
          </dt>
          <dd>The event's id. The same transition always has the same id.</dd>
          <dt>
            <code>x-mc-event-type</code>
          </dt>
          <dd>The event's type.</dd>
          <dt>
            <code>x-mc-delivery-attempt</code>
          </dt>
          <dd>Which attempt this is, starting at 1.</dd>
          <dt>
            <code>x-mc-timestamp</code>
          </dt>
          <dd>Unix seconds when the delivery was made.</dd>
          <dt>
            <code>x-mc-signature</code>
          </dt>
          <dd>
            <code>v1=</code> and the hex HMAC-SHA256 with the secret (as text) of{" "}
            <code>{"<timestamp>.<body>"}</code>. Sent for <code>json</code> deliveries only:{" "}
            <code>slack</code> and <code>discord</code> deliveries are not signed.
          </dd>
        </dl>
        <CodeBlock
          label="What a receiver recomputes"
          code={`signature = "v1=" + hex( HMAC_SHA256( key = secret, message = timestamp + "." + body ) )

body is the exact text received, before any JSON parsing.
Compare in constant time. Refuse a timestamp far from your clock
(the library's verifier allows 300 seconds by default) and keep the
x-mc-event-id values you have seen if you want "never twice".`}
        />
        <p>
          <code>verifyWebhookSignature</code> in <code>@motion-carried/core</code> (
          <code>packages/core/src/pool/webhook-verify.ts</code>) does this with no Node modules, so
          it runs in a browser, an edge function or a Node server. A small receiver built on it is{" "}
          <code>scripts/webhook-receiver.ts</code>, run with{" "}
          <code>npm run webhook:receive -- --secret-file FILE</code>.
        </p>
        <h3>Delivery and retries</h3>
        <p>
          A 2xx answer is a success. A 429, a 408 or a 5xx answer, a timeout or a failed connection
          is tried again after growing pauses (at least 30 seconds, 2 minutes, 10 minutes, 1 hour
          and 6 hours), and then given up. A 404 or 410 disables the hook. Any other answer, a
          redirect included, ends that delivery. Deliveries to one receiver are also rate limited.
        </p>
      </>
    ),
  },
  {
    id: "webhook-targets",
    title: "Where a webhook may point",
    body: (
      <>
        <p>
          A webhook address is chosen by whoever registers it, and the pool sits next to a private
          network, so everything the pool does to reach a webhook goes through one guard (
          <code>packages/pool/src/ssrf.ts</code>). The same checks run at registration and again on
          every delivery.
        </p>
        <ul>
          <li>
            The URL is <code>https</code>, on port 443, without a user name or password, at most 512
            characters, with no spaces or control characters.
          </li>
          <li>
            The host is a name, never an IP address in any notation (decimal, octal, hex and
            bracketed forms are refused), has a dot, is not <code>localhost</code> and does not end
            in a local suffix such as <code>.local</code>, <code>.internal</code>, <code>.lan</code>{" "}
            or <code>.corp</code>.
          </li>
          <li>
            The name is resolved once per delivery, under its own deadline. Every answer must be a
            public address: private, loopback, link-local (where cloud metadata lives),
            carrier-grade NAT, documentation, multicast and reserved ranges are refused, as are the
            IPv6 forms that embed them.
          </li>
          <li>
            The connection is made to one of those vetted addresses, so a DNS answer cannot change
            between the check and the connection.
          </li>
          <li>
            No redirect is followed, at most a kilobyte of the answer is read, and the whole attempt
            has a deadline.
          </li>
        </ul>
        <Callout tone="limit">
          The guard keeps a webhook away from private addresses. It does not stop a registered URL
          from receiving the pool's posts, which is why there are limits on how many webhooks a
          treasury may have and how often one receiver is sent to.
        </Callout>
      </>
    ),
  },
  {
    id: "errors",
    title: "Errors",
    body: (
      <>
        <p>Every refusal has one format, and the HTTP status says the class of it.</p>
        <CodeBlock
          label="The error body"
          code={`{
  "error": {
    "code": string,       one of the codes below
    "message": string,    a sentence for a person
    "details": object     optional: numbers that go with some refusals
  }
}`}
        />
        <p>
          The codes are <code>bad_request</code>, <code>proof_required</code>,{" "}
          <code>proof_invalid</code>, <code>not_a_signer</code>, <code>not_found</code>,{" "}
          <code>wrong_state</code>, <code>too_large</code>, <code>invalid_proposal</code>,{" "}
          <code>invalid_approval</code>, <code>invalid_execution</code>,{" "}
          <code>invalid_webhook</code>, <code>rate_limited</code>, <code>chain_unavailable</code>{" "}
          and <code>internal</code>. The statuses each route can answer are listed per route in{" "}
          <code>openapi.json</code>.
        </p>
        <ul>
          <li>
            <code>rate_limited</code> is a 429 with a <code>retry-after</code> header, in seconds.
            The pool limits reads, writes, new proposals, registrations and webhook changes, per
            address and for the pool as a whole.
          </li>
          <li>
            <code>too_large</code> is also the answer to a statement request for a book bigger than
            the pool builds a statement for, with a 413.
          </li>
          <li>
            A 304 with no body means the <code>ETag</code> you sent is still current.
          </li>
        </ul>
      </>
    ),
  },
];
