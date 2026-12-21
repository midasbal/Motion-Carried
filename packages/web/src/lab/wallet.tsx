import {
  address,
  assertSigningAllowed,
  TESTNET_CONTRACTS as C,
  checkProposerProof,
  delegatedSigner,
  deploySmartAccount,
  draftTransferPayout,
  ed25519Signer,
  i128,
  invokeAsSource,
  newFundedKeypair,
  prepareExecution,
  proposerMessage,
  type SmartProposal,
  signDelegatedWithWallet,
  signEd25519,
  submitExecution,
  thresholdParams,
  toHex,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { useState } from "react";
import { explorerContract, explorerTx, network, parseXlm, server, XLM } from "../lib/network.js";
import { connectVarial, varialAuthEntrySigner, varialSignMessage } from "../signers/varial.js";
import { Decode, LabBanner, Log, useLog } from "./shared.js";

/**
 * DEVELOPER LAB: the Varial extension signs a delegated (nested) authorization entry
 * for a treasury whose other signer is an Ed25519 key made in this tab. Everything
 * that is signed is built by the core library; the wallet only sees the preimage.
 */

export default function WalletLab() {
  assertSigningAllowed(network);
  const { entries, add, run, busy } = useLog();
  const [varial, setVarial] = useState<string | null>(null);
  const [payer, setPayer] = useState<Keypair | null>(null);
  const [browserKey] = useState(() => Keypair.random());
  const [account, setAccount] = useState<string | null>(null);
  const [proposal, setProposal] = useState<SmartProposal | null>(null);
  const [amount, setAmount] = useState("1");
  const [result, setResult] = useState<string | null>(null);

  const needPayer = (): Keypair => {
    if (!payer) throw new Error("Create the payer first");
    return payer;
  };

  const connect = () =>
    run("Connect Varial", async () => {
      const c = await connectVarial(network);
      setVarial(c.address);
      return { value: c, detail: `${c.address} on the test network` };
    });

  const fundVarial = () =>
    run("Fund the Varial account on testnet (Friendbot)", async () => {
      if (!varial || !network.friendbotUrl) throw new Error("Connect Varial first");
      const res = await fetch(`${network.friendbotUrl}/?addr=${encodeURIComponent(varial)}`);
      // Friendbot answers 400 when the account already exists, which is fine here.
      if (!res.ok && res.status !== 400) throw new Error(`Friendbot refused (${res.status})`);
      return { value: true, detail: res.ok ? "funded" : "already exists" };
    });

  const proofMessage = () =>
    run("Ask Varial to sign a proposer proof message (SEP-53)", async () => {
      if (!varial) throw new Error("Connect Varial first");
      const target = {
        id: toHex(crypto.getRandomValues(new Uint8Array(32))),
        network: network.name,
        treasury: account ?? varial,
        creator: varial,
      };
      const message = proposerMessage(target);
      add(`Varial should show this text: ${message}`);
      const signature = await varialSignMessage(network, varial, message);
      const check = checkProposerProof(target, { kind: "ed25519", publicKey: varial, signature });
      if (!check.ok)
        throw new Error(`The signature does not verify as a proposer proof: ${check.reason}`);
      return {
        value: signature,
        detail: "Varial's message signature verifies as a proposer proof for this address",
      };
    });

  const makePayer = () =>
    run("Create and fund a throwaway payer (Friendbot)", async () => {
      const kp = await newFundedKeypair(network);
      setPayer(kp);
      return { value: kp, detail: kp.publicKey() };
    });

  const deploy = () =>
    run(
      "Deploy treasury: Varial G address (delegated) plus a browser Ed25519 key, 2 approvals",
      async () => {
        const p = needPayer();
        if (!varial) throw new Error("Connect Varial first");
        const { account: acct, outcome } = await deploySmartAccount(server, network, p, {
          wasmHash: C.accountWasmHash,
          signers: [
            delegatedSigner(varial),
            ed25519Signer(C.ed25519Verifier, browserKey.rawPublicKey()),
          ],
          policies: [{ policy: C.thresholdPolicy, params: thresholdParams(2) }],
        });
        setAccount(acct);
        return { value: acct, detail: `${acct} ${explorerTx(outcome.hash)}` };
      },
    );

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
    run("Draft a transfer to the payer", async () => {
      const p = needPayer();
      if (!account) throw new Error("Deploy the treasury first");
      const d = await draftTransferPayout(server, network, {
        account,
        token: C.nativeAsset,
        line: { to: p.publicKey(), amount: parseXlm(amount) },
        payoutRuleId: 0,
        sourceAccount: p.publicKey(),
      });
      setProposal(d.proposal);
      setResult(null);
      return { value: d.proposal, detail: `digest ${d.proposal.digest.slice(0, 16)}...` };
    });

  const signAndSubmit = () =>
    run("Sign with Varial and the browser key, simulate and submit", async () => {
      const p = needPayer();
      if (!proposal || !varial) throw new Error("Connect Varial and draft a transfer first");
      const edApproval = signEd25519(proposal, browserKey, C.ed25519Verifier);
      add("Browser Ed25519 approval made", true);
      add("Asking Varial to sign the nested entry. Read its screen and copy what it shows.");
      const delegated = await signDelegatedWithWallet(
        proposal,
        varial,
        varialAuthEntrySigner(network, varial),
      );
      add("Varial signed, and its signature verifies against its own key", true);
      const ready = await prepareExecution(server, proposal, [edApproval, delegated], {
        payer: p.publicKey(),
      });
      const out = await submitExecution(server, ready, p);
      if (out.status !== "SUCCESS") throw new Error(`The transaction failed on chain: ${out.hash}`);
      setResult(out.hash);
      return {
        value: out.hash,
        detail: `${explorerTx(out.hash)} (ledger ${out.ledger}, ${ready.cost.instructions} instructions)`,
      };
    });

  return (
    <main>
      <LabBanner title="Lab: wallet signing (Varial)" />

      <section className="step">
        <h2>1. Connect Varial</h2>
        <p className="note">Varial must be on Testnet and unlocked.</p>
        <button type="button" id="btn-connect" disabled={busy || varial !== null} onClick={connect}>
          Connect Varial
        </button>
        <button type="button" id="btn-fund-varial" disabled={busy || !varial} onClick={fundVarial}>
          Fund the Varial account (Friendbot)
        </button>
        {varial && <div className="note">Varial address {varial}</div>}
        <button type="button" id="btn-proof" disabled={busy || !varial} onClick={proofMessage}>
          Test: sign a proposer proof message
        </button>
        <div className="note">
          A proposal's creator can prove a current signer made it by signing a short text. This asks
          Varial to sign one and checks the result here.
        </div>
      </section>

      <section className="step">
        <h2>2. Payer and treasury</h2>
        <button type="button" id="btn-payer" disabled={busy || payer !== null} onClick={makePayer}>
          Create funded payer
        </button>
        {payer && <div className="note">Payer {payer.publicKey()}</div>}
        <div className="note">Browser Ed25519 signer: {browserKey.publicKey()}</div>
        <button
          type="button"
          id="btn-deploy"
          disabled={busy || !payer || !varial || account !== null}
          onClick={deploy}
        >
          Deploy treasury (2 of 2: Varial and the browser key)
        </button>
        {account && (
          <div className="card" id="account">
            Treasury{" "}
            <a href={explorerContract(account)} target="_blank" rel="noreferrer">
              {account}
            </a>
          </div>
        )}
      </section>

      <section className="step">
        <h2>3. Transfer</h2>
        <button type="button" id="btn-fund" disabled={busy || !account} onClick={fund}>
          Fund treasury with 200 XLM
        </button>
        <label>
          XLM{" "}
          <input id="amount" size={6} value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <button type="button" id="btn-draft" disabled={busy || !account} onClick={draft}>
          Draft transfer
        </button>
        {proposal && (
          <>
            <Decode
              proposal={proposal}
              wallet="varial"
              extra="Varial will not show the payment. It shows only the call __check_auth on the treasury with one struct argument (account, context_rule_ids, signature_payload). Before you approve, check that the signature_payload on its screen is the value in the box above."
            />
            <button type="button" id="btn-sign" disabled={busy} onClick={signAndSubmit}>
              Ask Varial to sign and submit
            </button>
          </>
        )}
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
