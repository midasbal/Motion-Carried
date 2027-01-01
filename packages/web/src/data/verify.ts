import {
  type AuditPack,
  adoptClassicXdr,
  describeClassic,
  IntakeRefused,
  loadClassicAccount,
  parseBundle,
  plain,
  proposalOfTransaction,
  type Recognised,
  readTransaction,
  renderAuditVerification,
  type TransactionFacts,
  verificationSummary,
} from "@motion-carried/core";
import { openBooksEnv, verifyPack } from "@motion-carried/indexer";
import { Contract, type Horizon, TransactionBuilder } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import { loadProposal, type ProposalPage, pageOfProposal } from "./proposal.js";
import { signingRefusal } from "./signing.js";
import { failureText, utcMinute } from "./text.js";

/** The largest file the verify page reads: well above any proposal file or audit pack. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

/**
 * What pressing Verify is about: the typed text, or else the chosen file. A file that is already
 * on show stays what is verified, so the button never answers about an empty field instead.
 */
export const verifySource = <F>(typed: string, file: F | undefined): string | F =>
  typed.trim() === "" && file !== undefined ? file : typed;

/** The most proposals shown for one transaction hash. */
const MOST_PROPOSALS = 3;

export type VerifyResult =
  | { readonly kind: "proposal"; readonly page: ProposalPage }
  | {
      readonly kind: "transaction";
      readonly lines: readonly string[];
      readonly proposals: readonly ProposalPage[];
    }
  | { readonly kind: "treasury"; readonly address: string; readonly href: string }
  | { readonly kind: "decode"; readonly lines: readonly string[] }
  | {
      readonly kind: "audit";
      readonly text: string;
      /** The verdict in one sentence, for a place that cannot hold the whole result. */
      readonly verdict: { readonly ok: boolean; readonly text: string };
      readonly attest?: AuditPack;
    }
  | {
      readonly kind: "message";
      readonly text: string;
      /** `warning` when the input could not be checked, `info` when the sentence is the answer. */
      readonly tone: "info" | "warning";
    };

const message = (text: string, tone: "info" | "warning" = "warning"): VerifyResult => ({
  kind: "message",
  text: plain(text),
  tone,
});

/** The sentence that says what the box was given, before anything is done with it. */
export function recognisedSentence(r: Recognised): string {
  switch (r.kind) {
    case "proposal-or-transaction-id":
      return "Recognised: 64 hexadecimal characters, a proposal id or a transaction hash. The pool is asked for a proposal first, then the chain for a transaction.";
    case "treasury":
      return r.classic
        ? "Recognised: a classic account address (G...), a treasury."
        : "Recognised: a contract address (C...). The read below says whether it is a smart treasury or a token contract.";
    case "transaction-xdr":
      return "Recognised: a transaction (base64 XDR).";
    case "proposal-bundle":
      return "Recognised: a proposal file.";
    case "audit-pack":
      return "Recognised: an audit pack.";
    case "unknown":
      return plain(`Not recognised: ${r.reason}`);
  }
}

function factsLines(app: AppEnv, f: TransactionFacts): string[] {
  const lines = [
    plain(
      `Transaction ${f.hash} on the ${app.network.name}: ledger ${f.ledger}, closed ${utcMinute(f.closedAt)}, ${f.successful ? "succeeded" : "failed"}.`,
    ),
    plain(
      `Source account ${f.sourceAccount}; fee ${f.feeCharged} stroops paid by ${f.feeAccount}; ${f.operations} operation${f.operations === 1 ? "" : "s"}.`,
    ),
  ];
  if (f.memo) lines.push(plain(`Memo (${f.memo.type}): ${f.memo.value}`));
  if (f.innerHash) {
    lines.push(
      plain(`A fee bump around the transaction ${f.innerHash}, the one the signers approved.`),
    );
  }
  return lines;
}

/** A 64 hex string: a proposal in the pool, or else a transaction on the chain, and which proposal it belongs to. */
async function ofId(app: AppEnv, id: string): Promise<VerifyResult> {
  if (app.poolUrl === undefined) {
    try {
      const facts = await readTransaction(app.readers.horizon as Horizon.Server, id);
      return { kind: "transaction", lines: factsLines(app, facts), proposals: [] };
    } catch {
      return message(
        `Nothing is known for this id: no pool is configured for the ${app.network.name} to ask for a proposal, and the chain has no such transaction.`,
      );
    }
  }
  const read = await loadProposal(app, id);
  if (read.found) return { kind: "proposal", page: read.page };
  const lookup = await proposalOfTransaction(app.client(), app.readers, app.network.name, id);
  if (!lookup.transaction && lookup.proposals.length === 0) {
    return message(
      `${read.message} It is not a transaction on the ${app.network.name} either${lookup.unavailable.length > 0 ? ` (${lookup.unavailable.join(" ")})` : ""}.`,
    );
  }
  const lines = [
    plain("The pool has no proposal with this id, so it was read as a transaction hash."),
    ...(lookup.transaction ? factsLines(app, lookup.transaction) : []),
    ...lookup.unavailable.map((u) => plain(u)),
  ];
  const proposals: ProposalPage[] = [];
  for (const item of lookup.proposals.slice(0, MOST_PROPOSALS)) {
    // The pool's list is a hint: the proposal is opened and verified before anything of it is shown.
    const opened = await loadProposal(app, item.id);
    if (opened.found) proposals.push(opened.page);
    else lines.push(plain(`The pool names the proposal ${item.id} for it but does not show it.`));
  }
  if (lookup.proposals.length === 0) {
    lines.push("The pool knows no proposal with a chunk behind this transaction.");
  }
  return { kind: "transaction", lines, proposals };
}

/** What core can say about a transaction nobody proposed: its decode, when it is the account's own transaction. */
async function ofTransaction(app: AppEnv, text: string): Promise<VerifyResult> {
  const passphrase = app.network.passphrase;
  const horizon = app.readers.horizon;
  if (!horizon)
    return message("No Horizon reader is configured, so the transaction was not decoded.");
  try {
    const tx = TransactionBuilder.fromXDR(text, passphrase);
    const source = "innerTransaction" in tx ? tx.innerTransaction.source : tx.source;
    const account = await loadClassicAccount(horizon, source);
    const adopted = adoptClassicXdr(text, account, passphrase, app.now());
    const d = describeClassic(adopted.chunk, { now: app.now(), account });
    const lines = [
      `Decoded here from the transaction itself, for the ${app.network.name}. This is not a proposal: nobody has asked anyone to approve it.`,
      ...[...d.warnings].map(
        (w) => `${w.severity === "critical" ? "CRITICAL" : "warning"}: ${w.message}`,
      ),
      ...d.lines.map((l) => `${"  ".repeat(l.depth ?? 0)}${l.text}`),
      d.requirement.text,
      d.expiry.text,
      `Sequence: ${d.sequence.text}   Memo: ${d.memo.text}`,
      d.fee.text,
      `Fingerprint to compare on another device: ${d.fingerprint}`,
      ...adopted.notes,
    ];
    return { kind: "decode", lines: lines.map((l) => plain(l)) };
  } catch (e) {
    if (e instanceof IntakeRefused) return message(e.message);
    if ((e as { response?: { status?: number } }).response?.status === 404) {
      return message(
        "The transaction's source account does not exist on this network, so it cannot be decoded here. Nothing was guessed.",
      );
    }
    return message(
      `The transaction could not be decoded here (${failureText(e)}). Nothing was guessed.`,
    );
  }
}

/**
 * The sentence that says a contract address is a token contract (a Stellar asset contract: the
 * network's own asset or an issued one) and not a treasury, or undefined when it is not one or the
 * node cannot say. A contract that cannot be read is left to the treasury page, which says so.
 */
export async function tokenContractSentence(
  app: AppEnv,
  address: string,
): Promise<string | undefined> {
  const server = app.readers.rpc;
  if (!server) return undefined;
  try {
    const found = await server.getLedgerEntries(new Contract(address).getFootprint());
    const data = found.entries[0]?.val;
    const executable =
      data && data.type === "contractData" && data.contractData.val.type === "scvContractInstance"
        ? data.contractData.val.instance.executable
        : undefined;
    if (executable?.type !== "contractExecutableStellarAsset") return undefined;
    return `${address} is a token contract (a Stellar asset contract), not a treasury: it has no signers, rules or proposals to verify. To see what a treasury holds of this token, open the treasury.`;
  } catch {
    return undefined;
  }
}

/** Do what the box's content asks, everything verified here: nothing a pool or a file says is taken on trust. */
export async function loadVerify(app: AppEnv, r: Recognised): Promise<VerifyResult> {
  switch (r.kind) {
    case "unknown":
      return message(r.reason);
    case "treasury": {
      const token = r.classic ? undefined : await tokenContractSentence(app, r.address);
      if (token !== undefined) return message(token, "info");
      return { kind: "treasury", address: r.address, href: `/treasury/${r.address}` };
    }
    case "proposal-or-transaction-id":
      return ofId(app, r.id);
    case "transaction-xdr":
      return ofTransaction(app, r.xdr);
    case "proposal-bundle": {
      try {
        const verified = await parseBundle(r.text, { passkey: app.passkey });
        return { kind: "proposal", page: await pageOfProposal(app, verified, "the file you gave") };
      } catch (e) {
        return message(`This file did not verify: ${failureText(e)} Nothing in it is shown.`);
      }
    }
    case "audit-pack": {
      const network = r.pack.statement.network;
      if (network !== app.network.name) {
        return message(
          `This pack is for the ${network} and this app reads the ${app.network.name}, so its facts cannot be checked here.`,
        );
      }
      // The books are compared with the second RPC the build's policy names, as the command line does.
      const env = await openBooksEnv(
        app.network,
        app.now,
        app.network.rpcUrl,
        app.secondRpcUrl ?? false,
      );
      const checked = await verifyPack(env, r.pack, {
        passkey: app.passkey,
        readers: () => app.readers,
      });
      return {
        kind: "audit",
        text: renderAuditVerification(r.pack, checked),
        verdict: { ok: checked.ok, text: plain(verificationSummary(checked)) },
        // Vouching is offered only for a pack nothing failed on and the chain confirmed something of.
        ...(checked.ok && checked.checkedAgainstChain && !signingRefusal(app)
          ? { attest: r.pack }
          : {}),
      };
    }
  }
}
