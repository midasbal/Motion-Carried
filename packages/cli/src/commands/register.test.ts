import assert from "node:assert/strict";
import { test } from "node:test";
import { PoolError } from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { makeContext } from "../context.js";
import type { Io } from "../io.js";
import { treasuryRegister } from "./books.js";

const treasury = StrKey.encodeContract(Buffer.alloc(32, 7));
const status = {
  kind: "smart",
  fromLedger: 120,
  atCreation: true,
  throughLedger: 130,
  movements: 4,
};

function run(client: Record<string, unknown>) {
  const out: string[] = [];
  const io: Io = {
    out: (x) => void out.push(x),
    err: () => {},
    terminal: undefined,
    stdinLine: async () => "",
  };
  const ctx = makeContext({ pool: "http://pool.test" }, io, {}, { client: () => client as never });
  const args = { positionals: [treasury], options: {} } as never;
  return { out, done: treasuryRegister.run(args, ctx) };
}

test("a first registration prints the status the pool answered with, without reading it again", async () => {
  const r = run({
    registerBook: async () => ({ created: true, status }),
    bookStatus: async () => assert.fail("the status came with the answer"),
  });
  assert.equal(await r.done, 0);
  assert.match(r.out.join(""), /Registered: the pool keeps books for .* from ledger 120/);
});

test("a book the pool already keeps is answered without a status, so the status is read the normal way", async () => {
  const r = run({
    registerBook: async () => ({ created: false }),
    bookStatus: async () => status,
  });
  assert.equal(await r.done, 0);
  assert.match(r.out.join(""), /Already registered: .* holds 4 movements/);
});

test("when that read comes back empty a plain line says a read token may be needed", async () => {
  const r = run({
    registerBook: async () => ({ created: false }),
    bookStatus: async () => {
      throw new PoolError("not_found", "The pool keeps no books for this treasury.");
    },
  });
  assert.equal(await r.done, 0);
  const text = r.out.join("");
  assert.match(text, /Already registered: the pool keeps books for .* but shows no status/);
  assert.match(text, new RegExp(`carried treasury read-token save ${treasury}`));
});

test("a failure other than an empty answer is not hidden", async () => {
  const r = run({
    registerBook: async () => ({ created: false }),
    bookStatus: async () => {
      throw new PoolError("chain_unavailable", "down");
    },
  });
  await assert.rejects(r.done, /down/);
});
