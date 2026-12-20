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
 * (the check reads the account as it is now and needs no history).
 */
export const CHECK_ACCOUNT = "GDZDTNUQQMRPLQUCHKJLYSX526K3QNMDWSKJJ5C4RA2Q6T7R56D4ETER";

/**
 * Real mainnet accounts created inside Horizon's window (it keeps about thirteen months), so each
 * one's creation is shown and its books can be proved from zero. They belong to other people and
 * can change at any time, so the claim does not stand on one: it passes when at least one of them
 * proves, and it says what each one gave. Nothing is claimed about who owns them. Older accounts
 * cannot prove (their first ledgers are gone) and are reported as not proven, which is the honest
 * answer. Each is XLM only with a short history that proves in a few seconds:
 *
 * - GB2FH...UNION, created 2026-08-27: a multisig, seven signers, thresholds 3/3/3, no home domain
 *   and no data entries.
 * - GCF3R...J7RAJ, created 2026-02-12 at ledger 61200027: one signer, one payment out and a few
 *   fees, quiet since 2026-02-13.
 * - GDK6O...LQIVK, created 2026-02-12 at ledger 61200025: one signer, one payment out, quiet since
 *   the same day.
 *
 * The last two were found by reading the public ledgers of 2026-02-12 (create-account operations),
 * keeping accounts that still exist, hold only XLM and have at most thirty effects, and then
 * running `carried books` on them.
 */
export const BOOKS_ACCOUNTS = [
  "GB2FHRPMSFVG4IZ3MUIBO5GVQNZBF3E3KDAIM3ZCQX7VPAGLSDWUNION",
  "GCF3RODREGCFTTIEI5YM4UVTWYUEOAY25J4EXAXPEUBEVPRMK4MJ7RAJ",
  "GDK6OIEU4UIVOT4PCG5ENCWWXJTORK2HFD552E4RV5FCJHXGFZJLQIVK",
] as const;

/** The short form the check prints for an address: the first six and the last six letters. */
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
  "carried check on a real mainnet multisig reads its signers and thresholds and names who controls it, read only",
  async () => {
    const text = await onMainnet(["check", CHECK_ACCOUNT]);
    if (text.code !== 0) throw new Error(`carried check exited ${text.code}: ${failure(text)}`);
    const json = await onMainnet(["check", CHECK_ACCOUNT, "--json"]);
    if (json.code !== 0)
      throw new Error(`carried check --json exited ${json.code}: ${failure(json)}`);
    for (const line of text.stdout.trimEnd().split("\n")) console.log(`          | ${line}`);

    const report = json.json;
    if (report.network !== "mainnet") throw new Error(`the report says network ${report.network}`);
    if (report.account !== CHECK_ACCOUNT) throw new Error("the report is about another account");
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
    return `${shortAddress(CHECK_ACCOUNT)}: ${signers.length} signers that count, payments need ${medium.smallest.length} of them (threshold ${medium.threshold}), every controlling key listed, ${findings.length} findings (highest: ${top}); nothing signed, no key used`;
  },
  { retry: "read-only" },
);

interface BooksStatement {
  readonly proven: boolean;
  readonly network: string;
  readonly kind: string;
  readonly opening: { readonly kind: string };
  readonly coverage: { readonly throughLedger: number; readonly gaps: readonly unknown[] };
  readonly assets: readonly {
    readonly asset: string;
    readonly proof: { readonly status: string; readonly text: string };
    readonly lines: readonly { readonly movement: { readonly kind: string } }[];
    readonly dust: { readonly count: number };
  }[];
}

/** What proving one account's books gave: a sentence when it proved, and an error when it did not. */
async function proveBooks(account: string): Promise<string> {
  const r = await onMainnet(["books", account, "--direct", "--json"]);
  const statement = r.json.statement as BooksStatement | undefined;
  if (!statement) throw new Error(`no statement came back (exit ${r.code}): ${failure(r)}`);
  const open = (a: BooksStatement["assets"][number]): boolean =>
    a.proof.status !== "holds" && a.proof.status !== "issuer";
  if (!statement.proven) {
    const bad = statement.assets.filter(open).map((a) => `${a.asset}: ${a.proof.status}`);
    throw new Error(
      `not proven (exit ${r.code}); ${bad.join("; ") || `opening ${statement.opening.kind}`}`,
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
  const notProved = statement.assets.filter(open);
  if (notProved.length > 0)
    throw new Error(`${notProved.length} assets are not proved: ${notProved[0]?.asset}`);
  const dust = statement.assets.reduce((n, a) => n + a.dust.count, 0);
  return `${shortAddress(account)}: opening zero at its creation, ${statement.assets.length} asset${statement.assets.length === 1 ? "" : "s"} proved (opening plus movements equals the balance Horizon reports at ledger ${statement.coverage.throughLedger}), ${dust} dust transfer${dust === 1 ? "" : "s"} counted`;
}

await step(
  "the books of a real mainnet account created inside Horizon's window prove from zero, read only",
  async () => {
    // The accounts are other people's: one may have changed since it was chosen, so one that does
    // not prove is reported and the claim stands on the others, but at least one must prove.
    const proved: string[] = [];
    const notProved: string[] = [];
    for (const account of BOOKS_ACCOUNTS) {
      try {
        proved.push(await proveBooks(account));
      } catch (e) {
        notProved.push(`${shortAddress(account)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (proved.length === 0) {
      throw new Error(
        `none of the ${BOOKS_ACCOUNTS.length} accounts proved: ${notProved.join(" | ")}`,
      );
    }
    const drifted = notProved.length > 0 ? `; did not prove today: ${notProved.join(" | ")}` : "";
    return `${proved.length} of ${BOOKS_ACCOUNTS.length} on mainnet: ${proved.join("; ")}${drifted}; read only, no key`;
  },
  { retry: "read-only" },
);

finish("Real mainnet data");
