import assert from "node:assert/strict";
import { test } from "node:test";
import { MAINNET, notDeployedMessage } from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import type { Io } from "../io.js";
import { run } from "../main.js";
import { FIRST_IN_EXPECT } from "../order-input.js";

const ACCOUNT = StrKey.encodeContract(new Uint8Array(32).fill(1));
const TOKEN = StrKey.encodeContract(new Uint8Array(32).fill(2));
const PAYEE = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(9));

function fakeIo(): { io: Io; text: () => string } {
  const lines: string[] = [];
  return {
    text: () => lines.join(""),
    io: {
      out: (t) => void lines.push(t),
      err: (t) => void lines.push(t),
      terminal: undefined,
      stdinLine: async () => {
        throw new Error("no stdin");
      },
    },
  };
}

const create = [
  "order",
  "create",
  ACCOUNT,
  "--token",
  TOKEN,
  "--to",
  PAYEE,
  "--amount",
  "1500",
  "--every",
  "30d",
  "--payments",
  "12",
  "--first",
  "2027-01-03T09:00",
  "--key",
  "alice",
];

test("every order command is listed in help under its own heading", async () => {
  const h = fakeIo();
  assert.equal(await run(["help"], h.io), 0);
  const text = h.text();
  assert.match(text, /Standing orders/);
  for (const c of ["order create", "order list", "order trigger", "order cancel"]) {
    assert.ok(text.includes(c), c);
  }
});

test("creating an order where the policy is not deployed says so plainly, before anything is read", async () => {
  const h = fakeIo();
  assert.equal(await run([...create, "--network", "mainnet"], h.io), 2);
  const said = h.text();
  assert.ok(said.includes(notDeployedMessage(MAINNET)), said);
  assert.match(said, /not deployed on mainnet yet/);
});

test("--expect with --first-in is refused before anything is read, with one sentence", async () => {
  const h = fakeIo();
  const args = create.filter((a, i, all) => a !== "--first" && all[i - 1] !== "--first");
  assert.equal(await run([...args, "--first-in", "7d", "--expect", "abcdef123456"], h.io), 2);
  assert.equal(h.text().trim(), FIRST_IN_EXPECT);
});

test("the order commands that read the network refuse --offline, and sending refuses the main network", async () => {
  const off = fakeIo();
  assert.equal(await run(["order", "list", ACCOUNT, "--offline"], off.io), 2);
  assert.match(off.text(), /needs the network/);
  const main = fakeIo();
  assert.equal(
    await run(
      ["order", "trigger", ACCOUNT, "--rule", "3", "--key", "alice", "--network", "mainnet"],
      main.io,
    ),
    2,
  );
  assert.match(main.text(), /test network only|testnet only|read-only/i);
});

test("an order's payment is asked for by rule and a missing rule is a usage error", async () => {
  const h = fakeIo();
  assert.equal(await run(["order", "cancel", ACCOUNT, "--key", "alice"], h.io), 2);
  const t = fakeIo();
  assert.equal(await run(["order", "trigger", ACCOUNT, "--key", "alice"], t.io), 2);
});
