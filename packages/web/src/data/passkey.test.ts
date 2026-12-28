import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePasskeySignerText } from "@motion-carried/core";
import {
  type PasskeyMaker,
  registerPasskeyLine,
  rememberedPasskeys,
  signerNamesHere,
} from "./passkey.js";
import { fakePool, testApp } from "./test-support.js";

const SITE = "https://motion-carried.vercel.app";

const maker = (origin: string): PasskeyMaker => ({
  rpId: new URL(origin).hostname,
  origin,
  create: async () => ({
    publicKey65: new Uint8Array([4, ...Array.from({ length: 64 }, (_, i) => i)]),
    credentialId: new Uint8Array([1, 2, 3]),
  }),
});

const memory = () => {
  const held = new Map<string, string>();
  return {
    getItem: (k: string) => held.get(k) ?? null,
    setItem: (k: string, v: string) => void held.set(k, v),
  };
};

test("a registered passkey gives a signer line and is shown again on its own host", async () => {
  const store = memory();
  const made = await registerPasskeyLine(testApp(fakePool({})), maker(SITE), store, " ana ");
  assert.equal(parsePasskeySignerText(made.line).fingerprint, made.fingerprint);
  assert.deepEqual(rememberedPasskeys(store, "motion-carried.vercel.app"), [made]);
  assert.deepEqual(rememberedPasskeys(store, "localhost"), []);
});

test("a site whose approvals would be refused makes no passkey", async () => {
  await assert.rejects(
    registerPasskeyLine(testApp(fakePool({})), maker("https://preview.example"), memory(), "ana"),
    /not accepted/,
  );
});

test("a page served from a host the product does not list is refused although the app was built with that origin", async () => {
  const origin = "https://preview-abc.vercel.app";
  const app = testApp(fakePool({}), undefined, {}, origin);
  assert.ok(
    app.passkey.origins.includes(origin),
    "the page's own origin is kept to verify assertions",
  );
  assert.ok(!app.acceptedSites.includes(origin));
  const store = memory();
  await assert.rejects(registerPasskeyLine(app, maker(origin), store, "ana"), /not accepted/);
  assert.deepEqual(rememberedPasskeys(store, "preview-abc.vercel.app"), []);
});

test("a self-hosted copy built with its own site in the list makes passkeys there", async () => {
  const origin = "https://treasury.example";
  const app = testApp(fakePool({}), undefined, {}, origin, [origin]);
  assert.ok(app.acceptedSites.includes(origin));
  const store = memory();
  const made = await registerPasskeyLine(app, maker(origin), store, "ana");
  assert.deepEqual(rememberedPasskeys(store, "treasury.example"), [made]);
});

test("a registered passkey carries its longer check, the same hash as its name, and the names this browser remembers are keyed by the whole key", async () => {
  const store = memory();
  const made = await registerPasskeyLine(testApp(fakePool({})), maker(SITE), store, "ana");
  assert.match(made.check, /^[0-9a-f]{5} [0-9a-f]{5} [0-9a-f]{5} [0-9a-f]{5}$/);
  assert.equal(made.check.replaceAll(" ", "").slice(0, 8), made.fingerprint);
  // the line that is copied is the one it always was: public key, id and the eight character check
  assert.match(made.line, /^passkey:[0-9a-f]+-[0-9a-f]{8}$/);
  const names = signerNamesHere(store, "motion-carried.vercel.app");
  assert.equal(names.byKeyData?.get(made.keyDataHex), "ana");
  assert.equal(names.byKeyData?.has(made.fingerprint), false, "the eight characters name nothing");
});
