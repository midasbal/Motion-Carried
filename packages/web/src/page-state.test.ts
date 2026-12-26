import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { noCreation, payerForNextPlan } from "./data/create.js";
import { mayPost } from "./data/independent.js";
import { ErrorBoundary } from "./error-boundary.js";

test("a page that failed while drawing shows one sentence and a reload button, and a page that did not is shown as it is", () => {
  const child = createElement("p", { id: "child" }, "the page");
  const fine = new ErrorBoundary({ children: child });
  assert.equal(renderToStaticMarkup(fine.render() as never), '<p id="child">the page</p>');
  const broken = new ErrorBoundary({ children: child });
  broken.state = ErrorBoundary.getDerivedStateFromError();
  const html = renderToStaticMarkup(broken.render() as never);
  assert.match(html, /data-state="crashed"/);
  assert.match(html, /data-testid="page-crashed"/);
  assert.match(
    html,
    /Something on this page failed while it was being drawn\. Nothing was signed or sent by the failure itself/,
  );
  assert.match(html, /Reload the page/);
  assert.ok(!html.includes("the page</p>"), "what failed is not drawn again");
});

test("a render that throws is handed to the boundary's state and logged once with its component stack", () => {
  const seen: unknown[][] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => void seen.push(args);
  try {
    const boundary = new ErrorBoundary({ children: null });
    boundary.componentDidCatch(new Error("a page broke"), { componentStack: "at Page" } as never);
  } finally {
    console.error = log;
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.[0], "A page stopped drawing:");
  assert.equal(seen[0]?.[2], "at Page");
  assert.deepEqual(ErrorBoundary.getDerivedStateFromError(), { failed: true });
});

test("the buttons that sign, paste or post stay pressed down while the second check blocks the screen, whatever was typed", () => {
  assert.equal(mayPost(true, { blocked: undefined }), true);
  assert.equal(mayPost(false, { blocked: undefined }), false, "what was typed does not hold");
  assert.equal(mayPost(true, { blocked: "The second check could not run" }), false);
  assert.equal(mayPost(false, { blocked: "x" }), false);
});

test("a new plan starts with nothing of the last creation, and the paying key a finished creation spent is not used again", () => {
  const none = noCreation();
  assert.deepEqual(none, {
    outcome: undefined,
    steps: [],
    stopped: "",
    funded: "",
    removal: undefined,
    promptText: "",
    recordLost: false,
  });
  assert.notEqual(noCreation().steps, none.steps, "each call gives fresh lists");
  const key = Keypair.random();
  assert.equal(payerForNextPlan(true, key), undefined);
  assert.equal(payerForNextPlan(false, key), key, "a key made for a plan that never ran is kept");
  assert.equal(payerForNextPlan(false, undefined), undefined);
});
