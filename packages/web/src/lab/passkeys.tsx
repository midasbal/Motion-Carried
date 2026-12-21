import {
  type Approval,
  address,
  assertSigningAllowed,
  TESTNET_CONTRACTS as C,
  defaultThresholds,
  deploySmartAccount,
  digestFingerprint,
  draftTransferPayout,
  externalSigner,
  type Finding,
  i128,
  invokeAsSource,
  lintRules,
  liveLintContext,
  newFundedKeypair,
  type PasskeyCredential,
  passkeyKeyDataHex,
  plain,
  prepareExecution,
  type RuleView,
  readAccountRules,
  type SmartProposal,
  setupSafeTreasury,
  submitExecution,
  TESTNET_POLICIES,
  thresholdParams,
  toHex,
  webAuthnKeyData,
} from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { useEffect, useMemo, useRef, useState } from "react";
import { explorerContract, explorerTx, network, parseXlm, server, XLM } from "../lib/network.js";
import { type RegisteredPasskey, registerPasskey, relyingPartyId } from "../signers/passkeys.js";
import { useApprovalHost } from "./approvals.js";
import { Decode, LabBanner, Log, useLog } from "./shared.js";

/**
 * DEVELOPER LAB: one person, alone in one browser, runs the whole passkey flow on
 * testnet through the core library. Only the two WebAuthn calls live in lib/passkeys.
 */

const MAX_PASSKEYS = 3;
const SAFE_LIMIT = 100n * XLM;

export default function PasskeyLab() {
  assertSigningAllowed(network);
  const { entries, add, run, busy } = useLog();
  const [passkeys, setPasskeys] = useState<readonly RegisteredPasskey[]>([]);
  const [payer, setPayer] = useState<Keypair | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [rules, setRules] = useState<readonly RuleView[]>([]);
  const [proposal, setProposal] = useState<SmartProposal | null>(null);
  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("1");
  const [result, setResult] = useState<string | null>(null);
  const payoutRuleRef = useRef(0);

  const signers: readonly PasskeyCredential[] = passkeys;
  const host = useApprovalHost(signers, C.webauthnVerifier);

  const signerRefs = useMemo(
    () =>
      passkeys.map((p) =>
        externalSigner(C.webauthnVerifier, webAuthnKeyData(p.publicKey65, p.credentialId)),
      ),
    [passkeys],
  );

  const refreshRules = async (acct: string, source: string): Promise<RuleView[]> => {
    const r = await readAccountRules(server, network, TESTNET_POLICIES, acct, source);
    setRules(r);
    return r;
  };

  const registerNext = () =>
    run("Register passkey", async () => {
      const name = `signer-${passkeys.length + 1}`;
      const p = await registerPasskey(name);
      if (passkeys.some((x) => toHex(x.credentialId) === toHex(p.credentialId))) {
        throw new Error("The browser returned a passkey that is already registered");
      }
      setPasskeys((list) => [...list, p]);
      return {
        value: p,
        detail: `${name}, ${p.credentialId.length} byte credential id, backup eligible ${p.backupEligible}, backed up ${p.backedUp}, transports ${p.transports.join("/") || "none reported"}`,
      };
    });

  const makePayer = () =>
    run("Create and fund a throwaway payer (Friendbot)", async () => {
      const kp = await newFundedKeypair(network);
      setPayer(kp);
      setRecipient((r) => r || kp.publicKey());
      return { value: kp, detail: kp.publicKey() };
    });

  const needPayer = (): Keypair => {
    if (!payer) throw new Error("Create the payer first");
    return payer;
  };

  const deployQuick = () =>
    run("Deploy treasury (one Default rule, 2 approvals)", async () => {
      const p = needPayer();
      if (passkeys.length < 2) throw new Error("Register at least two passkeys first");
      const { account: acct, outcome } = await deploySmartAccount(server, network, p, {
        wasmHash: C.accountWasmHash,
        signers: signerRefs,
        policies: [{ policy: C.thresholdPolicy, params: thresholdParams(2) }],
      });
      setAccount(acct);
      payoutRuleRef.current = 0;
      const r = await refreshRules(acct, p.publicKey());
      return {
        value: acct,
        detail: `${acct} (${r.length} rule) ${explorerTx(outcome.hash)}`,
      };
    });

  const deploySafe = () =>
    run("Deploy treasury from the safe template (no Default rule at the end)", async () => {
      const p = needPayer();
      if (passkeys.length < 2) throw new Error("Register at least two passkeys first");
      const governance = defaultThresholds(passkeys.length).governance;
      const out = await setupSafeTreasury(server, network, {
        template: {
          signers: signerRefs,
          payoutThreshold: 2,
          tokens: [{ contract: C.nativeAsset, label: "XLM", limit: SAFE_LIMIT }],
        },
        deployer: p,
        approve: (proposal: SmartProposal, purpose: string): Promise<Approval[]> =>
          host.request(proposal, purpose, governance),
        onStep: (s) => add(`  setup: ${s.step}${s.txHash ? ` ${explorerTx(s.txHash)}` : ""}`),
      });
      setAccount(out.account);
      setRules(out.rules);
      const payout = out.rules.find((r) => r.name === "payout XLM");
      if (!payout) throw new Error("The payout rule was not found after setup");
      payoutRuleRef.current = payout.id;
      const findings = out.findings.filter((f) => f.severity !== "info").length;
      return {
        value: out.account,
        detail: `${out.account}, ${out.rules.length} rules, ${findings} lint findings`,
      };
    });

  const fund = () =>
    run("Fund the treasury with 200 XLM from the payer", async () => {
      const p = needPayer();
      if (!account) throw new Error("Deploy the treasury first");
      const out = await invokeAsSource(server, network, p, {
        contract: C.nativeAsset,
        function: "transfer",
        args: [address(p.publicKey()), address(account), i128(200n * XLM)],
      });
      return { value: out.hash, detail: explorerTx(out.hash) };
    });

  const draft = () =>
    run("Draft a transfer", async () => {
      const p = needPayer();
      if (!account) throw new Error("Deploy the treasury first");
      const d = await draftTransferPayout(server, network, {
        account,
        token: C.nativeAsset,
        line: { to: recipient.trim(), amount: parseXlm(amount) },
        payoutRuleId: payoutRuleRef.current,
        sourceAccount: p.publicKey(),
      });
      setProposal(d.proposal);
      setResult(null);
      return {
        value: d.proposal,
        detail: `fingerprint ${digestFingerprint(d.proposal.digest)}, rule ids ${d.proposal.ruleIds.join(",")}`,
      };
    });

  const execute = (needed: number) =>
    run(
      needed >= 2 ? "Approve with two passkeys, simulate and submit" : "Try with one passkey only",
      async () => {
        const p = needPayer();
        if (!proposal) throw new Error("Draft a transfer first");
        const approvals = await host.request(
          proposal,
          `Approve this payment (${needed} passkey${needed > 1 ? "s" : ""})`,
          needed,
        );
        add(
          `${approvals.length} passkey approval${approvals.length > 1 ? "s" : ""} collected`,
          true,
        );
        if (needed < 2) {
          // One approval is below the threshold: the network must refuse it, and the refusal is the pass.
          try {
            await prepareExecution(server, proposal, approvals, { payer: p.publicKey() });
          } catch (e) {
            const why = e instanceof Error ? e.message : String(e);
            return { value: why, detail: `refused as expected: ${why}` };
          }
          throw new Error("One approval was accepted, which must never happen");
        }
        const ready = await prepareExecution(server, proposal, approvals, { payer: p.publicKey() });
        const out = await submitExecution(server, ready, p);
        if (out.status !== "SUCCESS")
          throw new Error(`The transaction failed on chain: ${out.hash}`);
        setResult(out.hash);
        return {
          value: out.hash,
          detail: `${explorerTx(out.hash)} (ledger ${out.ledger}, ${ready.cost.instructions} instructions)`,
        };
      },
    );

  // The linter is given the current ledger and the batch contracts, so an expired rule is seen and a
  // batch rule is not mistaken for a payout rule with no limit. It runs once the context is read.
  const [lint, setLint] = useState<readonly Finding[]>([]);
  useEffect(() => {
    if (rules.length === 0 || !account) {
      setLint([]);
      return;
    }
    let live = true;
    liveLintContext(server, account, rules)
      .then((ctx) => {
        // A weighted rule's requirement is info, but it is the one line that says what the rule needs.
        if (live) {
          setLint(
            lintRules([...rules], ctx).filter(
              (f) => f.severity !== "info" || f.code === "weighted-requirement",
            ),
          );
        }
      })
      .catch(() => {
        if (live) setLint([]);
      });
    return () => {
      live = false;
    };
  }, [rules, account]);

  return (
    <main>
      <LabBanner title="Lab: passkeys" />
      <p className="note">
        Site id for passkeys: <code>{relyingPartyId()}</code>. Passkeys made here only work on this
        host name.
      </p>

      <section className="step">
        <h2>1. Register two or three passkeys</h2>
        <button
          type="button"
          id="btn-register"
          disabled={busy || passkeys.length >= MAX_PASSKEYS}
          onClick={registerNext}
        >
          Register passkey signer-{passkeys.length + 1}
        </button>
        {passkeys.map((p) => (
          <div className="card" key={toHex(p.credentialId)}>
            <strong>{p.name}</strong> (aaguid {p.aaguid})<div>Credential id</div>
            <pre>{toHex(p.credentialId)}</pre>
            <div>Public key (65 bytes)</div>
            <pre>{toHex(p.publicKey65)}</pre>
            <div>Key data as the account stores it (public key, then credential id)</div>
            <pre>{passkeyKeyDataHex(p)}</pre>
          </div>
        ))}
      </section>

      <section className="step">
        <h2>2. Payer and treasury</h2>
        <button type="button" id="btn-payer" disabled={busy || payer !== null} onClick={makePayer}>
          Create funded payer
        </button>
        {payer && <div className="note">Payer {payer.publicKey()}</div>}
        <div>
          <button
            type="button"
            id="btn-deploy-quick"
            disabled={busy || !payer || account !== null}
            onClick={deployQuick}
          >
            Deploy treasury (quick: one rule, 2 approvals)
          </button>
          <button
            type="button"
            id="btn-deploy-safe"
            disabled={busy || !payer || account !== null}
            onClick={deploySafe}
          >
            Deploy with the safe template (many passkey prompts)
          </button>
        </div>
        <p className="note">
          Quick mode keeps the constructor's single rule so the payment test is short. The safe
          template adds governance and payout rules (with a spending limit) and removes that rule,
          which takes{" "}
          {passkeys.length >= 2
            ? defaultThresholds(passkeys.length).governance * 4
            : "about 8 to 12"}{" "}
          passkey prompts.
        </p>
        {account && (
          <div className="card" id="account">
            Treasury{" "}
            <a href={explorerContract(account)} target="_blank" rel="noreferrer">
              {account}
            </a>
            <ul>
              {rules.map((r) => (
                <li key={r.id}>
                  rule {r.id} "{plain(r.name)}":{" "}
                  {r.scope.kind === "call"
                    ? `calls to ${r.scope.contract.slice(0, 6)}...`
                    : r.scope.kind}
                  , {r.signers.length} signers,{" "}
                  {r.policies
                    .map((p) =>
                      p.kind === "threshold"
                        ? `${p.threshold} approvals`
                        : p.kind === "spending-limit"
                          ? `limit ${Number(p.limit) / 1e7} XLM`
                          : p.kind,
                    )
                    .join(", ")}
                </li>
              ))}
            </ul>
            {lint.length > 0 && (
              <div className="note">
                Linter: {lint.map((f) => `${f.severity} ${f.code}`).join("; ")}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="step">
        <h2>3. Payment with two passkeys</h2>
        <button type="button" id="btn-fund" disabled={busy || !account} onClick={fund}>
          Fund treasury with 200 XLM
        </button>
        <div>
          <label>
            Recipient{" "}
            <input
              id="recipient"
              size={58}
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
            />
          </label>{" "}
          <label>
            XLM{" "}
            <input
              id="amount"
              size={6}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
        </div>
        <button type="button" id="btn-draft" disabled={busy || !account} onClick={draft}>
          Draft transfer
        </button>
        {proposal && <Decode proposal={proposal} wallet="passkey" />}
        <button
          type="button"
          id="btn-execute"
          disabled={busy || !proposal}
          onClick={() => execute(2)}
        >
          Collect two approvals and submit
        </button>
        <button type="button" id="btn-one" disabled={busy || !proposal} onClick={() => execute(1)}>
          Try with one approval only (must be refused)
        </button>
        {host.ui}
      </section>

      <section className="step">
        <h2>4. Result</h2>
        {result ? (
          <div className="card" id="result">
            Transaction{" "}
            <a href={explorerTx(result)} target="_blank" rel="noreferrer">
              {result}
            </a>
          </div>
        ) : (
          <div className="note">No payment submitted yet.</div>
        )}
      </section>

      <Log entries={entries} busy={busy} />
    </main>
  );
}
