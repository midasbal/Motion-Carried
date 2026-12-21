import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { checkTypedId, checkTypedTail, confirmationPlan, TYPED_TAIL } from "./confirm.js";
import { confirmScreen } from "./confirm-screen.js";
import { createClassicPayout } from "./create.js";
import { openProposal } from "./lifecycle.js";

type Decodes = Parameters<typeof confirmationPlan>[0]["decodes"];

const decode = (lines: string[] = [], warnings: [string, string][] = []): Decodes =>
  [
    {
      lines: lines.map((kind) => ({ kind })),
      warnings: warnings.map(([code, severity]) => ({ code, severity })),
    },
  ] as unknown as Decodes;

const TOKEN = "abc123def456";

test("a plain payout asks for a yes and nothing else", () => {
  const plan = confirmationPlan({ token: TOKEN, decodes: decode(["payment"]) });
  assert.deepEqual(plan, {
    kind: "yes-no",
    token: TOKEN,
    reasons: [],
    warnings: [],
    firstPayees: [],
    typedTail: TYPED_TAIL,
  });
});

test("governance, power, a critical warning, an unread state and the caller's reasons need the id typed", () => {
  assert.equal(confirmationPlan({ token: TOKEN, decodes: decode(["governance"]) }).kind, "type-id");
  const power = confirmationPlan({ token: TOKEN, decodes: decode(["power"]) });
  assert.deepEqual(power.reasons, ["it can move any amount or replace code"]);
  const critical = confirmationPlan({
    token: TOKEN,
    decodes: decode([], [["payout-under-unlimited-rule", "critical"]]),
  });
  assert.equal(critical.kind, "type-id");
  assert.deepEqual(critical.reasons, ["critical warning: payout-under-unlimited-rule"]);
  const unread = confirmationPlan({ token: TOKEN, decodes: decode(), stateFailed: true });
  assert.equal(unread.kind, "type-id");
  assert.match(unread.reasons[0] ?? "", /live state could not be read/);
  assert.equal(
    confirmationPlan({ token: TOKEN, decodes: decode(), reasons: ["execute sends money"] }).kind,
    "type-id",
  );
  assert.equal(
    confirmationPlan({ token: TOKEN, decodes: decode(), alwaysTyped: true }).kind,
    "type-id",
  );
});

test("a warning is listed and does not by itself make the id typed; first payees are listed once", () => {
  const plan = confirmationPlan({
    token: TOKEN,
    decodes: decode(["payment"], [["single-approval", "warning"]]),
    firstPayees: ["GA", "GB", "GA"],
  });
  assert.equal(plan.kind, "yes-no");
  assert.deepEqual(plan.warnings, ["single-approval"]);
  assert.deepEqual(plan.firstPayees, ["GA", "GB"]);
});

test("the typed id and the typed end of an address are checked exactly", () => {
  const plan = confirmationPlan({ token: TOKEN, decodes: decode() });
  assert.ok(checkTypedId(plan, TOKEN));
  assert.ok(checkTypedId(plan, `  ${TOKEN}\n`));
  assert.ok(!checkTypedId(plan, TOKEN.slice(0, -1)));
  assert.ok(!checkTypedId(plan, ""));
  const address = Keypair.random().publicKey();
  assert.ok(checkTypedTail(address, address.slice(-TYPED_TAIL)));
  assert.ok(checkTypedTail(address, ` ${address.slice(-TYPED_TAIL)} `));
  assert.ok(!checkTypedTail(address, address.slice(-TYPED_TAIL + 1)));
  assert.ok(!checkTypedTail(address, address.slice(0, TYPED_TAIL)));
});

const NOW = 1_800_000_000;
const payout = (to: string) =>
  openProposal(
    createClassicPayout({
      account: Keypair.random().publicKey(),
      creator: Keypair.random().publicKey(),
      accountSequence: "100",
      lines: [{ to, amount: "5" }],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: NOW,
    }),
    NOW,
  );

const noPool = (): never => {
  throw new Error("no pool here");
};

test("the confirm screen asks for the last characters of a payee the treasury never paid, and says what it could not read", async () => {
  const to = Keypair.random().publicKey();
  const screen = await confirmScreen(undefined, noPool, TESTNET, payout(to), { payees: {} });
  assert.equal(screen.view.chunks.length, 1);
  assert.deepEqual(screen.plan.firstPayees, [to]);
  assert.equal(screen.plan.kind, "yes-no");
  assert.ok(screen.payeeCheck?.unavailable.some((u) => /dust guard unavailable/.test(u)));
  const withoutGuard = await confirmScreen(undefined, noPool, TESTNET, payout(to));
  assert.equal(withoutGuard.payeeCheck, undefined);
  assert.deepEqual(withoutGuard.plan.firstPayees, []);
  const exec = await confirmScreen(undefined, noPool, TESTNET, payout(to), { alwaysTyped: true });
  assert.equal(exec.plan.kind, "type-id");
});

test("a look-alike of a payee already paid makes the proposal id typed", async () => {
  const to = Keypair.random().publicKey();
  const known = `${to.slice(0, 8)}${to.slice(8, -8).split("").reverse().join("")}${to.slice(-8)}`;
  const screen = await confirmScreen(undefined, noPool, TESTNET, payout(to), {
    payees: {
      book: { label: "the browser's own list", known: [{ address: known, source: "book" }] },
    },
  });
  assert.equal(screen.payeeCheck?.critical.length, 1);
  assert.equal(screen.plan.kind, "type-id");
  assert.deepEqual(screen.plan.reasons, ["critical payee finding: lookalike"]);
});
