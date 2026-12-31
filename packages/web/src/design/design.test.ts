import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import type { CardRecord } from "../data/first-minute.js";
import { faceOf } from "./card/model.js";
import { patternRings, RINGS } from "./card/print-pattern.js";
import {
  APPROVALS,
  CALL_AMOUNT,
  CALL_FROM,
  CALL_TO,
  DIGEST,
  HERO_PROPOSAL,
  HERO_SENTENCE,
  heroBytes,
  LOOKALIKE_END,
  PAYEE_END,
  PREIMAGE,
  REFUSAL_REASON,
} from "./hero/bytes.js";
import {
  CHAPTERS,
  camera,
  captionOpacity,
  cardState,
  carriedStamp,
  chapterOpacity,
  fieldLevel,
  follow,
  lookalikeShown,
  PHASES,
  progressOf,
  reasonOpacity,
  refusedStamp,
  sentenceState,
  skipOpacity,
  strikeAmount,
} from "./hero/timeline.js";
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

test("the card choice parses from the address first, the store second, the default last", () => {
  const other = DESIGN_OPTIONS.card.options.find((o) => o.id !== DEFAULT_CHOICES.card)?.id ?? "";
  assert.ok(other.length > 0);
  assert.equal(parseChoices(`?card=${other}&card2=x`, "card=slip").card, other);
  assert.equal(parseChoices("?card=nonsense", `card=${other}`).card, other);
  assert.equal(parseChoices("?card=nonsense", "card=nonsense").card, DEFAULT_CHOICES.card);
  assert.deepEqual(Object.keys(parseChoices("?palette=ivory&field=ledger", null)), ["card"]);
  assert.deepEqual(parseChoices("", null), DEFAULT_CHOICES);
});

test("the choice survives being written to an address and read back", () => {
  for (const o of DESIGN_OPTIONS.card.options) {
    const picked = { ...DEFAULT_CHOICES, card: o.id };
    assert.deepEqual(parseChoices(`?${choicesQuery(picked)}`, null), picked);
  }
  const line = choicesLine(DEFAULT_CHOICES, "https://example.test");
  for (const key of DESIGN_KEYS) assert.ok(line.includes(DESIGN_OPTIONS[key].label));
  assert.ok(line.includes("https://example.test/?design=1"));
  assert.ok(!/[\u2013\u2014]/.test(line));
});

test("production without the parameter wears the default and ignores what was stored", () => {
  const env = {
    previewBuild: false,
    search: "?card=print",
    stored: "card=minutes",
    sessionOn: false,
  };
  assert.equal(previewOn(env), false);
  assert.deepEqual(choicesFor(env), DEFAULT_CHOICES);
  assert.equal(previewOn({ ...env, search: "?design=1&card=print" }), true);
  assert.equal(choicesFor({ ...env, search: "?design=1&card=print" }).card, "print");
  assert.equal(previewOn({ ...env, previewBuild: true }), true);
  assert.equal(attributeOf("card"), "data-d-card");
});

test("the only choice left is the card, and each design of it has a name, an idea and its styles", () => {
  const css = readFileSync(here("src/design/card/card.css"), "utf8");
  assert.deepEqual([...DESIGN_KEYS], ["card"]);
  assert.ok(DESIGN_OPTIONS.card.options.length >= 3);
  for (const o of DESIGN_OPTIONS.card.options) {
    assert.ok(o.name.length > 0 && o.idea.length > 0);
    assert.ok(!/[\u2013\u2014]/.test(o.idea));
  }
  // A card design that the default names exists, and every design has its own root class in the styles.
  assert.ok(DESIGN_OPTIONS.card.options.some((o) => o.id === DEFAULT_CHOICES.card));
  for (const cls of ["slip", "sheet", "plate"]) assert.ok(css.includes(`.${cls} {`), cls);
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

test("in the Paper palette every text colour reads at WCAG AA on the backgrounds it is set on", () => {
  const css = readFileSync(here("src/design/tokens.css"), "utf8");
  const v = new Map<string, string>();
  for (const m of css.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g))
    v.set(m[1] ?? "", m[2] ?? "");
  assert.ok(v.size >= 14, "Paper defines its tokens");
  assert.ok(!css.includes("data-d-palette"), "there is one palette, written once");
  const get = (k: string): string => {
    const hex = v.get(k);
    assert.ok(hex, `Paper has --${k}`);
    return hex;
  };
  const check = (fg: string, bg: string, min: number): void => {
    const r = ratio(get(fg), get(bg));
    assert.ok(r >= min, `${fg} on ${bg} is ${r.toFixed(2)}, needs ${min}`);
  };
  for (const bg of ["bg", "surface"]) {
    for (const fg of ["ink", "ink-muted", "accent", "detail", "critical", "warning", "success"])
      check(fg, bg, 4.5);
    check("line-strong", bg, 3);
  }
  // The second ground (a step under the first) carries quiet text and rules only.
  for (const fg of ["ink", "ink-muted", "accent", "detail"]) check(fg, "bg-2", 4.5);
  check("line-strong", "bg-2", 3);
  check("on-accent", "accent", 4.5);
  for (const s of ["critical", "warning", "success"]) check(s, `${s}-bg`, 4.5);
  // Paper is a light ground.
  assert.ok(luminance(get("bg")) > 0.7);
});

test("the first page below the film is one ground with one scale: no dark band, no section ground, a small set of type sizes", () => {
  const tokens = readFileSync(here("src/design/tokens.css"), "utf8");
  assert.ok(!tokens.includes("--night"), "there is no dark band token");
  for (const name of [
    "t-h2",
    "t-h3",
    "t-lead",
    "t-body",
    "t-small",
    "t-label",
    "space-section",
    "lp-width",
  ])
    assert.ok(tokens.includes(`--${name}:`), `the scale defines --${name}`);
  // Headings are 46 to 50 px on a laptop and 32 to 34 px on a phone: the clamp's three values bracket that.
  const h2 = /--t-h2:\s*clamp\(([\d.]+)rem,\s*([\d.]+)vw,\s*([\d.]+)rem\)/.exec(tokens);
  assert.ok(h2, "the heading size is a clamp");
  const phone = Number(h2[1]) * 16;
  const laptop = (Number(h2[2]) / 100) * 1366;
  const widest = Number(h2[3]) * 16;
  assert.ok(phone >= 32 && phone <= 34, "a phone heading is 32 to 34 px");
  assert.ok(laptop >= 46 && laptop <= 50, "a laptop heading is 46 to 50 px");
  assert.ok(widest >= 46 && widest <= 50, "a wide heading is at most 50 px");
  const dir = here("src/design/sections/");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".css") || f.endsWith(".tsx"))) {
    const text = readFileSync(new URL(file, dir), "utf8");
    assert.ok(!/night|sparkle/i.test(text), `${file} has no dark band and no sparkle`);
    if (file.endsWith(".css"))
      assert.ok(!/gradient|blur\(|drop-shadow/.test(text), `${file} has no gradient, blur or glow`);
  }
});

test("the card on the first page is Print unless a choice says otherwise", () => {
  assert.equal(DEFAULT_CHOICES.card, "print");
  assert.deepEqual(parseChoices("", null), { card: "print" });
  // The other two stay in the switcher.
  const ids = DESIGN_OPTIONS.card.options.map((o) => o.id);
  assert.ok(ids.includes("slip") && ids.includes("minutes") && ids.includes("print"));
});

const RECORD: CardRecord = {
  proposalId: "ab".repeat(32),
  digests: ["cd".repeat(32)],
  signatures: 2,
  checks: 7,
  chain: { kind: "on-chain", ledgers: [1234] },
};

test("a card face shows only what the recompute produced, and closes on success only when it ran to the chain", () => {
  const waiting = faceOf(undefined);
  assert.equal(waiting.state, "waiting");
  assert.ok(waiting.facts.every((f) => f.value === undefined));
  assert.equal(waiting.figure, undefined);
  assert.equal(waiting.closed, false);

  for (const kind of ["pool-silent", "pool-lacks", "problem"] as const) {
    const face = faceOf({ kind, text: "words" });
    assert.ok(
      face.facts.every((f) => f.value === undefined),
      `${kind} claims no value`,
    );
    assert.equal(face.figure, undefined);
    assert.equal(face.closed, false);
    assert.equal(face.record, undefined);
    assert.equal(face.text, "words");
  }
  assert.equal(faceOf({ kind: "pool-silent", text: "t" }).retry, true);
  assert.equal(faceOf({ kind: "problem", text: "t" }).tone, "bad");

  const done = faceOf({ kind: "done", text: "t", record: RECORD });
  assert.equal(done.state, "done");
  assert.equal(done.closed, true);
  assert.equal(done.closing, "Carried");
  assert.deepEqual(done.figure, { agree: 7, of: 7 });
  assert.deepEqual(
    done.facts.map((f) => f.value),
    [
      `${"ab".repeat(4)}\u2026${"ab".repeat(3)}`,
      `${"cd".repeat(4)}\u2026${"cd".repeat(3)}`,
      "2 signatures",
      "ledger 1234",
    ],
  );
  assert.equal(done.facts[0]?.full, RECORD.proposalId);

  const notRun = faceOf({
    kind: "done",
    text: "t",
    record: { ...RECORD, chain: { kind: "not-run" } },
  });
  assert.equal(notRun.closing, "Recomputed");
  assert.equal(notRun.facts[3]?.value, "not run yet");

  const unread = faceOf({
    kind: "chain-unread",
    text: "t",
    record: { ...RECORD, chain: { kind: "unread", why: "no network" } },
  });
  assert.equal(unread.state, "chain");
  assert.equal(unread.closed, false);
  assert.equal(unread.retry, true);
  assert.equal(unread.why, "no network");
  assert.equal(
    unread.facts[3]?.value,
    undefined,
    "the chain line stays empty when it was not read",
  );
  assert.equal(unread.closing, "Recomputed");
});

test("the print's pattern is drawn from the digest: the same digest, the same picture; one changed byte, another", () => {
  const digest = "3d5e5faa8a830e6893180bada2d0d1ef327bf3a79e1a465548b8a967ae0004a1";
  const a = patternRings(digest);
  assert.equal(a.length, RINGS);
  assert.deepEqual(patternRings(digest), a);
  for (let i = 0; i < 32; i++) {
    const bytes = Buffer.from(digest, "hex");
    bytes[i] = (bytes[i] ?? 0) ^ 1;
    const b = patternRings(bytes.toString("hex"));
    assert.notDeepEqual(b, a, `byte ${i} changes the picture`);
  }
  for (const ring of a) assert.ok(/^M[-\d. ,L]+Z$/.test(ring.d), "a closed path");
});

test("the third scene's look-alike ending is the one the lying-pool demo swaps in, and its reason is the core's own", () => {
  const raw = Buffer.from(CALL_TO.slice(-64), "hex");
  assert.ok(StrKey.encodeEd25519PublicKey(raw).endsWith(PAYEE_END));
  const flipped = Buffer.from(raw);
  flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
  assert.ok(StrKey.encodeEd25519PublicKey(flipped).endsWith(LOOKALIKE_END));
  assert.notEqual(PAYEE_END, LOOKALIKE_END);
  const core = readFileSync(
    new URL("../../../../core/src/accounts/proposal.ts", import.meta.url),
    "utf8",
  );
  assert.ok(core.includes(`new Error("${REFUSAL_REASON}")`));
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
  for (const [a, b] of Object.values(PHASES)) assert.ok(a >= 0 && b <= 1 && a < b);
});

test("the film's scenes come in order: one chapter card at a time, one stamp at a time, nothing left half done", () => {
  // The chapter cards cross-fade: at every point the cards together show exactly one.
  for (let i = 0; i <= 400; i++) {
    const p = i / 400;
    const sum = CHAPTERS.reduce((s, _, k) => s + chapterOpacity(p, k), 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, `the chapter cards at ${p} sum to ${sum}`);
    assert.ok(
      !(refusedStamp(p).opacity > 0.02 && carriedStamp(p).opacity > 0.02),
      "one stamp at a time",
    );
    // The field and the sentence's text are never both fully there: one hands over to the other.
    // (After 0.95 the card, which is real text, has taken the picture over.)
    if (p < 0.95) {
      assert.ok(
        fieldLevel(p) + sentenceState(p).opacity > 0.4,
        `something carries the picture at ${p}`,
      );
    }
  }
  // The camera rests at both ends and has pushed in between.
  assert.equal(camera(0), 1);
  assert.equal(camera(1), 1);
  assert.ok(camera(0.3) > 1.4);
  // The true ending at both ends, the look-alike in the middle of the lie; the strike likewise.
  assert.equal(lookalikeShown(0), 0);
  assert.equal(lookalikeShown(1), 0);
  assert.equal(lookalikeShown(0.72), 1);
  assert.equal(strikeAmount(0), 0);
  assert.equal(strikeAmount(1), 0);
  assert.equal(strikeAmount(0.75), 1);
  assert.equal(cardState(0.9, 20).opacity, 0);
  assert.equal(cardState(1, 20).opacity, 1);
  assert.equal(cardState(1, 20).rows, 1);
  // The card arrives tilted and lies flat by the end; it settles only as the scroll goes on, and back again.
  assert.equal(cardState(PHASES.cardSettle[0], 20).settle, 1);
  assert.equal(cardState(1, 20).settle, 0);
  let tilt = 1;
  for (let i = 0; i <= 200; i++) {
    const s = cardState(i / 200, 20).settle;
    assert.ok(s <= tilt + 1e-9, "the tilt only eases away as the scroll goes on");
    tilt = s;
  }
  // Nothing is half drawn at the rest position (the top) or at the end.
  assert.equal(refusedStamp(0).opacity, 0);
  assert.equal(carriedStamp(1).opacity, 0);
  assert.equal(reasonOpacity(0), 0);
  assert.equal(captionOpacity(0), 0);
  assert.equal(captionOpacity(1), 0);
  assert.equal(skipOpacity(0), 1);
  assert.equal(skipOpacity(1), 0);
});

test("the glide ends exactly on the scroll position", () => {
  let shown = 0;
  for (let i = 0; i < 200; i++) shown = follow(shown, 0.6, 16);
  assert.equal(shown, 0.6);
});
