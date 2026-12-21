import assert from "node:assert/strict";
import { test } from "node:test";
import { type BuiltApp, originsIn, policyOf, problemsOf } from "./web-check.js";
import { contentSecurityPolicy, webOrigins } from "./web-config.js";

const origins = webOrigins({});
const vercelWith = (value: string) => ({
  headers: [{ source: "/(.*)", headers: [{ key: "Content-Security-Policy", value }] }],
});
const good = vercelWith(contentSecurityPolicy(origins));
const html =
  '<!doctype html><html><head><script type="module" crossorigin src="/assets/a.js"></script><link rel="stylesheet" href="/assets/a.css"></head><body><div id="root"></div></body></html>';
const app = (over: Partial<BuiltApp> = {}): BuiltApp => ({
  html,
  scripts: { "a.js": `fetch("${origins.pool}/v1/health"); "http://www.w3.org/2000/svg"; "/x"` },
  styles: { "a.css": "body{margin:0}" },
  ...over,
});

test("origins are found in text and reduced to scheme, host and port", () => {
  assert.deepEqual(
    originsIn('a "https://x.example/p?q=1" b http://localhost:5173/y https://x.example'),
    ["http://localhost:5173", "https://x.example"],
  );
});

test("the policy is read from the headers of vercel.json", () => {
  assert.equal(policyOf(good), contentSecurityPolicy(origins));
  assert.equal(policyOf({ headers: [] }), undefined);
  assert.equal(policyOf({}), undefined);
});

test("a clean build passes", () => {
  assert.deepEqual(problemsOf(app(), good, origins, true), []);
});

test("a changed pool without a changed vercel.json fails and names both lists", () => {
  const changed = webOrigins({ VITE_POOL_URL: "https://other.example" });
  const found = problemsOf(app(), good, changed, true);
  assert.ok(
    found.some(
      (p) =>
        p.includes("does not match") &&
        p.includes("other.example") &&
        p.includes("motion-carried-production"),
    ),
  );
});

test("no policy at all is a problem", () => {
  assert.deepEqual(problemsOf(app(), {}, origins, true), [
    "vercel.json sends no Content-Security-Policy.",
  ]);
});

test("an address nothing explains is reported with its file", () => {
  const found = problemsOf(
    app({ scripts: { "b.js": 'fetch("https://tracker.example/x")' } }),
    good,
    origins,
    true,
  );
  assert.ok(found.some((p) => p.startsWith("b.js contains the address https://tracker.example")));
});

test("a build made with another pool than the one this check reads is reported", () => {
  const found = problemsOf(app({ scripts: { "a.js": "1" } }), good, origins, true);
  assert.ok(found.some((p) => p.includes("No script of the build contains the pool")));
});

test("inline script, style, handler and an outside source in the page are reported", () => {
  const bad =
    '<script>x()</script><style>a{}</style><div style="x" onclick="y()"></div><script src="https://cdn.example/a.js"></script>';
  const found = problemsOf(app({ html: bad }), good, origins, true).join("\n");
  assert.match(found, /inline script/);
  assert.match(found, /inline style/);
  assert.match(found, /inline event handler/);
  assert.match(found, /cdn\.example/);
});

test("lab code in a build that says it is off is reported, and tolerated when the lab is on", () => {
  const lab = app({ scripts: { "a.js": `"${origins.pool}" "/lab/wallet"` } });
  assert.equal(problemsOf(lab, good, origins, true).length, 1);
  assert.deepEqual(problemsOf(lab, good, origins, false), []);
});
