import { readSmartState, TESTNET_POLICIES, TESTNET_READ_SOURCE } from "@motion-carried/core";
import {
  carried,
  carriedOk,
  type Json,
  keystoreAs,
  LIVE_PASSPHRASE,
  txsOf,
} from "./carried-driver.js";
import { shortId } from "./checks.js";
import { network, server } from "./support.js";

/**
 * What the two standing order sets share: governance changes and treasuries made through the real
 * `carried` program, against a pool, with the keys of one keystore.
 */
export function ordersKit(keys: string, where: readonly string[]) {
  const PASS = LIVE_PASSPHRASE;
  const as = keystoreAs(keys);
  const approve = (id: string, by: string): Promise<Json> => {
    const a = as(by);
    return carriedOk(["approve", id, ...where, ...a.args, "--expect", shortId(id)], {
      stdin: a.stdin,
    });
  };
  const executeAs = (id: string, by: string): Promise<Json> => {
    const a = as(by);
    return carriedOk(["execute", id, ...where, ...a.args, "--expect", shortId(id)], {
      stdin: a.stdin,
    });
  };

  /** A governance command from its dry run to the chain; the approvers are the keys that approve. */
  async function govern(
    command: string[],
    o: { by: string; approvers: readonly string[] },
  ): Promise<{ dry: Json; id: string; txs: string[] }> {
    const dry = await carriedOk([...command, ...where, "--keys-dir", keys, "--dry-run"]);
    const a = as(o.by);
    const posted = await carriedOk(
      [...command, ...where, ...a.args, "--expect", dry.changeId as string],
      {
        stdin: a.stdin,
      },
    );
    const id = posted.id as string;
    for (const who of o.approvers) await approve(id, who);
    const ran = await executeAs(id, o.by);
    if (ran.status !== "executed") throw new Error(`the change ended ${ran.status}`);
    return { dry, id, txs: txsOf(ran) };
  }

  const rulesOf = async (t: string) =>
    (await readSmartState(server, network, t, TESTNET_READ_SOURCE, TESTNET_POLICIES, {})).rules;

  const planCode = (r: { stderr: string; stdout: string }): string => {
    const m = /--expect (\S+)/.exec(`${r.stderr}\n${r.stdout}`);
    if (!m) throw new Error("no plan code in the output");
    return m[1] as string;
  };

  async function makeTreasury(name: string, signers: string[], key: string, threshold: number) {
    const args = [
      "treasury",
      "create",
      "smart",
      "--name",
      name,
      ...signers.flatMap((s) => ["--signer", s]),
      "--governance-threshold",
      String(threshold),
      "--payout-threshold",
      String(threshold),
      "--limit",
      "1000",
      "--key",
      key,
      "--passphrase-stdin",
      "--same-passphrase",
      "--keys-dir",
      keys,
      ...where,
    ];
    const plan = await carried([...args, "--json"], { stdin: [PASS] });
    const made = await carriedOk([...args, "--expect", planCode(plan)], { stdin: [PASS] });
    if (!made.complete || !made.safeToFund)
      throw new Error(`treasury ${name} is not complete and safe`);
    return made;
  }

  /** The first due time, a whole minute in UTC two to three minutes ahead: the same text in the dry run and the post, so the plan's code matches (a time counted from now would differ between the two runs). */
  const firstDue = (): string => {
    const t = new Date(Math.ceil((Date.now() + 150_000) / 60_000) * 60_000);
    return t.toISOString().slice(0, 16);
  };
  const orderArgs = (t: string, name: string, to: string, payments = 3): string[] => {
    const first = firstDue();
    return [
      "order",
      "create",
      t,
      "--token",
      "native",
      "--to",
      to,
      "--amount",
      "1",
      "--every",
      "60s",
      "--payments",
      String(payments),
      "--first",
      first,
      "--name",
      name,
    ];
  };

  return { approve, executeAs, govern, rulesOf, makeTreasury, orderArgs, firstDue };
}
