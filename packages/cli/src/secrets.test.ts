import assert from "node:assert/strict";
import { test } from "node:test";
import { TESTNET } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import type { Io } from "./io.js";
import { loadSigner } from "./secrets.js";

const io: Io = {
  out: () => undefined,
  err: () => undefined,
  stdinLine: async () => {
    throw new Error("nothing was piped");
  },
  terminal: undefined,
} as unknown as Io;

test("a secret key set in the environment is never taken: a command that signs still asks for --key or --key-stdin", async () => {
  const secret = Keypair.random().secret();
  const names = [
    "STELLAR_SECRET_KEY",
    "STELLAR_SECRET",
    "SECRET_KEY",
    "SECRET",
    "CARRIED_SECRET",
    "CARRIED_KEY",
    "CARRIED_SECRET_KEY",
    "MOTION_CARRIED_SECRET",
    "MOTION_CARRIED_KEY",
    "SOURCE_SECRET",
  ];
  const before = names.map((n) => [n, process.env[n]] as const);
  for (const n of names) process.env[n] = secret;
  try {
    await assert.rejects(
      loadSigner({}, TESTNET, io),
      (e: Error) => e instanceof UsageError && /needs a key: --key NAME/.test(e.message),
    );
  } finally {
    for (const [n, v] of before) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  }
});
