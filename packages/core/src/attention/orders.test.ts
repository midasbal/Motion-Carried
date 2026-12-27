import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import type { AuthorityMap, AuthorityRoute } from "../authority/types.js";
import type { ContractHealth } from "../rent/health.js";
import { attentionOf } from "./attention.js";

const TREASURY = StrKey.encodeContract(Buffer.alloc(32, 1));
const PAYEE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));
const NOW = 1_800_000_000;

const route = (id: number, nextDue: number, left = 5): AuthorityRoute =>
  ({
    id: `rule:${id}`,
    title: `"rent ${id}" (rule ${id})`,
    ruleId: id,
    status: "usable",
    order: {
      token: "T",
      payee: PAYEE,
      amount: "5",
      display: "5 XLM",
      periodSeconds: "2592000",
      payments: 12,
      paymentsLeft: left,
      nextDue: String(nextDue),
      text: "",
    },
  }) as unknown as AuthorityRoute;

const map = (routes: AuthorityRoute[]): AuthorityMap =>
  ({
    kind: "smart",
    account: TREASURY,
    routes,
    capabilities: [],
    aloneKeys: [],
    lossStops: [],
    signers: [],
    notes: [],
  }) as unknown as AuthorityMap;

const entryOf = (id: number, state: string, daysLeft?: number) => ({
  label: `standing order of rule ${id} (stored by the standing order policy)`,
  state,
  ...(daysLeft === undefined ? {} : { daysLeft }),
});
const healthOf = (entries: unknown[]): ContractHealth =>
  ({
    kind: "contract",
    entries,
    verdict: { kind: "healthy", line: "ok" },
    ruleExpiries: [],
  }) as unknown as ContractHealth;

const texts = (a: ReturnType<typeof attentionOf>, kind: string): string[] =>
  a.items.filter((i) => i.kind === kind).map((i) => i.text);

test("a due order, an overdue one and one falling due soon are each listed with the command that sends it", () => {
  const a = attentionOf({
    treasury: TREASURY,
    closeTime: NOW,
    authority: map([
      route(3, NOW - 3_600), // due an hour ago: inside the grace
      route(4, NOW - 3 * 86_400), // overdue
      route(5, NOW + 6 * 3_600), // within a day
      route(6, NOW + 10 * 86_400), // far off: nothing
      route(7, NOW - 86_400, 0), // finished: nothing
    ]),
    notChecked: [],
  });
  const due = texts(a, "order-due");
  assert.equal(due.length, 2);
  assert.match(
    due[0] ?? "",
    /rule 3\) has a payment due: 5 XLM to G.*carried order trigger C.* --rule 3/,
  );
  assert.match(due[1] ?? "", /rule 5\) falls due from/);
  assert.match(
    texts(a, "order-overdue")[0] ?? "",
    /^OVERDUE: standing order "rent 4" \(rule 4\) /,
    "the name and the rule number are said once, the way the authority map titles a route",
  );
  assert.equal(a.items.filter((i) => /rule [67]\)/.test(i.text)).length, 0);
  assert.equal(a.items.find((i) => i.kind === "order-overdue")?.urgency, "now");
});

test("without the network's clock no order is judged, and that is said as not checked", () => {
  const a = attentionOf({
    treasury: TREASURY,
    authority: map([route(3, NOW - 99)]),
    notChecked: [],
  });
  assert.equal(a.items.length, 0);
  assert.match(a.notChecked.join("\n"), /standing orders: the network's clock was not read/);
});

test("an order whose stored entry is archived or close to it is named, not left to the general rent line", () => {
  const a = attentionOf({
    treasury: TREASURY,
    closeTime: NOW,
    authority: map([route(3, NOW + 10 * 86_400), route(4, NOW + 10 * 86_400)]),
    health: healthOf([entryOf(3, "archived"), entryOf(4, "expiring", 12.3)]),
    notChecked: [],
  });
  const entries = a.items.filter((i) => i.kind === "order-entry");
  assert.equal(entries.length, 2);
  assert.equal(entries.find((i) => /rule 3\)/.test(i.text))?.urgency, "now");
  assert.match(
    entries.find((i) => /rule 3\)/.test(i.text))?.text ?? "",
    /is archived.*carried restore/,
  );
  assert.equal(entries.find((i) => /rule 4\)/.test(i.text))?.urgency, "soon");
  assert.match(
    entries.find((i) => /rule 4\)/.test(i.text))?.text ?? "",
    /12\.3 days.*carried extend/,
  );
});
