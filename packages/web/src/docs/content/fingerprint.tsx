import { Callout, CodeBlock, TextLink } from "../../design/kit/index.js";
import { FingerprintBuild } from "../diagrams.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "two-values",
    title: "Two values from the same bytes",
    body: (
      <>
        <p>
          A proposal carries two hashes that do different jobs, and both are recomputed from the
          proposal's own bytes by whoever holds them, never taken on trust.
        </p>
        <ul>
          <li>
            The <strong>proposal id</strong> names the whole record. It is the SHA-256 of the
            canonical JSON of everything that is fixed when the proposal is made, so a pool cannot
            change any of it and keep the id.
          </li>
          <li>
            The <strong>digest</strong> (what the product shows as the fingerprint) is what each
            signer of a smart treasury approves. It is the SHA-256 of a small structure that holds
            the treasury, the rule ids and the signature payload the network derives from the
            authorization entry, which in turn commits to the call tree, so to the token, the payee
            and the amount.
          </li>
        </ul>
        <p>
          The id commits to the digest, because the digest is a field of every smart chunk the id
          covers. The digest does not depend on the id. Both are built in the code of the shared
          library, <code>packages/core</code>, and the same construction is written a second time in
          Rust for the independent check.
        </p>
        <FingerprintBuild />
        <Callout tone="note">
          A classic multisig treasury has no digest of this kind. Its signers sign the transaction
          hash, and the chunk stores it as <code>txHash</code>. The id is built the same way for
          both kinds.
        </Callout>
      </>
    ),
  },
  {
    id: "the-digest",
    title: "The digest a signer approves",
    body: (
      <>
        <p>
          A smart chunk (<code>SmartProposal</code> in <code>accounts/proposal.ts</code>) stores an
          unsigned account authorization entry, as base64 XDR, with its expiry ledger already set.
          Everything else is derived from it in three steps.
        </p>
        <ol>
          <li>
            <strong>The signature payload.</strong> The hash the network itself computes for the
            entry: the SHA-256 of the XDR of a <code>HashIdPreimage</code>. The preimage holds the
            network id (the SHA-256 of the network passphrase), the entry's nonce, its signature
            expiration ledger and the invocation tree. For address-bound (v2) credentials the
            preimage is the variant that also holds the address; for the older address credentials
            it is the plain variant. The code calls the SDK's{" "}
            <code>buildAuthorizationEntryPreimage</code> for this (<code>signaturePayload</code> in{" "}
            <code>accounts/digest.ts</code>); the Rust checker builds the same two variants from the
            official XDR types.
          </li>
          <li>
            <strong>The preimage value.</strong> A Soroban map with three symbol keys, written in
            the alphabetical order the host requires: <code>account</code> (the treasury's address),{" "}
            <code>context_rule_ids</code> (a vector of <code>u32</code>, one rule id per
            authorization context of the call, in tree order) and <code>signature_payload</code> (32
            bytes). The rule ids are not in the unsigned entry, because the signers choose them, so
            the chunk stores them as <code>ruleIds</code>.
          </li>
          <li>
            <strong>The digest.</strong> The SHA-256 of the XDR of that map (<code>authDigest</code>{" "}
            in <code>accounts/digest.ts</code>). This is the scheme of OpenZeppelin's
            stellar-accounts 0.8.0 and the only one the product computes: the account code the chunk
            names must be the supported one, or the proposal is refused.
          </li>
        </ol>
        <CodeBlock
          label="The construction, in the order it is built"
          code={`payload  = SHA-256( XDR( HashIdPreimage ) )
           HashIdPreimage holds: network id = SHA-256(network passphrase),
           nonce, signature expiration ledger, invocation tree,
           and, for address-bound (v2) credentials, the address

preimage = ScVal map, keys in this order:
           account            address of the treasury
           context_rule_ids   vector of u32, one per authorization context
           signature_payload  32 bytes (the payload above)

digest   = SHA-256( XDR( preimage ) )      32 bytes, stored as lower case hex`}
        />
        <p>
          The chunk stores the payload, the digest and the preimage (base64 XDR) only for
          convenience. <code>verifySmartProposal</code> re-derives all three from the entry and
          refuses the proposal when any stored value differs. It also refuses it when the number of
          rule ids differs from the number of authorization contexts in the entry, or when the call
          the chunk states is not the root call the entry authorizes.
        </p>
        <p>
          The account contract computes the same value itself in its <code>auth_digest</code>{" "}
          function. <code>crossCheckDigest</code> calls it in a read-only simulation and compares
          the answer with the local digest; a mismatch means the account code is not what the
          registry believes it is.
        </p>
      </>
    ),
  },
  {
    id: "what-is-signed",
    title: "What a signer signs",
    body: (
      <>
        <p>The digest is the only thing a smart treasury's signer approves.</p>
        <ul>
          <li>
            An <strong>Ed25519 signer</strong> signs the 32 digest bytes directly. The library
            derives the digest from the proposal after verifying it; there is deliberately no
            function that signs a digest someone hands it (<code>accounts/approvals.ts</code>).
          </li>
          <li>
            A <strong>passkey signer</strong> approves through WebAuthn: the challenge of the
            assertion must equal the digest, written as base64url (
            <code>verifyWebAuthnAssertion</code> in <code>accounts/webauthn.ts</code> refuses any
            other challenge). The passkey dialog itself shows no payment details, which is why the
            device shows the decode, and the short fingerprint below, before it asks.
          </li>
        </ul>
        <p>
          Because the payload covers the invocation tree, a signature over the digest is a signature
          over exactly the calls that were decoded: changing the payee or the amount in a pool's
          answer changes the entry, so the payload, so the digest, and the device's recomputation no
          longer matches what the pool said.
        </p>
      </>
    ),
  },
  {
    id: "the-id",
    title: "The proposal id",
    body: (
      <>
        <p>
          The id is <code>proposalId</code> in <code>proposals/model.ts</code>: the SHA-256 of the
          UTF-8 bytes of the canonical JSON (<code>proposals/canonical.ts</code>) of the proposal's{" "}
          <code>immutablePart</code>, as 64 lower case hex characters.
        </p>
        <CodeBlock
          label="What the id covers"
          code={`version
kind        "smart" or "classic"
network
treasury
creator     a claim of the drafter, not an authenticated fact
createdAt   unix seconds
expiry      { unit: "ledger" | "time", value }
chunks      the signable of each chunk, in order
label       free text of the drafter, when there is one
headroom    the spending check recorded at creation, when there is one`}
        />
        <p>
          A smart chunk's signable is the whole <code>SmartProposal</code>: version, network,
          account, account code hash, the call (contract, function and the arguments as base64 XDR),
          the rule ids, the expiry ledger, the account entry, the payload, the digest and the
          preimage. A classic chunk's signable holds the account, the passphrase, the unsigned
          transaction envelope, its hash, its sequence number and its time bounds.
        </p>
        <p>
          The id does <strong>not</strong> cover the approvals, the status, the history or the state
          of each chunk. Those change over the life of the proposal and are checked on their own:
          each approval is a signature over a digest, so it is verified against the digest, not
          against the id.
        </p>
        <h3>Canonical JSON</h3>
        <ul>
          <li>Object keys are sorted by UTF-16 code unit, the order of RFC 8785.</li>
          <li>There is no whitespace.</li>
          <li>
            Numbers are whole numbers only (safe integers); anything else throws, so values that are
            not whole numbers, such as amounts, travel as text.
          </li>
          <li>Fields whose value is undefined are left out.</li>
          <li>Strings are written as JSON strings.</li>
        </ul>
        <p>
          Two clients holding the same data therefore produce the same text and the same id.{" "}
          <code>verifyProposal</code> recomputes the id and refuses the proposal when it differs
          from the one it carries ("The id does not match the proposal's contents"). It also refuses
          a proposal whose text looks like a secret key.
        </p>
      </>
    ),
  },
  {
    id: "who-recomputes",
    title: "Who recomputes it",
    body: (
      <>
        <ul>
          <li>
            <strong>The pool</strong> verifies a proposal before it stores it and checks every
            approval it accepts. It is still not trusted by anyone else.
          </li>
          <li>
            <strong>The device</strong> runs <code>verifyPoolProposal</code> on every proposal a
            pool answers with: the id, every payload and digest, every approval and the proposer's
            proof are recomputed, and a mismatch throws a "pool tampered" refusal. A proposal page
            has a closed section, "Watch this device refuse a lying pool", that lets anyone watch
            this happen on an altered copy of the pool's own answer.
          </li>
          <li>
            <strong>The independent checker</strong>, written in Rust in{" "}
            <code>contracts/digest-check</code>, computes the payload and the digest again from the
            same bytes, and the classic transaction hash as well. The command line asks a native
            program and the web app asks the same program compiled to WebAssembly. See{" "}
            <TextLink href="/docs/independent-checker">The independent checker</TextLink>.
          </li>
        </ul>
        <p>
          Every implementation runs one published file of vectors,{" "}
          <code>contracts/digest-check/vectors.json</code>, each in its own test (
          <code>packages/core/src/vectors.test.ts</code> and{" "}
          <code>contracts/digest-check/tests/vectors.rs</code> among them). The file lists inputs
          and the answers the library gives; a change that moves an answer regenerates it with{" "}
          <code>npm run vectors</code>.
        </p>
        <Callout tone="limit">
          The checker proves that two implementations agree on the bytes. It does not prove that the
          site serving the page and the checker was not changed together, because both come from the
          same site. Verifying from a clone is the way around that.
        </Callout>
      </>
    ),
  },
  {
    id: "short-fingerprint",
    title: "The short fingerprint",
    body: (
      <>
        <p>
          To compare a digest between two devices, or read it aloud, the decode shows a short form:{" "}
          <code>digestFingerprint</code> in <code>accounts/proposal.ts</code> takes the first 16 hex
          characters of the digest and writes them as four groups of four, separated by spaces. For
          a classic proposal the same function is applied to the transaction hash.
        </p>
        <p>
          It is a reading aid. The chain and the checks always use the whole 32 bytes. The{" "}
          <TextLink href="/verify">Verify</TextLink> page recomputes a proposal from its own
          contents on your device, and <TextLink href="/docs/verify">the Verify topic</TextLink>{" "}
          says how to use it.
        </p>
      </>
    ),
  },
];
