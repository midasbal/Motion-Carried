import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approverName,
  BAD_ID_TEXT,
  checkBand,
  endedNotice,
  isProposalId,
  leadOf,
  shortenAddresses,
  statusLine,
  timelineOf,
  titleOf,
} from "./proposal-words.js";

const PAYEE = "GD3DWQHHLCLDEDK3MJXAREIR6HZI3P7JNOU4PSV5AHXQFQI6UK5WECK4";

test("a heading or a lead never holds a raw address: it is said by its two ends", () => {
  assert.equal(shortenAddresses(`Send 1.5 XLM to ${PAYEE}.`), "Send 1.5 XLM to GD3DW...WECK4.");
  const lead = leadOf({ sentences: [`Send 1 XLM to ${PAYEE}`, "b"], moreSentences: 1 });
  assert.equal(lead, "Send 1 XLM to GD3DW...WECK4 (and 2 more in it)");
  assert.doesNotMatch(lead, /[A-Z2-7]{50}/);
});

test("the title is the drafter's name, else the kind and short id, and a long name stays whole", () => {
  const long = "x".repeat(103);
  assert.equal(titleOf({ label: long, purpose: "payout", shortId: "00188b1a" }), long);
  assert.equal(titleOf({ purpose: "payout", shortId: "00188b1a" }), "Payout 00188b1a");
  assert.equal(
    titleOf({ purpose: "governance", shortId: "ab12cd34" }),
    "Governance change ab12cd34",
  );
});

test("each stage has one status with its tone, and a waiting proposal says how many approvals are missing", () => {
  const pay = { purpose: "payout", needed: 2 } as const;
  assert.deepEqual(statusLine(pay, "proposed", "collecting", 0), {
    text: "Waiting for 2 more approvals",
    tone: "info",
  });
  assert.equal(statusLine(pay, "proposed", "collecting", 1).text, "Waiting for 1 more approval");
  assert.equal(
    statusLine({ purpose: "payout" }, "proposed", "collecting", 0).text,
    "Collecting approvals",
  );
  assert.equal(statusLine(pay, "approved", "ready", 2).text, "Approved: ready to carry out");
  assert.equal(statusLine(pay, "done", "executed", 2).text, "Paid");
  assert.equal(statusLine({ purpose: "governance" }, "done", "executed", 2).text, "Changed");
  assert.equal(statusLine(pay, "refused", "invalidated", 2).tone, "error");
  assert.equal(statusLine(pay, "expired", "expired", 0).tone, "warning");
  assert.equal(statusLine(pay, "cancelled", "invalidated", 0).text, "Cancelled");
});

test("a proposal that ended says so once, with what it means for the money", () => {
  const pay = { purpose: "payout", wasApproved: false } as const;
  assert.equal(endedNotice(pay, "proposed", "collecting"), undefined);
  assert.equal(endedNotice(pay, "approved", "ready"), undefined);
  assert.match(endedNotice(pay, "done", "executed")?.text ?? "", /Nothing is left to do/);
  assert.match(endedNotice(pay, "refused", "invalidated")?.text ?? "", /Nothing was paid\.$/);
  assert.match(
    endedNotice(pay, "expired", "expired")?.text ?? "",
    /before it had its approvals\. Nothing was paid\.$/,
  );
  assert.match(
    endedNotice({ purpose: "payout", wasApproved: true }, "expired", "expired")?.text ?? "",
    /before it was carried out/,
  );
  assert.equal(
    endedNotice(pay, "cancelled", "invalidated")?.text,
    "A signer stopped it. Nothing was paid.",
  );
  assert.match(
    endedNotice({ purpose: "governance", wasApproved: false }, "cancelled", "invalidated")?.text ??
      "",
    /Nothing changed\.$/,
  );
});

test("the check band says what this device did, and a disagreement says not to approve", () => {
  assert.equal(
    checkBand({ blocked: undefined, overridable: false }, "payout").title,
    "Your device rebuilt this payout and checked it",
  );
  assert.equal(
    checkBand({ blocked: "It could not run.", overridable: true }, "payout").tone,
    "warning",
  );
  const bad = checkBand({ blocked: "The payee differs.", overridable: false }, "payout");
  assert.equal(bad.tone, "error");
  assert.match(bad.text, /Do not approve this\.$/);
});

test("the pool's history reads in plain words, a refusal is marked, and a cancel is not called a refusal", () => {
  const rows = timelineOf([
    { at: 1_700_000_000, event: "open", to: "collecting", note: "" },
    { at: 1_700_000_100, event: "revalidate", to: "invalidated", note: "a rule changed" },
    { at: 1_700_000_200, event: "cancel", to: "invalidated", note: "" },
  ]);
  assert.equal(rows[0]?.title, "Proposed and opened for approvals");
  assert.equal(rows[1]?.title, "Refused: it can no longer run as approved");
  assert.equal(rows[1]?.tone, "error");
  assert.equal(rows[2]?.title, "Cancelled by a signer");
  assert.equal(rows[2]?.tone, undefined);
  assert.match(rows[0]?.at ?? "", /^2023-11-14 22:13 UTC$/);
});

test("an approver is named by its passkey name, a long key by its ends", () => {
  assert.equal(approverName("1ced2785 (check 9)"), "1ced2785");
  assert.equal(approverName(PAYEE), "GD3DW...WECK4");
});

test("the proposal page keeps every test id the live sets read, and never uses a raw address as its heading", async () => {
  const { readFileSync } = await import("node:fs");
  const pages = new URL(".", import.meta.url).pathname.replace("/test/dist/data/", "/src/pages/");
  const all = ["proposal-view", "approve", "execute", "lifecycle", "lying-pool"]
    .map((n) => readFileSync(`${pages}${n}.tsx`, "utf8"))
    .join("\n");
  for (const id of [
    "status",
    "independent",
    "decode",
    "chunks",
    "approvals",
    "confirm-facts",
    "approve-result",
    "approve-passkey",
    "approve-as",
    "execute-result",
    "execute-page-key",
    "lifecycle-result",
    "lifecycle-cancel",
    "lying-pool",
    "lie-result",
    "lie-verdict",
  ]) {
    assert.ok(all.includes(`"${id}`) || all.includes(`${id}-`), `the page lost ${id}`);
  }
  const view = readFileSync(`${pages}proposal-view.tsx`, "utf8");
  assert.match(view, /title=\{titleOf\(page\)\}/);
});

test("a proposal id is 64 hexadecimal characters, and anything else gets the words for it", () => {
  assert.ok(isProposalId("0".repeat(64)));
  assert.ok(!isProposalId("0".repeat(63)));
  assert.ok(!isProposalId(PAYEE));
  assert.match(BAD_ID_TEXT, /64 characters/);
});
