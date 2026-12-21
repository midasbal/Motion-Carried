import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { creationRequest } from "@motion-carried/core";
import { findChrome, isStatusNoise, launchBrowser, serveApp } from "./browser.js";
import {
  addVirtualAuthenticator,
  creationRequestJson,
  registerPasskey,
} from "./virtual-authenticator.js";

function cacheWith(...files: string[]): string {
  const home = mkdtempSync(join(tmpdir(), "browser-test-"));
  for (const f of files) {
    const path = join(home, ".cache", "puppeteer", f);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
  }
  return home;
}

test("the browser is the one CHROME_PATH names, else the newest in the puppeteer cache, else its headless shell, else none", () => {
  const home = cacheWith(
    "chrome/linux-99.0.1/chrome-linux64/chrome",
    "chrome/linux-158.0.8127.88/chrome-linux64/chrome",
    "chrome/linux-158.0.900.1/chrome-linux64/chrome",
    "chrome-headless-shell/linux-200.0.1/chrome-headless-shell-linux64/chrome-headless-shell",
  );
  const cache = join(home, ".cache", "puppeteer");
  assert.equal(
    findChrome({}, home),
    join(cache, "chrome", "linux-158.0.8127.88", "chrome-linux64", "chrome"),
  );
  const named = join(home, "mine");
  writeFileSync(named, "");
  assert.equal(findChrome({ CHROME_PATH: named }, home), named);
  // A CHROME_PATH that is not there is not trusted: the cache is looked at instead.
  assert.ok(findChrome({ CHROME_PATH: join(home, "nope") }, home)?.includes("158.0.8127.88"));
  assert.equal(findChrome({ PUPPETEER_CACHE_DIR: join(home, "elsewhere") }, home), undefined);
  rmSync(join(cache, "chrome"), { recursive: true });
  assert.ok(findChrome({}, home)?.endsWith("chrome-headless-shell"));
  assert.equal(findChrome({}, mkdtempSync(join(tmpdir(), "browser-test-"))), undefined);
  rmSync(home, { recursive: true, force: true });
});

test("a failed load with an HTTP status is noise, a blocked request is not", () => {
  assert.equal(
    isStatusNoise(
      "network",
      "Failed to load resource: the server responded with a status of 404 ()",
    ),
    true,
  );
  assert.equal(isStatusNoise("network", "Failed to load resource: net::ERR_BLOCKED_BY_CSP"), false);
  assert.equal(isStatusNoise("security", "Refused to connect"), false);
});

const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'";

function appDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browser-app-"));
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><script defer src="/app.js"></script><script>window.inline = 1</script>
     <main data-state="loading"><input id="name"><button id="go">Go</button><p id="out"></p></main>`,
  );
  writeFileSync(
    join(dir, "app.js"),
    `document.getElementById("go").onclick = () => {
       document.getElementById("out").textContent = "hello " + document.getElementById("name").value;
       document.querySelector("main").dataset.state = "ready";
     };
     fetch("http://127.0.0.1:1/blocked").catch(() => {});`,
  );
  return dir;
}

test("a built app is served with its policy and the index for every path that is not a file", async () => {
  const dir = appDir();
  const app = await serveApp(dir, POLICY);
  try {
    const page = await fetch(`${app.url}/treasury/GABC`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-security-policy"), POLICY);
    assert.match(await page.text(), /id="go"/);
    const script = await fetch(`${app.url}/app.js`);
    assert.equal(script.headers.get("content-type"), "text/javascript");
    const outside = await fetch(`${app.url}/..%2f..%2fetc%2fpasswd`);
    assert.match(await outside.text(), /id="go"/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a real browser fills, clicks, waits for a state and reports what the policy blocked", {
  skip: findChrome() === undefined && "no Chrome: set CHROME_PATH",
  timeout: 60_000,
}, async () => {
  const dir = appDir();
  const app = await serveApp(dir, POLICY);
  const browser = await launchBrowser();
  try {
    const tab = await browser.newTab();
    await tab.goto(`${app.url}/anywhere`);
    // A deferred script runs after the document stops loading: wait for the page's own handler.
    await tab.waitFor("typeof document.querySelector('#go').onclick === 'function'", "the app");
    await tab.fill("#name", "world");
    assert.equal(await tab.click("#go"), true);
    await tab.waitReady("main[data-state]", 10_000);
    assert.equal(await tab.text("#out"), "hello world");
    assert.equal(await tab.click("#missing"), false);
    await tab.waitFor("true", "nothing");
    assert.ok(
      tab.problems.some((p) => /CSP violation: script-src/.test(p)),
      `the inline script was not reported: ${tab.problems.join(" | ")}`,
    );
    assert.ok(
      tab.problems.some((p) => /CSP violation: connect-src/.test(p)),
      `the blocked fetch was not reported: ${tab.problems.join(" | ")}`,
    );
  } finally {
    await browser.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a request for a passkey travels to the page as text and keeps its bytes", () => {
  const req = creationRequest({ rpId: "localhost", rpName: "Motion Carried", name: "ana" });
  const sent = JSON.parse(creationRequestJson(req)) as {
    challenge: string;
    user: { id: string; name: string };
    rp: { id: string };
  };
  assert.deepEqual(new Uint8Array(Buffer.from(sent.challenge, "base64")), req.challenge);
  assert.deepEqual(new Uint8Array(Buffer.from(sent.user.id, "base64")), req.user.id);
  assert.equal(sent.rp.id, "localhost");
  assert.equal(sent.user.name, "ana");
});

test("a virtual authenticator makes a passkey for the page's host that the product parses", {
  skip: findChrome() === undefined && "no Chrome: set CHROME_PATH",
  timeout: 60_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "browser-app-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><main>a page of a site</main>");
  const app = await serveApp(dir);
  const browser = await launchBrowser();
  try {
    const tab = await browser.newTab();
    await addVirtualAuthenticator(tab);
    await tab.goto(`http://localhost:${app.port}/`);
    const first = await registerPasskey(tab, "ana");
    const second = await registerPasskey(tab, "bob");
    assert.equal(first.publicKey65.length, 65);
    assert.equal(first.publicKey65[0], 4);
    assert.notDeepEqual(first.credentialId, second.credentialId);
    assert.equal(tab.problems.length, 0, tab.problems.join(" | "));
  } finally {
    await browser.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
