import assert from "node:assert/strict";
import { test } from "node:test";
import { describeAuditPack } from "../books/audit.js";
import { payerShortfall } from "./app.js";

test("a payer that cannot carry the plan is told what it can spend and what is needed, and nothing was sent", () => {
  const poor = { balances: [{ asset_type: "native", balance: "2.0000000" }], subentry_count: 0 };
  const rich = { balances: [{ asset_type: "native", balance: "500.0000000" }], subentry_count: 0 };
  const said = payerShortfall(poor as never, 40_000_000n, 30_000_000_000n);
  assert.match(
    said ?? "",
    /can spend 1 XLM.*costs 4 XLM.*up to 3000 XLM.*on hand.*Nothing was sent\.$/s,
  );
  assert.equal(payerShortfall(rich as never, 40_000_000n, 30_000_000n), undefined);
});

test("an audit pack is described the same way wherever it is made", () => {
  assert.equal(
    describeAuditPack({ assets: 1, proposals: 2, transactions: 1, proven: true }),
    "1 asset, 2 proposals, 1 transaction with approvers. The statement is proven against the chain.",
  );
  assert.match(
    describeAuditPack({ assets: 2, proposals: 0, transactions: 0, proven: false }),
    /^2 assets, 0 proposals, 0 transactions with approvers\. The statement is NOT fully proven/,
  );
});
