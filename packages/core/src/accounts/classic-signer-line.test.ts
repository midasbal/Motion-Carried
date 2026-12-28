import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { parseClassicSignerLine } from "./classic-signer-line.js";

const G = Keypair.random().publicKey();

test("a signer line is a key or a name with a whole weight from 1 to 255 in digits, and nothing else is read", () => {
  assert.deepEqual(parseClassicSignerLine(G), { kind: "key", key: G, weight: 1 });
  assert.deepEqual(parseClassicSignerLine(` ${G}:3 `), { kind: "key", key: G, weight: 3 });
  assert.deepEqual(parseClassicSignerLine("ana:255"), { kind: "name", name: "ana", weight: 255 });
  assert.deepEqual(parseClassicSignerLine("ana"), { kind: "name", name: "ana", weight: 1 });
  const refused = (line: string): string => {
    const r = parseClassicSignerLine(line);
    assert.equal(r.kind, "refused", line);
    return (r as { problem: string }).problem;
  };
  for (const odd of ["1e1", "0x10", "3.0", " 3", "-1", "+2", "1_0", ""]) {
    refused(`${G}:${odd}`);
  }
  assert.match(refused(`${G}:0`), /whole number from 1 to 255/);
  assert.match(refused(`${G}:256`), /whole number from 1 to 255/);
  assert.deepEqual(parseClassicSignerLine(`${G}:1:2`), {
    kind: "name",
    name: `${G}:1`,
    weight: 2,
  });
  assert.match(refused(`delegated:${G}:1`), /plain keys/);
  // The last character is changed to one it is not, so the checksum is wrong whatever key was drawn.
  const wrong = G.endsWith("A") ? "B" : "A";
  assert.match(refused(`${G.slice(0, -1)}${wrong}:1`), /not a valid G address/);
});
