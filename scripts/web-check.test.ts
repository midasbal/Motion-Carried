import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BuiltApp,
  hostedBuildProblems,
  originsIn,
  policyOf,
  problemsOf,
} from "./web-check.js";
import { contentSecurityPolicy, webOrigins } from "./web-config.js";

const origins = webOrigins({});
const vercelWith = (value: string) => ({
  headers: [{ source: "/(.*)", headers: [{ key: "Content-Security-Policy", value }] }],
});
const good = vercelWith(contentSecurityPolicy(origins));
const html =
  '<!doctype html><html><head><script type="module" crossorigin src="/assets/a.js"></script><link rel="stylesheet" href="/assets/a.css"></head><body><div id="root"></div></body></html>';
const SHA = "c9".repeat(32);
const problems = (a: BuiltApp, v: unknown, o: typeof origins, labOff: boolean): string[] =>
  problemsOf(a, v, o, labOff, SHA);
const app = (over: Partial<BuiltApp> = {}): BuiltApp => ({
  html,
  wasm: { "assets/digest_check-x.wasm": SHA },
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
  assert.deepEqual(problems(app(), good, origins, true), []);
});

test("a changed pool without a changed vercel.json fails and names both lists", () => {
  const changed = webOrigins({ VITE_POOL_URL: "https://other.example" });
  const found = problems(app(), good, changed, true);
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
  assert.deepEqual(problems(app(), {}, origins, true), [
    "vercel.json sends no Content-Security-Policy.",
  ]);
});

test("an address nothing explains is reported with its file", () => {
  const found = problems(
    app({ scripts: { "b.js": 'fetch("https://tracker.example/x")' } }),
    good,
    origins,
    true,
  );
  assert.ok(found.some((p) => p.startsWith("b.js contains the address https://tracker.example")));
});

test("a build made with another pool than the one this check reads is reported", () => {
  const found = problems(app({ scripts: { "a.js": "1" } }), good, origins, true);
  assert.ok(found.some((p) => p.includes("No script of the build contains the pool")));
});

test("inline script, style, handler and an outside source in the page are reported", () => {
  const bad =
    '<script>x()</script><style>a{}</style><div style="x" onclick="y()"></div><script src="https://cdn.example/a.js"></script>';
  const found = problems(app({ html: bad }), good, origins, true).join("\n");
  assert.match(found, /inline script/);
  assert.match(found, /inline style/);
  assert.match(found, /inline event handler/);
  assert.match(found, /cdn\.example/);
});

test("lab code in a build made without VITE_LAB=on is reported, and tolerated when the lab is on", () => {
  const lab = app({ scripts: { "a.js": `"${origins.pool}" "/lab/wallet"` } });
  assert.equal(problems(lab, good, origins, true).length, 1);
  assert.deepEqual(problems(lab, good, origins, false), []);
});

test("the build must hold exactly the checker file, and it must be the recorded one", () => {
  const none = problems(app({ wasm: {} }), good, origins, true);
  assert.match(none.join("\n"), /exactly the independent checker WebAssembly file, and has none/);
  const two = problems(
    app({ wasm: { "assets/a.wasm": SHA, "other/b.wasm": SHA } }),
    good,
    origins,
    true,
  ).join("\n");
  assert.match(two, /has 2: assets\/a\.wasm, other\/b\.wasm/);
  const changed = problems(
    app({ wasm: { "assets/a.wasm": "00".repeat(32) } }),
    good,
    origins,
    true,
  );
  assert.equal(changed.length, 1);
  assert.match(changed[0] ?? "", /has sha256 0{64}, not the (c9){32} that contracts\/artifacts/);
});

test("the policy may compile WebAssembly and nothing more: script-src is exact", () => {
  const loose = contentSecurityPolicy(origins).replace(
    "script-src 'self' 'wasm-unsafe-eval'",
    "script-src 'self' 'unsafe-eval'",
  );
  const found = problems(app(), vercelWith(loose), origins, true).join("\n");
  assert.match(
    found,
    /vercel\.json has script-src 'self' 'unsafe-eval', not script-src 'self' 'wasm-unsafe-eval'/,
  );
  assert.match(found, /does not match this build's settings/);
});

test("code run from a string is reported, a method or a longer name is not", () => {
  const calls = problems(
    app({
      scripts: { "a.js": `${origins.pool}; eval("1"); new Function("return 1"); Function("x")` },
    }),
    good,
    origins,
    true,
  ).join("\n");
  assert.match(calls, /a\.js runs code from a string \(eval\(, new Function\(, Function\(\)/);
  const fine = app({
    scripts: {
      "a.js": `${origins.pool}; x.eval(1); invokeHostFunction(2); new HostFunction(3); medieval(4)`,
    },
  });
  assert.deepEqual(problems(fine, good, origins, true), []);
});

test("a build made on Vercel fails with any extra passkey site, and a self-hosted build may list its own", () => {
  assert.deepEqual(hostedBuildProblems({ VERCEL: "1" }), []);
  assert.deepEqual(hostedBuildProblems({ VERCEL: "1", VITE_PASSKEY_ORIGINS: " , " }), []);
  assert.match(
    hostedBuildProblems({ VERCEL: "1", VITE_PASSKEY_ORIGINS: "https://mine.example" }).join(""),
    /VITE_PASSKEY_ORIGINS is set in a build made on Vercel/,
  );
  assert.equal(
    hostedBuildProblems({
      VERCEL: "1",
      VITE_PASSKEY_ORIGINS: "http://localhost:5173,https://a.example",
    }).length,
    1,
  );
  assert.deepEqual(hostedBuildProblems({ VITE_PASSKEY_ORIGINS: "https://mine.example" }), []);
  assert.deepEqual(
    hostedBuildProblems({ VERCEL: "0", VITE_PASSKEY_ORIGINS: "https://mine.example" }),
    [],
  );
});

test("the lab is left out of a build unless it says VITE_LAB=on, so a build with the variable missing, empty or off has none", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(
    new URL("../../packages/web/src/lab/enabled.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /LAB_ENABLED = import\.meta\.env\.VITE_LAB === "on";/);
});
