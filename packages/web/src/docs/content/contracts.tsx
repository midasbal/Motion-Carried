import { Callout, CodeBlock, DocsTable, Stat, StatRow, TextLink } from "../../design/kit/index.js";
import type { DocSection } from "../types.js";

export const sections: readonly DocSection[] = [
  {
    id: "our-contracts",
    title: "Our two contracts",
    body: (
      <>
        <p>
          Motion Carried ships two Soroban contracts of its own, both in <code>contracts/</code> and
          both deployed on the Stellar test network. Neither has an admin or an upgrade path. The
          product relies on each by the hash of its code: a contract at any address counts only when
          the code it runs is the pinned build.
        </p>
        <DocsTable label="The two contracts Motion Carried deploys">
          <table>
            <caption>Our contracts on the test network</caption>
            <thead>
              <tr>
                <th scope="col">Contract</th>
                <th scope="col">Address</th>
                <th scope="col">Code hash (sha256 of the wasm)</th>
                <th scope="col">What it does</th>
                <th scope="col">Where it is pinned</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Standing order policy</th>
                <td>
                  <code>CD52FNCPNXNVLVORXSEAFEKERU2UPPUPCH5SFGXJAUVR2OQSAOZBZ2VM</code>
                </td>
                <td>
                  <code>855c61b7dd0ab3f9a8865b8b1420563079aca861f76cfa698530add8bb02865a</code>
                </td>
                <td>
                  An account policy that lets anyone send one exact payment once per period, for a
                  fixed number of payments.
                </td>
                <td>
                  Address and hash: <code>packages/core/src/orders/pin.ts</code>
                </td>
              </tr>
              <tr>
                <th scope="row">Batch contract</th>
                <td>
                  <code>CDVOUCY3X76GLF2XNQLBROWH4UN2YJR4PG5GOFFKSQ3SLDJIEGXNPAET</code>
                </td>
                <td>
                  <code>0117ad899cf91d63cc308fac7907771bbda6f9edc62a37b264331a9153f84a5f</code>
                </td>
                <td>
                  Pays many recipients in one token in one call, one authorization context per
                  payment.
                </td>
                <td>
                  Hash: <code>BATCH_WASM_HASHES</code> in{" "}
                  <code>packages/core/src/accounts/registry.ts</code>. The address is the one the
                  README lists.
                </td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <StatRow label="Stable facts about the two contracts">
          <Stat
            value="50"
            unit="payments"
            label="The most one batch call pays"
            source="contracts/batch/src/lib.rs"
            tone="blue"
          />
          <Stat
            value="1,000"
            unit="payments"
            label="The most one standing order holds"
            source="contracts/standing-order/src/lib.rs"
            tone="blue"
          />
          <Stat
            value="60"
            unit="seconds"
            label="The shortest period of a standing order"
            source="contracts/standing-order/src/lib.rs"
            tone="amber"
          />
          <Stat
            value="15,567"
            unit="bytes"
            label="The size of the pinned standing order code"
            source="packages/core/src/orders/pin.ts"
            tone="green"
          />
        </StatRow>
        <p>
          Both rebuild byte for byte to the deployed code hashes. The toolchain, the command and the
          hash of each build are recorded in{" "}
          <code>contracts/artifacts/motion_carried_batch.toolchain.json</code> and{" "}
          <code>contracts/artifacts/motion_carried_standing_order.toolchain.json</code>, next to the
          built wasm files. A public item's doc comment is part of a contract's embedded spec, so
          the sources describe their public items with plain comments: changing a doc line would
          change the code hash.
        </p>
        <Callout tone="note">
          The batch contract is stateless, and the account creation deploys an instance of the
          pinned build for a treasury unless you name one, so the product pins it by code and not by
          address. The address above is one deployed instance, taken from the README.
        </Callout>
      </>
    ),
  },
  {
    id: "standing-order-policy",
    title: "The standing order policy",
    body: (
      <>
        <p>
          The policy is installed on one context rule of a treasury. The rule is scoped to one
          token, has no signers and has this policy as its only policy. Nobody holds a key for it:
          the payee, a keeper or a stranger sends the transaction, and only the order's payment is
          possible. The treasury's own governance adds the rule (so signers approve an order once)
          and removes it to end the order.
        </p>
        <CodeBlock
          label="Entry points (contracts/standing-order/src/lib.rs)"
          code={`install(params, context_rule, smart_account)
    called by the account when the rule is added; stores the order
enforce(context, authenticated_signers, context_rule, smart_account)
    called by the account from its authorization check, for every
    context the rule is named for; refuses by failing, and counts the payment
uninstall(context_rule, smart_account)
    called by the account when the rule or the policy is removed;
    never fails for a missing order
get_order(context_rule_id, smart_account) -> Order
    a pure read that writes nothing`}
        />
        <h3>The order</h3>
        <dl>
          <dt>
            <code>StandingOrderParams</code>
          </dt>
          <dd>
            <code>payee</code> (a muxed address, matched exactly with its memo id),{" "}
            <code>amount</code> (base units of the token), <code>period_seconds</code>,{" "}
            <code>payments</code> and <code>first_due</code> (the ledger close time from which the
            first payment may be sent).
          </dd>
          <dt>
            <code>Order</code>
          </dt>
          <dd>
            <code>token</code>, <code>payee</code>, <code>amount</code>, <code>period_seconds</code>
            , <code>payments</code>, <code>payments_left</code> and <code>next_due</code>. Kept in
            persistent storage under <code>StorageKey::Order</code>, one per account and rule.
          </dd>
        </dl>
        <h3>What enforce decides</h3>
        <ul>
          <li>
            The call must be a <code>transfer</code> of the order's token with three arguments, from
            the account, to the order's payee, for the order's amount.
          </li>
          <li>
            The ledger's close time must not be before <code>next_due</code>.
          </li>
          <li>
            After a payment the next one is due one full period after the close time it was sent at,
            so two payments are never closer than a period, and a missed period is not caught up.
          </li>
          <li>
            One standing order payment per account per ledger is allowed. The policy records the
            ledger of an account's last payment in temporary storage for this.
          </li>
          <li>
            The signers the account verified are ignored on purpose: a signer may pay nothing a
            stranger may not.
          </li>
        </ul>
        <h3>Errors and events</h3>
        <p>
          Every failure is a contract error. The codes are <code>NotInstalled 3300</code>,{" "}
          <code>AlreadyInstalled 3301</code>, <code>OnlyCallContractAllowed 3302</code>,{" "}
          <code>NotAllowed 3303</code>, <code>WrongPayee 3304</code>, <code>WrongAmount 3305</code>,{" "}
          <code>InvalidOrder 3306</code>, <code>RuleHasSigners 3307</code>,{" "}
          <code>RuleHasOtherPolicies 3308</code>, <code>Finished 3309</code>,{" "}
          <code>NotDue 3310</code>, <code>OncePerLedger 3311</code>, <code>MathOverflow 3312</code>{" "}
          and <code>BeyondEntryLifetimeLimit 3313</code>. It publishes{" "}
          <code>StandingOrderAdded</code>, <code>StandingOrderPaid</code> and{" "}
          <code>StandingOrderRemoved</code>. It has no admin, no upgrade path and calls no other
          contract.
        </p>
        <h3>Rent</h3>
        <p>
          The order entry is extended when it is installed and on every payment, to the span until
          the next due time plus a margin of fourteen days of ledgers, never beyond the network's
          maximum. A read never extends it, and anyone can extend it with the network's own extend
          operation. The policy refuses an order whose first wait or period is longer than the
          network lets an entry live. See <TextLink href="/docs/rent">Rent</TextLink> and{" "}
          <TextLink href="/docs/standing-orders">Standing orders</TextLink>.
        </p>
        <p>
          The pinned deployment is a single shared instance on the test network, made by a throwaway
          key. There is no address for the main network: the product only reads there, and a path
          that needs the policy there says it is not deployed and never guesses an address.
        </p>
      </>
    ),
  },
  {
    id: "batch-contract",
    title: "The batch contract",
    body: (
      <>
        <CodeBlock
          label="The one function (contracts/batch/src/lib.rs)"
          code={`batch_transfer(token: Address, from: Address, payments: Vec<Payment>)

Payment { to: MuxedAddress, amount: i128 }

Errors: EmptyBatch 1, BatchTooLarge 2 (more than 50 entries), InvalidAmount 3`}
        />
        <p>
          <code>from</code> authorizes the call once. Each token transfer is a sub-invocation that{" "}
          <code>from</code> authorizes in the same transaction, so a smart account sees one
          authorization context per payment and applies its rules, its signers and its spending
          limit, to every payment and not to the batch as a whole. All entries are checked before
          the first transfer. A transfer that the token or the account refuses reverts the whole
          transaction, so no payment of a failed batch is kept.
        </p>
        <p>
          The contract has no storage, no admin, no events of its own and no upgrade path. The
          independent checker reads a <code>batch_transfer</code> call from its list and compares it
          with the transfers under it (<code>contracts/digest-check/src/lib.rs</code>).
        </p>
      </>
    ),
  },
  {
    id: "smart-accounts",
    title: "The smart accounts it runs on",
    body: (
      <>
        <p>
          A treasury is an instance of OpenZeppelin's Stellar smart account, stellar-accounts 0.8.0.
          The product operates only accounts whose code hash it has verified; any other hash fails
          closed. The supported one is pinned twice, as <code>accountWasmHash</code> in{" "}
          <code>packages/core/src/testnet-contracts.ts</code> and as a supported entry in{" "}
          <code>packages/core/src/accounts/registry.ts</code>:
        </p>
        <CodeBlock
          label="Account code"
          code={`OpenZeppelin stellar-accounts 0.8.0 (testnet build)
c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1`}
        />
        <p>
          The registry also recognises other account builds and refuses them: two smart account kit
          builds and the 0.7.2 treasury account have a different digest, and a wallet account wraps
          the 0.8.0 digest with admin paths the product has not verified. They can be read, never
          operated.
        </p>
        <h3>The shared contracts a treasury leans on</h3>
        <p>
          The verifiers and policies below are deployed on the test network by others, and can be
          upgraded or replaced behind the same address. Each is pinned by the wasm hash it ran when
          it was reviewed. The hashes were read from the ledger's contract instance entries; the
          addresses are in <code>packages/core/src/testnet-contracts.ts</code> and the hashes in{" "}
          <code>PINNED_TESTNET_CONTRACTS</code> of{" "}
          <code>packages/core/src/accounts/registry.ts</code>.
        </p>
        <DocsTable label="The shared contracts a treasury relies on">
          <table>
            <caption>Shared contracts on the test network</caption>
            <thead>
              <tr>
                <th scope="col">Contract</th>
                <th scope="col">Role</th>
                <th scope="col">Address</th>
                <th scope="col">Wasm hash</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Ed25519 verifier</th>
                <td>Verifier</td>
                <td>
                  <code>CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4</code>
                </td>
                <td>
                  <code>60e8798db610bdaf3370d39ebda56ee1dc2c15ce1c3a9e28b528bfa24a06b477</code>
                </td>
              </tr>
              <tr>
                <th scope="row">WebAuthn verifier</th>
                <td>Verifier</td>
                <td>
                  <code>CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F</code>
                </td>
                <td>
                  <code>e63a030d0f1a1481e36059a4837c433083b33e704c1f9625b7314795b6d72b76</code>
                </td>
              </tr>
              <tr>
                <th scope="row">Threshold policy</th>
                <td>Policy</td>
                <td>
                  <code>CAZ2WFUDXGX265LOEARFEOYYUL6F4BYWXZLGUAWZNJY3MRFPNLSZVS4S</code>
                </td>
                <td>
                  <code>f72a11de6e2d5d2495d98fe61e04cd13544e64156a5a3be83ef8c2e403d14a94</code>
                </td>
              </tr>
              <tr>
                <th scope="row">Weighted threshold policy</th>
                <td>Policy</td>
                <td>
                  <code>CDBYLFLUNPAYGE3AHZSMB4TFWECFCCHX6CJFMFO6HRPKK2W5PFU2LCKE</code>
                </td>
                <td>
                  <code>79b4e299c39c9bfb7a64d03c896b510cee382770714ac9b2f00ee2c9df4c5d13</code>
                </td>
              </tr>
              <tr>
                <th scope="row">Spending limit policy</th>
                <td>Policy</td>
                <td>
                  <code>CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5</code>
                </td>
                <td>
                  <code>9bc17db0a804d6c82231a268c43bac1413650ea92cac0022e0d0a3b66ddc8189</code>
                </td>
              </tr>
            </tbody>
          </table>
        </DocsTable>
        <p>
          The Stellar Asset Contract of the native asset,{" "}
          <code>CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC</code>, is named in the
          same file as the token that <code>native</code> stands for.
        </p>
        <p>
          The pins are enforced where the product relies on these contracts: before a treasury is
          created on them, before a proposal is executed, and as a critical warning in the decode
          when the chain's code is not the pinned one (<code>accounts/pins.ts</code>). An address or
          a hash that is not listed is not trusted, and a check that cannot read the chain counts as
          a failure, not as a pass.
        </p>
      </>
    ),
  },
  {
    id: "treasury-use",
    title: "How a treasury uses them",
    body: (
      <>
        <p>
          Creating a treasury (<code>packages/core/src/accounts/create-run.ts</code>) deploys an
          account from the pinned account code. The constructor takes the signers and the policies.
          Rules are then added on top, and the creation can also deploy a batch contract from the
          pinned hash, or use one you name.
        </p>
        <h3>Signers</h3>
        <ul>
          <li>
            <strong>External</strong>: a verifier contract and key data. With the Ed25519 verifier
            the key data is an Ed25519 public key; with the WebAuthn verifier it is a passkey. A
            signer's identity reads <code>external:VERIFIER:KEYDATA</code> in hex.
          </li>
          <li>
            <strong>Delegated</strong>: another account, for example a G key, that authorizes
            through its own nested entry. It reads <code>delegated:ADDRESS</code>.
          </li>
        </ul>
        <h3>The rules the template creates</h3>
        <p>
          <code>templateRules</code> in <code>accounts/template.ts</code> makes a governance rule
          (scoped to the account itself, with a threshold policy), one payout rule per token (scoped
          to the token, with a threshold policy and, unless it is left out, a spending limit policy
          with a window in ledgers) and, when there is a batch contract, a batch rule (scoped to it,
          with a threshold policy). Thresholds default from the number of signers, by{" "}
          <code>defaultThresholds</code>: from four signers on, a change needs more approvals than a
          payout, and one lost key stops neither.
        </p>
        <h3>A standing order</h3>
        <p>
          A standing order is one more rule: scoped to the token, with no signers and only the order
          policy (<code>orderRuleOf</code> in <code>orders/plan.ts</code>). The signers approve the
          governance change that adds it, and after that the treasury pays on schedule without
          anyone signing each payment.
        </p>
      </>
    ),
  },
  {
    id: "addresses-and-salts",
    title: "Addresses, salts and pins",
    body: (
      <>
        <ul>
          <li>
            <strong>A treasury's address</strong> is decided by the network id, the deployer and a
            salt (<code>contractIdFromSalt</code> in <code>accounts/deploy.ts</code>). The default
            salt is 32 random bytes. A caller that may run the same deployment twice passes the same
            salt both times, so the second run can find the account the first one made. After a
            deployment the product checks that the address the node returned is the one the deployer
            and the salt give, and stops if it is not.
          </li>
          <li>
            <strong>The account code</strong> is pinned by its wasm hash, and is refused when it is
            unknown.
          </li>
          <li>
            <strong>The standing order policy</strong> is pinned by its code hash; a shared
            deployment address is pinned per network, and the main network has none.
          </li>
          <li>
            <strong>The batch contract</strong> is pinned by its code hash only, because an instance
            is deployed for each treasury.
          </li>
          <li>
            <strong>The shared verifiers and policies</strong> are pinned by address and by wasm
            hash. The check that enforces them reads the chain fresh instead of from a short memory.
          </li>
        </ul>
        <Callout tone="limit">
          Only the test network has any of these addresses. The product signs and sends on the test
          network only, and reads the main network.
        </Callout>
        <p>
          How the contracts fit with the pool, the device and the checker is in{" "}
          <TextLink href="/docs/architecture">Architecture</TextLink>, and how to build the
          contracts and run their tests is in{" "}
          <TextLink href="/docs/run-it-yourself">Running it yourself</TextLink>.
        </p>
      </>
    ),
  },
];
