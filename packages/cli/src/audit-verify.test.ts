import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { horizonFetch, tamperedPackPair } from "@motion-carried/core/fixtures";
import type { Io } from "./io.js";
import { run } from "./main.js";

function fakeIo(): { io: Io; out: string[] } {
  const out: string[] = [];
  return {
    out,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void out.push(t),
      terminal: undefined,
      stdinLine: async () => {
        throw new Error("no input expected");
      },
    },
  };
}

test("carried audit verify passes an honest pack and refuses one whose payee was changed, naming the line", async (t) => {
  const pair = await tamperedPackPair();
  t.mock.method(globalThis, "fetch", horizonFetch(pair.world));
  const dir = mkdtempSync(join(tmpdir(), "carried-pack-"));
  try {
    const good = join(dir, "honest.json");
    const bad = join(dir, "tampered.json");
    writeFileSync(good, JSON.stringify(pair.honest));
    writeFileSync(bad, JSON.stringify(pair.tampered));
    const a = fakeIo();
    assert.equal(await run(["audit", "verify", good], a.io, {}), 0, a.out.join(""));
    const b = fakeIo();
    assert.equal(await run(["audit", "verify", bad], b.io, {}), 1, b.out.join(""));
    const text = b.out.join("");
    assert.match(text, /counterparty is G[A-Z0-9]+ in the pack and G[A-Z0-9]+ on the chain/);
    assert.ok(text.includes(pair.stranger), "the line names the payee that was put in the pack");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
