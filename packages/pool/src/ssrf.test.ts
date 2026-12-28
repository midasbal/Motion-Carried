import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import {
  gate,
  parseWebhookUrl,
  realIo,
  refuseAddress,
  vetHost,
  vetHostAll,
  type WebhookIo,
  WebhookRefused,
} from "./ssrf.js";

const REFUSED_ADDRESSES: readonly [string, RegExp][] = [
  ["0.0.0.0", /unspecified/],
  ["0.1.2.3", /unspecified/],
  ["10.0.0.1", /private/],
  ["10.255.255.255", /private/],
  ["100.64.0.1", /carrier-grade/],
  ["100.127.255.255", /carrier-grade/],
  ["127.0.0.1", /loopback/],
  ["127.255.255.254", /loopback/],
  ["169.254.169.254", /link-local/],
  ["172.16.0.1", /private/],
  ["172.31.255.255", /private/],
  ["192.168.1.1", /private/],
  ["192.0.0.1", /reserved/],
  ["192.0.2.1", /documentation/],
  ["198.18.0.1", /benchmarking/],
  ["198.51.100.1", /documentation/],
  ["203.0.113.1", /documentation/],
  ["224.0.0.1", /multicast/],
  ["239.255.255.255", /multicast/],
  ["240.0.0.1", /reserved/],
  ["255.255.255.255", /reserved/],
  ["::", /unspecified/],
  ["::1", /loopback/],
  ["0:0:0:0:0:0:0:1", /loopback/],
  ["::ffff:127.0.0.1", /IPv4-mapped form of a loopback/],
  ["::ffff:7f00:1", /IPv4-mapped form of a loopback/],
  ["::ffff:10.1.2.3", /IPv4-mapped form of a private/],
  ["::ffff:a9fe:a9fe", /IPv4-mapped form of a link-local/],
  ["::ffff:8.8.8.8", /IPv4-mapped/],
  ["::127.0.0.1", /IPv4-compatible/],
  ["64:ff9b::7f00:1", /NAT64/],
  ["64:ff9b::808:808", /NAT64/],
  ["64:ff9b:1::1", /NAT64/],
  ["100::1", /discard/],
  ["2001::1", /Teredo/],
  ["2001:db8::1", /documentation/],
  ["2002:7f00:1::", /6to4/],
  ["fc00::1", /unique-local/],
  ["fd12:3456:789a::1", /unique-local/],
  ["fe80::1", /link-local/],
  ["febf::1", /link-local/],
  ["fec0::1", /site-local/],
  ["ff02::1", /multicast/],
  ["3fff::1", /documentation/],
  ["not an address", /does not understand|not an address/],
];

const PUBLIC_ADDRESSES = [
  "8.8.8.8",
  "1.1.1.1",
  "172.32.0.1",
  "172.15.255.255",
  "100.63.255.255",
  "100.128.0.1",
  "2606:4700:4700::1111",
  "2a00:1450:4001::1",
];

test("every address class that reaches a private network is refused, and ordinary public ones are not", () => {
  for (const [address, why] of REFUSED_ADDRESSES) {
    const got = refuseAddress(address);
    assert.ok(got, `${address} should be refused`);
    assert.match(got ?? "", why, address);
  }
  for (const address of PUBLIC_ADDRESSES) {
    assert.equal(refuseAddress(address), undefined, `${address} should be allowed`);
  }
});

const REFUSED_URLS: readonly [string, RegExp][] = [
  ["http://example.com/hook", /https/],
  ["ftp://example.com/hook", /https/],
  ["https://127.0.0.1/hook", /host name/],
  ["https://2130706433/hook", /host name/],
  ["https://0x7f.1/hook", /host name/],
  ["https://0177.0.0.1/hook", /host name/],
  ["https://0x7f000001/hook", /host name/],
  ["https://127.1/hook", /host name/],
  ["https://169.254.169.254/latest/meta-data", /host name/],
  ["https://100.64.0.1/", /host name/],
  ["https://[::1]/hook", /host name/],
  ["https://[::ffff:127.0.0.1]/hook", /host name/],
  ["https://[fd12::1]/hook", /host name/],
  ["https://localhost/hook", /private network/],
  ["https://LOCALHOST./hook", /private network/],
  ["https://app.localhost/hook", /private network/],
  ["https://db.railway.internal/hook", /private network/],
  ["https://metadata.google.internal/", /private network/],
  ["https://printer.local/", /private network/],
  ["https://intranet/hook", /private network/],
  ["https://user:pass@example.com/hook", /user name/],
  ["https://example.com:8080/hook", /port 443/],
  ["https://example.com:22/hook", /port 443/],
  ["https://exa mple.com/hook", /spaces/],
  ["", /characters/],
  [`https://example.com/${"a".repeat(600)}`, /characters/],
  ["not-a-url", /not a URL/],
];

test("a webhook URL must be https on port 443 to a host name, and every odd way of writing an address is refused", () => {
  for (const [url, why] of REFUSED_URLS) {
    assert.throws(
      () => parseWebhookUrl(url),
      (e: unknown) => e instanceof WebhookRefused && why.test(e.message),
      url,
    );
  }
  for (const ok of [
    "https://example.com/hook",
    "https://hooks.slack.com/services/T0/B0/xyz",
    "https://discord.com/api/webhooks/1/abc?wait=true",
    "https://example.com:443/hook",
  ]) {
    assert.doesNotThrow(() => parseWebhookUrl(ok), ok);
  }
  // Loopback and plain http are only possible with the test switch, and then only for loopback.
  assert.throws(() => parseWebhookUrl("http://127.0.0.1:9000/hook"));
  assert.doesNotThrow(() => parseWebhookUrl("http://127.0.0.1:9000/hook", { allowLoopback: true }));
  assert.throws(() => parseWebhookUrl("http://10.0.0.1/hook", { allowLoopback: true }));
  assert.throws(() => parseWebhookUrl("http://example.com/hook", { allowLoopback: true }));
});

const answering = (...answers: string[]): WebhookIo => ({
  resolve: async () => answers,
  send: async () => ({ status: 204 }),
});

test("a name whose DNS answer is private, in any form, or partly private, is refused; a public answer gives the address to use", async () => {
  const url = new URL("https://hooks.example.com/x");
  for (const bad of [
    "10.0.0.7",
    "127.0.0.1",
    "169.254.169.254",
    "::1",
    "fd12::5",
    "::ffff:10.0.0.1",
  ]) {
    await assert.rejects(vetHost(url, answering(bad)), /not allowed/, bad);
  }
  await assert.rejects(vetHost(url, answering("8.8.8.8", "10.0.0.7")), /not allowed/);
  await assert.rejects(vetHost(url, answering()), /does not resolve/);
  const failing: WebhookIo = {
    resolve: async () => {
      throw new Error("ENOTFOUND");
    },
    send: async () => ({ status: 204 }),
  };
  await assert.rejects(
    vetHost(url, failing),
    (e: unknown) => e instanceof WebhookRefused && e.retryable,
  );
  assert.equal(
    await vetHost(url, answering("93.184.216.34", "2606:2800:220:1::1")),
    "93.184.216.34",
  );
  // The test switch lets a loopback answer through and nothing else.
  assert.equal(await vetHost(url, answering("127.0.0.1"), { allowLoopback: true }), "127.0.0.1");
  await assert.rejects(vetHost(url, answering("10.0.0.7"), { allowLoopback: true }), /not allowed/);
});

test("a host name made only of hex letters and digits is a name, not an IP address", () => {
  for (const ok of [
    "https://dead.cafe/hook",
    "https://beef.example.com/hook",
    "https://face.b00c.io/hook",
    "https://a.b.c.fed/hook",
  ]) {
    assert.doesNotThrow(() => parseWebhookUrl(ok), ok);
  }
  // Real address forms are still refused, whatever their notation.
  for (const bad of [
    "https://1.2.3.4/hook",
    "https://0x7f.0x0.0x0.0x1/hook",
    "https://0x7f000001/hook",
    "https://017700000001/hook",
    "https://2130706433/hook",
    "https://[2606:4700::1111]/hook",
  ]) {
    assert.throws(
      () => parseWebhookUrl(bad),
      (e: unknown) => e instanceof WebhookRefused && /host name/.test(e.message),
      bad,
    );
  }
});

test("a name that never resolves is given up on at the deadline, and the refusal can be retried", async () => {
  const url = new URL("https://slow.example.com/x");
  const hung: WebhookIo = {
    resolve: () => new Promise<never>(() => {}),
    send: async () => ({ status: 204 }),
  };
  const t0 = Date.now();
  await assert.rejects(
    vetHostAll(url, hung, { dnsDeadlineMs: 40 }),
    (e: unknown) => e instanceof WebhookRefused && e.retryable && /in time/.test(e.message),
  );
  assert.ok(Date.now() - t0 < 1500, "it did not wait for the resolver");
});

test("every vetted address is returned, in the resolver's order and at most three", async () => {
  const url = new URL("https://hooks.example.com/x");
  const four = ["93.184.216.34", "8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"];
  assert.deepEqual(await vetHostAll(url, answering(...four)), four.slice(0, 3));
  await assert.rejects(vetHostAll(url, answering("8.8.8.8", "169.254.169.254")), /not allowed/);
});

test("a name is looked up in c-ares and never by the system resolver whose threads the rest of the pool shares", () => {
  const source = readFileSync(new URL("./ssrf.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /import \{[^}]*\blookup\b[^}]*\} from "node:dns/);
  assert.match(source, /new Resolver\(/);
});

test("at most the allowed number of names are resolved at once, a few more wait and the rest are put off", async () => {
  const run = gate(2, 2);
  let running = 0;
  let peak = 0;
  const release: Array<() => void> = [];
  const job = () =>
    run(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise<void>((r) => release.push(r));
      running -= 1;
      return "ok";
    });
  const started = [job(), job(), job(), job()];
  await new Promise((r) => setImmediate(r));
  assert.equal(running, 2, "two run, two wait");
  await assert.rejects(job(), (e: Error) => e instanceof WebhookRefused && e.retryable);
  while (started.length > 0 && release.length > 0) {
    release.shift()?.();
    await new Promise((r) => setImmediate(r));
  }
  while (release.length > 0) {
    release.shift()?.();
    await new Promise((r) => setImmediate(r));
  }
  assert.deepEqual(await Promise.all(started), ["ok", "ok", "ok", "ok"]);
  assert.equal(peak, 2, "never more than two at once");
});

test("the connection goes to the vetted address and the name is never resolved again: a host name that has no address still reaches the server it was pinned to", async () => {
  const seen: { host: string | undefined; method: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString();
    });
    req.on("end", () => {
      seen.push({ host: req.headers.host, method: req.method, body });
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const response = await realIo.send({
      url: new URL(`http://pinned-name.invalid:${port}/hook`),
      address: "127.0.0.1",
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
      timeoutMs: 5000,
    });
    assert.equal(response.status, 204);
    assert.deepEqual(seen, [
      { host: `pinned-name.invalid:${port}`, method: "POST", body: '{"a":1}' },
    ]);
  } finally {
    server.close();
  }
});
