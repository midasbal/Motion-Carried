import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carried, type Json } from "./carried-driver.js";
import { finish, step } from "./support.js";

/**
 * Real data, read only: the product on accounts it did not create. No faucet, no key, no pool and
 * nothing signed or submitted; every call is a read of the public Horizon, through the real
 * `carried` program. Mainnet is read only everywhere in this product, and the command line refuses
 * to sign on it, so this set cannot move money by construction.
 *
 * The accounts are real third-party accounts. The claims assert structure (how many signers, what a
 * threshold takes, that a proof holds), never a balance or a date, so a normal change to an account
 * does not break them; a change that makes the claimed property false fails the claim honestly.
 */

/**
 * A long-standing public multisig: Eternal Society, 3 of 4 equal signers, the account's own key at
 * weight 0, a published home domain. Chosen because it is a real treasury whose signing structure
 * has been the same for months and which Horizon still shows in full for its signers and thresholds
 * (the X-ray reads the account as it is now and needs no history).
 */
export const XRAY_ACCOUNT = "GDZDTNUQQMRPLQUCHKJLYSX526K3QNMDWSKJJ5C4RA2Q6T7R56D4ETER";

/**
 * A real mainnet multisig created inside Horizon's window (created at ledger 64146506, 2026-08-27;
 * Horizon keeps about thirteen months), so its creation is shown and its books can be proved from
 * zero: seven signers (three of weight 3, four of weight 1), thresholds 3/3/3, XLM only, a plain
 * account with no home domain and no data entries, and a short history that proves in a few
 * seconds. Older accounts cannot prove (their first ledgers are gone) and are reported as not
 * proven, which is the honest answer.
 */
export const BOOKS_ACCOUNT = "GB2FHRPMSFVG4IZ3MUIBO5GVQNZBF3E3KDAIM3ZCQX7VPAGLSDWUNION";

/** The short form the X-ray prints for an address: the first six and the last six letters. */
export const shortAddress = (a: string): string => `${a.slice(0, 6)}...${a.slice(-6)}`;

const scratch = mkdtempSync(join(tmpdir(), "carried-mainnet-"));
const env = {
  CARRIED_STATE_DIR: join(scratch, "state"),
  CARRIED_PAYEES_DIR: join(scratch, "payees"),
};
process.once("exit", () => rmSync(scratch, { recursive: true, force: true }));

/** Run `carried` read only on mainnet. */
const onMainnet = (args: readonly string[]): ReturnType<typeof carried> =>
  carried([...args, "--network", "mainnet"], { env });

function failure(r: { code: number; stdout: string; stderr: string; json: Json }): string {
  const e = r.json.error as { code: string; message: string } | undefined;
  return e ? `${e.code}: ${e.message}` : (r.stderr.trim() || r.stdout.trim()).slice(0, 300);
}

await step(
  "carried xray on a real mainnet multisig reads its signers and thresholds and names who controls it, read only",
  async () => {
    const text = await onMainnet(["xray", XRAY_ACCOUNT]);
    if (text.code !== 0) throw new Error(`carried xray exited ${text.code}: ${failure(text)}`);
    const json = await onMainnet(["xray", XRAY_ACCOUNT, "--json"]);
    if (json.code !== 0)
      throw new Error(`carried xray --json exited ${json.code}: ${failure(json)}`);
    for (const line of text.stdout.trimEnd().split("\n")) console.log(`          | ${line}`);

    const report = json.json;
    if (report.network !== "mainnet") throw new Error(`the report says network ${report.network}`);
    if (report.account !== XRAY_ACCOUNT) throw new Error("the report is about another account");
    const signers = (report.signers as { key: string; weight: number; master: boolean }[]).filter(
      (s) => s.weight > 0,
    );
    if (signers.length < 2)
      throw new Error(`expected at least 2 signers that count, the account has ${signers.length}`);
    const medium = (
      report.categories as { category: string; threshold: number; smallest: unknown[] }[]
    ).find((c) => c.category === "medium");
    if (!medium) throw new Error("the report has no medium threshold");
    if (medium.threshold < 2 || medium.smallest.length < 2)
      throw new Error(
        `expected payments to need at least 2 signers, the account needs ${medium.smallest.length}`,
      );
    const unnamed = signers.filter((s) => !text.stdout.includes(s.key));
    if (unnamed.length > 0)
      throw new Error(
        `the plain output does not list ${unnamed.length} of the controlling keys in full`,
      );
    const findings = report.findings as { severity: string; message: string }[];
    if (findings.length === 0) throw new Error("the report has no findings at all");
    const rank = ["critical", "warning", "note", "info"];
    const top = findings
      .map((f) => f.severity)
      .sort((a, b) => rank.indexOf(a) - rank.indexOf(b))[0];
    return `${shortAddress(XRAY_ACCOUNT)}: ${signers.length} signers that count, payments need ${medium.smallest.length} of them (threshold ${medium.threshold}), every controlling key listed, ${findings.length} findings (highest: ${top}); nothing signed, no key used`;
  },
);

await step(
  "the books of a real mainnet treasury created inside Horizon's window prove from zero, read only",
  async () => {
    const r = await onMainnet(["books", BOOKS_ACCOUNT, "--direct", "--json"]);
    const statement = r.json.statement as
      | {
          proven: boolean;
          network: string;
          kind: string;
          opening: { kind: string };
          coverage: { throughLedger: number; gaps: unknown[] };
          assets: {
            asset: string;
            proof: { status: string; text: string };
            lines: { movement: { kind: string } }[];
            dust: { count: number };
          }[];
        }
      | undefined;
    if (!statement) throw new Error(`no statement came back (exit ${r.code}): ${failure(r)}`);
    if (!statement.proven) {
      const bad = statement.assets
        .filter((a) => a.proof.status !== "holds" && a.proof.status !== "issuer")
        .map((a) => `${a.asset}: ${a.proof.status}`);
      throw new Error(
        `the books are not proven (exit ${r.code}); ${bad.join("; ") || `opening ${statement.opening.kind}`}`,
      );
    }
    if (statement.network !== "mainnet" || statement.kind !== "classic")
      throw new Error(`the statement is for ${statement.network} ${statement.kind}`);
    if (statement.opening.kind !== "creation")
      throw new Error(`the opening is ${statement.opening.kind}, not the account's creation`);
    if (statement.coverage.gaps.length > 0)
      throw new Error(`the history has ${statement.coverage.gaps.length} gaps`);
    const native = statement.assets.find((a) => a.asset === "native");
    if (native?.proof.status !== "holds") throw new Error("the XLM balance is not proved");
    if (native.lines[0]?.movement.kind !== "account-created")
      throw new Error("the first XLM line is not the account's creation");
    const notProved = statement.assets.filter(
      (a) => a.proof.status !== "holds" && a.proof.status !== "issuer",
    );
    if (notProved.length > 0)
      throw new Error(`${notProved.length} assets are not proved: ${notProved[0]?.asset}`);
    const dust = statement.assets.reduce((n, a) => n + a.dust.count, 0);
    return `${shortAddress(BOOKS_ACCOUNT)} on mainnet: opening zero at its creation, ${statement.assets.length} asset${statement.assets.length === 1 ? "" : "s"} proved (opening plus movements equals the balance Horizon reports at ledger ${statement.coverage.throughLedger}), ${dust} dust transfer${dust === 1 ? "" : "s"} counted, read only, no key`;
  },
);

finish("Real mainnet data");
