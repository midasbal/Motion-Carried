import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const here = (path: string): URL => new URL(`../../../../web/${path}`, import.meta.url);
const BRAND = "public/brand/";

/**
 * The brand folder: every file, its size and its purpose. The PNGs are read from their header, so a
 * file that was replaced by one of another size, or deleted, fails here.
 */
const PNG: Record<string, readonly [number, number]> = {
  "mark-512.png": [512, 512],
  "mark-1024.png": [1024, 1024],
  "mark-transparent-512.png": [512, 512],
  "mark-transparent-1024.png": [1024, 1024],
  "wordmark-2000.png": [2000, 436],
  "wordmark-transparent-2000.png": [2000, 436],
  "wordmark-light-2000.png": [2000, 436],
  "cover-1920x1080.png": [1920, 1080],
  "cover-1500x500.png": [1500, 500],
};
const SVG: Record<string, string> = {
  "mark.svg": "0 0 64 64",
  "mark-transparent.svg": "0 0 64 64",
  "wordmark.svg": "-10 -126 734 160",
  "wordmark-light.svg": "-10 -126 734 160",
};

test("every file in the brand folder is listed here and has the size it is named for", () => {
  const files = readdirSync(here(BRAND)).sort();
  assert.deepEqual(files, [...Object.keys(PNG), ...Object.keys(SVG)].sort());
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const [name, [w, h]] of Object.entries(PNG)) {
    const bytes = readFileSync(here(BRAND + name));
    assert.ok(bytes.subarray(0, 8).equals(signature), `${name} is not a PNG`);
    assert.equal(bytes.readUInt32BE(16), w, `${name} is not ${w} wide`);
    assert.equal(bytes.readUInt32BE(20), h, `${name} is not ${h} high`);
  }
  for (const [name, box] of Object.entries(SVG)) {
    const text = readFileSync(here(BRAND + name), "utf8");
    assert.ok(text.includes(`viewBox="${box}"`), `${name} has not the box ${box}`);
    assert.ok(text.includes("<title>Motion Carried</title>"), `${name} has no title`);
    // Text is drawn as shapes and nothing is fetched: it renders the same anywhere.
    assert.ok(
      !/<text|font-family|@font-face|href=|url\(/.test(text),
      `${name} depends on a font or a file`,
    );
  }
});

test("the brand files use only the palette's own colours", () => {
  const palette = new Set(["#f5f1e7", "#16140f", "#1f3a9c", "#e8e2d1"]);
  for (const name of Object.keys(SVG)) {
    const text = readFileSync(here(BRAND + name), "utf8");
    for (const m of text.matchAll(/#[0-9a-fA-F]{3,8}\b/g))
      assert.ok(palette.has((m[0] as string).toLowerCase()), `${name} uses ${m[0]}`);
  }
});
