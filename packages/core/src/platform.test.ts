import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

test("the library is free of Node-only code, so it bundles for browsers", () => {
  const dir = new URL("./", import.meta.url);
  const offenders: string[] = [];
  for (const f of readdirSync(dir, { recursive: true }) as string[]) {
    if (!f.endsWith(".js") || f.endsWith(".test.js") || f === "fixtures.js") continue;
    const text = readFileSync(new URL(f, dir), "utf8");
    if (/from "node:|require\(|\bBuffer\b|\bprocess\./.test(text)) offenders.push(f);
  }
  assert.deepEqual(offenders, []);
});
