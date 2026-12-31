import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import {
  APPROVALS,
  CALL_AMOUNT,
  CALL_FROM,
  CALL_TO,
  DIGEST,
  HERO_PROPOSAL,
  HERO_SENTENCE,
  heroBytes,
  PREIMAGE,
} from "./hero/bytes.js";
import { follow, PHASES, progressOf, unitProgress } from "./hero/timeline.js";
import {
  attributeOf,
  choicesFor,
  choicesLine,
  choicesQuery,
  DEFAULT_CHOICES,
  DESIGN_KEYS,
  DESIGN_OPTIONS,
  parseChoices,
  previewOn,
} from "./options.js";

const here = (path: string): URL => new URL(`../../../../web/${path}`, import.meta.url);

test("the choices parse from the address first, the store second, the defaults last", () => {
  const c = parseChoices("?palette=paper&type=nonsense", "palette=graphite&type=serif&mark=stamp");
  assert.equal(c.palette, "paper");
  assert.equal(c.type, "serif");
  assert.equal(c.mark, "stamp");
  assert.equal(c.field, DEFAULT_CHOICES.field);
  assert.deepEqual(parseChoices("", null), DEFAULT_CHOICES);
});

test("the choices survive being written to an address and read back", () => {
  const picked = { ...DEFAULT_CHOICES, palette: "inkwell", enter: "sides", hand: "off" };
  assert.deepEqual(parseChoices(`?${choicesQuery(picked)}`, null), picked);
  const line = choicesLine(picked, "https://example.test");
  for (const key of DESIGN_KEYS) assert.ok(line.includes(DESIGN_OPTIONS[key].label));
  assert.ok(line.includes("https://example.test/?design=1"));
  assert.ok(!/[\u2013\u2014]/.test(line));
});

test("production without the parameter wears the defaults and ignores what was stored", () => {
  const env = {
    previewBuild: false,
    search: "?palette=paper",
    stored: "palette=graphite",
    sessionOn: false,
  };
  assert.equal(previewOn(env), false);
  assert.deepEqual(choicesFor(env), DEFAULT_CHOICES);
  assert.equal(previewOn({ ...env, search: "?design=1&palette=paper" }), true);
  assert.equal(choicesFor({ ...env, search: "?design=1&palette=paper" }).palette, "paper");
  assert.equal(previewOn({ ...env, previewBuild: true }), true);
  assert.equal(attributeOf("palette"), "data-d-palette");
});

test("every option of every choice has a name and its styles in the tokens", () => {
  const css = readFileSync(here("src/design/tokens.css"), "utf8");
  for (const key of DESIGN_KEYS) {
    assert.ok(DESIGN_OPTIONS[key].options.length >= 2);
    for (const o of DESIGN_OPTIONS[key].options) {
      assert.ok(o.name.length > 0 && o.idea.length > 0);
      if (key === "palette" || key === "type") {
        assert.ok(css.includes(`[data-d-${key}="${o.id}"]`), `${key} ${o.id} has styles`);
      }
    }
  }
});

function hexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

test("in every palette every text colour reads at WCAG AA on the backgrounds it is set on", () => {
  const css = readFileSync(here("src/design/tokens.css"), "utf8");
  const blocks = [...css.matchAll(/:root(?:\[data-d-palette="(\w+)"\])?[^{]*\{([^}]*)\}/g)];
  const palettes = new Map<string, Map<string, string>>();
  for (const m of blocks) {
    const id = m[1] ?? "ledger";
    const vars = palettes.get(id) ?? new Map<string, string>();
    for (const v of (m[2] ?? "").matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
      vars.set(v[1] ?? "", v[2] ?? "");
    }
    palettes.set(id, vars);
  }
  const ids = DESIGN_OPTIONS.palette.options.map((o) => o.id);
  for (const id of ids) {
    const v = palettes.get(id);
    assert.ok(v && v.size >= 14, `${id} defines its tokens`);
    const get = (k: string): string => {
      const hex = v.get(k);
      assert.ok(hex, `${id} has --${k}`);
      return hex;
    };
    const check = (fg: string, bg: string, min: number): void => {
      const r = ratio(get(fg), get(bg));
      assert.ok(r >= min, `${id}: ${fg} on ${bg} is ${r.toFixed(2)}, needs ${min}`);
    };
    for (const bg of ["bg", "surface"]) {
      for (const fg of ["ink", "ink-muted", "accent", "critical", "warning", "success"])
        check(fg, bg, 4.5);
      check("line-strong", bg, 3);
    }
    check("on-accent", "accent", 4.5);
    for (const s of ["critical", "warning", "success"]) check(s, `${s}-bg`, 4.5);
  }
  assert.equal(palettes.has("ledger"), true);
});

test("the hero's bytes are the reference payout's recorded bytes, and say its sentence", () => {
  const pack = JSON.parse(readFileSync(here("public/reference/audit-pack.json"), "utf8")) as {
    proposals: {
      proposal: {
        id: string;
        approvals: { data: { approval: { keyData: string; signature: string } } }[];
        chunks: { signable: { call: { args: string[] }; digest: string; preimage: string } }[];
      };
    }[];
  };
  const p = pack.proposals.find((b) => b.proposal.id === HERO_PROPOSAL)?.proposal;
  assert.ok(p, "the pack holds the reference payout");
  const signable = p.chunks[0]?.signable;
  assert.ok(signable);
  const hex = (b64: string): string => Buffer.from(b64, "base64").toString("hex");
  assert.equal(CALL_FROM, hex(signable.call.args[0] ?? ""));
  assert.equal(CALL_TO, hex(signable.call.args[1] ?? ""));
  assert.equal(CALL_AMOUNT, hex(signable.call.args[2] ?? ""));
  assert.equal(PREIMAGE, hex(signable.preimage));
  assert.equal(DIGEST, signable.digest);
  assert.equal(createHash("sha256").update(Buffer.from(PREIMAGE, "hex")).digest("hex"), DIGEST);
  p.approvals.forEach((a, i) => {
    assert.equal(APPROVALS[i]?.signature, a.data.approval.signature);
    assert.equal(APPROVALS[i]?.key, a.data.approval.keyData);
  });
  const parts = [CALL_FROM, CALL_TO, CALL_AMOUNT, PREIMAGE, DIGEST];
  for (const a of APPROVALS) parts.push(a.signature, a.key);
  assert.equal(
    heroBytes().length,
    parts.reduce((sum, h) => sum + h.length / 2, 0),
  );
  assert.ok(heroBytes().length > 1000);

  // The sentence is what the call says: the amount in stroops (7 decimals) and the payee's address.
  const stroops = BigInt(`0x${CALL_AMOUNT.slice(-32)}`);
  assert.equal(stroops, 12345678n);
  const amount = `${stroops / 10000000n}.${String(stroops % 10000000n).padStart(7, "0")}`;
  const payee = StrKey.encodeEd25519PublicKey(Buffer.from(CALL_TO.slice(-64), "hex"));
  assert.equal(HERO_SENTENCE, `Send ${amount} XLM to ${payee.slice(0, 6)}...${payee.slice(-4)}`);
});

test("the timeline starts at rest, ends finished, and never runs backwards", () => {
  let last = -1;
  for (let i = 0; i <= 200; i++) {
    const p = progressOf(i * 10, 0, 1800, 700);
    assert.ok(p >= last, "progress only grows with the scroll");
    last = p;
  }
  assert.equal(progressOf(0, 0, 1800, 700), 0);
  assert.equal(progressOf(1800, 0, 1800, 700), 1);
  for (const d of [0, 0.5, 1]) {
    const start = unitProgress(0, d, d);
    assert.deepEqual([start.scatter, start.gather, start.card, start.fade], [0, 0, 0, 0]);
    const end = unitProgress(1, d, d);
    assert.deepEqual([end.scatter, end.gather, end.card], [1, 1, 1]);
    let prev = unitProgress(0, d, d);
    for (let i = 1; i <= 100; i++) {
      const now = unitProgress(i / 100, d, d);
      assert.ok(now.scatter >= prev.scatter && now.gather >= prev.gather && now.card >= prev.card);
      prev = now;
    }
  }
  for (const [a, b] of Object.values(PHASES)) assert.ok(a >= 0 && b <= 1 && a < b);
});

test("the glide ends exactly on the scroll position", () => {
  let shown = 0;
  for (let i = 0; i < 200; i++) shown = follow(shown, 0.6, 16);
  assert.equal(shown, 0.6);
});
