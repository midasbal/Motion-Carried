import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import type { CardRecord } from "../data/first-minute.js";
import { GUIDE_COST_LINE } from "../data/guide.js";
import { faceOf } from "./card/model.js";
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
  addressProblem,
  amountProblem,
  fromStroops,
  grouped,
  shortOf,
  stageOf,
} from "./kit/values.js";

const here = (path: string): URL => new URL(`../../../../web/${path}`, import.meta.url);

test("the card is the dark notched slip, the only design left: its plate, its notches, its tilt and the two numbers it reads from the film", () => {
  const dir = here("src/design/card/");
  assert.deepEqual(readdirSync(dir).sort(), ["card.css", "card.tsx", "model.ts", "slip.tsx"]);
  const css = readFileSync(new URL("card.css", dir), "utf8");
  assert.ok(css.includes(".slip {"));
  // The plate: a hard-edged offset in the accent, 14 px at the card's first size, scaled with the card, down and to the right.
  const plate =
    /box-shadow:\s*calc\((\d+)px \* var\(--k\)\) calc\((\d+)px \* var\(--k\)\) 0 var\(--accent\)/.exec(
      css,
    );
  assert.ok(plate, "a solid plate of the accent colour behind the card");
  assert.ok(Number(plate[1]) >= 12 && Number(plate[1]) <= 16 && plate[1] === plate[2]);
  assert.ok(
    /border-radius:\s*calc\(12px \* var\(--k\)\)/.test(css),
    "rounded corners of about 12 px",
  );
  // The slip is larger than it was: 28 to 32 rem wide on a laptop, one scale for all its type and spacing.
  const width = /--card-w:\s*clamp\(([\d.]+)rem,\s*([\d.]+)rem \+ ([\d.]+)vw,\s*([\d.]+)rem\)/.exec(
    css,
  );
  assert.ok(width, "the slip's width is a clamp");
  assert.ok(Number(width[1]) >= 28 && Number(width[4]) <= 32, "28 to 32 rem wide");
  assert.ok(
    /--k:\s*1\.25/.test(css) && /--k:\s*1;/.test(css),
    "one scale: larger on a laptop, first size on a phone",
  );
  // A notch in each side edge, on the hairline above the figure.
  assert.ok(css.includes(".slip-tear::before") && css.includes(".slip-tear::after"));
  // It arrives tilted (rotateX 6, rotateY -8, rotateZ -3 at most) and settles flat; the lines are written by --rp.
  assert.ok(/rotateX\(calc\(var\(--set, 0\) \* 6deg\)\)/.test(css));
  assert.ok(/rotateY\(calc\(var\(--set, 0\) \* -8deg\)\)/.test(css));
  assert.ok(/rotateZ\(calc\(var\(--set, 0\) \* -3deg\)\)/.test(css));
  assert.ok(css.includes("var(--rp, 1)"), "with no film the record is complete");
  assert.ok(!/gradient|blur\(|drop-shadow/.test(css), "no gradient, blur or glow");
  assert.ok(!css.includes("data-d-card"), "there is no card choice any more");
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
  // The foot's ink version is the slip grown wide. The four section colours as they read on the slip's ground
  // are each of their own hue (within 4 degrees), lightened only for AA on it, and the button's ink reads on the slip's paper.
  check("ink", "slip-text", 4.5);
  const hue = (hex: string): number => {
    const [r, g, b] = hexToRgb(hex).map((x) => x / 255) as [number, number, number];
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    if (max === r) return (60 * (((g - b) / d) % 6) + 360) % 360;
    return max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  };
  for (const name of ["blue", "green", "amber", "red"]) {
    check(`slip-tone-${name}`, "slip-bg", 4.5);
    const was = hue(get(`tone-${name}`));
    const now = hue(get(`slip-tone-${name}`));
    assert.ok(
      Math.abs(now - was) <= 4,
      `slip-tone-${name} keeps its hue (${now.toFixed(1)} against ${was.toFixed(1)})`,
    );
  }
  assert.ok(!v.has("gold") && !css.includes("--gold"), "the gold plane is gone");
  // The paper version's ink labels and quiet text read on the paper and on a card.
  check("ink-quiet", "bg", 4.5);
  check("ink-quiet", "card", 4.5);
  // The slip is dark: every text colour on it passes AA on its own ground, and its hairline is lighter than the card.
  for (const fg of [
    "slip-text",
    "slip-muted",
    "slip-value",
    "slip-figure",
    "slip-warn",
    "slip-bad",
  ])
    check(fg, "slip-bg", 4.5);
  assert.equal(get("slip-bg"), get("ink"), "the slip is Paper's own ink");
  assert.ok(luminance(get("slip-line")) > luminance(get("slip-bg")));
  assert.ok(
    luminance(get("slip-figure")) > luminance(get("slip-value")),
    "the figure is the brightest",
  );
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
    "section-pad",
    "gap-head",
    "gap-item",
    "lp-width",
    "card",
    "ink-quiet",
    "line-quiet",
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
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".css") || f.endsWith(".tsx"))
    .map((f) => new URL(f, dir));
  for (const f of [
    "sheet.css",
    "sheet.tsx",
    "marks.css",
    "marks.tsx",
    "cards.css",
    "packs.css",
    "verify-form.css",
  ])
    files.push(here(`src/design/${f}`));
  for (const url of files) {
    const file = url.pathname.split("/").pop() ?? "";
    const text = readFileSync(url, "utf8");
    assert.ok(!/night|sparkle/i.test(text), `${file} has no dark band and no sparkle`);
    if (file.endsWith(".css"))
      assert.ok(!/gradient|blur\(|drop-shadow/.test(text), `${file} has no gradient, blur or glow`);
  }
});

test("every section sheet has a colour from the palette, readable on the paper, and the sheets share one tab and one plate", () => {
  const tokens = readFileSync(here("src/design/tokens.css"), "utf8");
  const hex = (name: string): string => {
    const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(tokens);
    assert.ok(m, `--${name} is a colour in the tokens`);
    return m[1] ?? "";
  };
  const paper = hex("bg");
  const surface = hex("surface");
  const card = hex("card");
  for (const tone of ["blue", "green", "amber", "red"]) {
    const c = hex(`tone-${tone}`);
    // The paper, the lightest surface and the card's own darker ground: coloured text reads at AA on each.
    for (const ground of [paper, surface, card])
      assert.ok(ratio(c, ground) >= 4.5, `${tone} on its ground is ${ratio(c, ground).toFixed(2)}`);
    assert.ok(ratio(hex("on-tone"), c) >= 4.5, `the tab's own text on ${tone} reads at AA`);
  }
  // The card stands off the page (darker than the paper, lighter than the plate) and every text on it passes AA,
  // the quiet text included; the inner hairline is a step firmer than the film's.
  assert.ok(luminance(card) < luminance(paper) && luminance(card) > luminance(hex("plate")));
  for (const fg of ["ink", "ink-muted", "ink-quiet", "accent", "detail", "critical", "success"]) {
    assert.ok(
      ratio(hex(fg), card) >= 4.5,
      `${fg} on the card is ${ratio(hex(fg), card).toFixed(2)}`,
    );
  }
  for (const ground of [paper, surface, card])
    assert.ok(ratio(hex("ink-quiet"), ground) >= 4.5, "quiet text reads at AA on every ground");
  assert.ok(ratio(hex("line-quiet"), card) >= 1.5 && ratio(hex("line-quiet"), paper) >= 1.5);
  assert.ok(ratio(hex("ink"), card) >= 12, "the card's ink edge is full strength");
  // The four are four different hues.
  assert.equal(new Set(["blue", "green", "amber", "red"].map((t) => hex(`tone-${t}`))).size, 4);
  const css = readFileSync(here("src/design/sheet.css"), "utf8");
  const sheetRule = /\.sheet\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.ok(!/position:\s*sticky/.test(sheetRule), "sections follow one another: none slides over");
  assert.ok(/padding-block:\s*var\(--section-pad\)/.test(sheetRule), "one room above and below");
  assert.ok(/min-height:/.test(sheetRule), "a section is at least a screen tall");
  assert.ok(
    /\.sheet::before\s*\{[^}]*background:\s*var\(--plate\)/.test(css),
    "a plate under the top edge",
  );
  assert.equal((css.match(/^\.sheet-tab\s*\{/gm) ?? []).length, 1, "one tab rule for every sheet");
  assert.ok(
    css.includes("prefers-reduced-motion"),
    "sheets follow one another still with reduced motion",
  );
  // Every section below the film is a sheet with a tab: the number and name come from one place each.
  const names = new Map<string, { name: string; tone: string }>();
  for (const file of readdirSync(here("src/design/sections/")).filter((f) => f.endsWith(".tsx"))) {
    const text = readFileSync(here(`src/design/sections/${file}`), "utf8");
    for (const m of text.matchAll(/<Sheet\s+n="(\d\d)"\s+name="([^"]+)"\s+tone="(\w+)"/g))
      names.set(m[1] ?? "", { name: m[2] ?? "", tone: m[3] ?? "" });
  }
  const order = [...names.keys()].sort();
  assert.deepEqual(order, ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10"]);
  // Colour by meaning: no two neighbouring sections share a colour, and red is only where something is caught.
  const sections = order.map((k) => names.get(k) ?? { name: "", tone: "" });
  for (let i = 1; i < sections.length; i++)
    assert.notEqual(
      sections[i]?.tone,
      sections[i - 1]?.tone,
      `${sections[i]?.name} and its neighbour differ`,
    );
  const red = sections.filter((s) => s.tone === "red").map((s) => s.name);
  assert.deepEqual(red, ["The checks", "Verify"]);
  const green = sections.filter((s) => s.tone === "green").map((s) => s.name);
  assert.deepEqual(green, ["The standing order", "The books"]);
  // The questions sit between Verify (red) and the close (blue), in amber: green is for money, red for what is caught.
  const names10 = sections.map((s) => s.name);
  const at = names10.indexOf("Questions");
  assert.equal(names10[at - 1], "Verify");
  assert.equal(names10[at + 1], "Make your own");
  assert.equal(sections[at]?.tone, "amber");
});

test("every handwritten note and its arrow is the hero's own note colour, and the heading underlines keep their section's", () => {
  const tokens = readFileSync(here("src/design/tokens.css"), "utf8");
  assert.ok(/--detail:\s*#[0-9a-fA-F]{6}\s*;/.test(tokens), "the hero's note colour is a token");
  const hero = readFileSync(here("src/design/hero/hero.css"), "utf8");
  assert.ok(/\.hand-note\s*\{[^}]*color:\s*var\(--detail\)/.test(hero), "the hero's note uses it");
  assert.ok(/\.hand \.stroke\s*\{[^}]*stroke:\s*var\(--detail\)/.test(hero), "so does its arrow");
  const marks = readFileSync(here("src/design/marks.css"), "utf8");
  assert.ok(/\.note\s*\{[^}]*color:\s*var\(--detail\)/.test(marks), "the sections' notes use it");
  assert.ok(
    /\.note-arrow\s*\{[^}]*stroke:\s*currentcolor/.test(marks),
    "their arrows draw in the note's colour",
  );
  assert.ok(
    /\.mark\s*\{[^}]*stroke:\s*var\(--tone/.test(marks),
    "an underline keeps its section's colour",
  );
  const how = readFileSync(here("src/design/sections/how.css"), "utf8");
  assert.ok(/\.how-note\s*\{[^}]*color:\s*var\(--detail\)/.test(how), "the How note uses it");
  assert.ok(/\.how-arrow\s*\{[^}]*stroke:\s*var\(--detail\)/.test(how), "so does its arrow");
  // No section sets a note's colour of its own.
  for (const file of readdirSync(here("src/design/sections/")).filter((f) => f.endsWith(".css"))) {
    const css = readFileSync(here(`src/design/sections/${file}`), "utf8");
    assert.ok(
      !/\.[\w-]*note[\w-]*\s*\{[^}]*(?<!-)color:\s*var\(--tone/.test(css),
      `${file} sets no tone colour on a note`,
    );
  }
});

test("a card is one treatment everywhere: a darker paper, an ink edge and a hard plate in the section's colour that steps out on a hover", () => {
  const css = readFileSync(here("src/design/cards.css"), "utf8");
  assert.ok(/--card-bg:\s*var\(--card\)/.test(css), "the card's own paper");
  assert.ok(/--card-edge:\s*var\(--ink\)/.test(css), "an edge at full strength");
  assert.ok(/--card-plate:\s*var\(--tone\)/.test(css), "a plate in the section's colour");
  assert.ok(
    /\.pcard::before\s*\{[^}]*translate:\s*var\(--off\) var\(--off\)/.test(css),
    "offset down and right",
  );
  // The offsets are the system's plate tokens.
  const tokens = readFileSync(here("src/design/tokens.css"), "utf8");
  const px = (value: string | undefined): number => {
    const name = /var\((--[\w-]+)\)/.exec(value ?? "")?.[1];
    const raw = name ? new RegExp(`${name}:\\s*(\\d+)px`).exec(tokens)?.[1] : value;
    return Number.parseInt(raw ?? "", 10);
  };
  const rest = px(/--off:\s*([^;]+);/.exec(css)?.[1]);
  const hover = px(/\.pcard:hover[^{]*\{\s*--off:\s*([^;]+);/.exec(css)?.[1]);
  assert.ok(rest >= 4 && hover > rest, "the plate steps out on a hover");
  assert.ok(!/box-shadow|gradient|blur\(|drop-shadow/.test(css), "no shadow, gradient or blur");
  assert.ok(css.includes("prefers-reduced-motion"));
  // The sections' cards and the Verify page's form and cards all take it.
  const uses = (file: string, needle: string): boolean =>
    readFileSync(here(`src/${file}`), "utf8").includes(needle);
  for (const [file, needle] of [
    ["design/sections/how.tsx", '"hw pcard"'],
    ["design/sections/features.tsx", "ft-card pcard"],
    ["design/sections/standing.tsx", "so-fact pcard"],
    ["design/sections/checks.tsx", "ck-face ck-front pcard"],
    ["design/sections/books.tsx", "bk-figure pcard"],
    ["design/sections/currents.tsx", "cu-card pcard"],
    ["design/sections/doors.tsx", "dr-card pcard"],
    ["design/sections/verify.tsx", "pcard pk-card"],
    ["design/sections/faq.tsx", "fq-list pcard"],
    ["pages/verify.tsx", "vf pcard"],
    ["pages/verify-packs.tsx", "pcard pk-card"],
  ] as const)
    assert.ok(uses(file, needle), `${file} uses the card`);
});

test("the questions: six to eight, each answer at most three sentences, in a plain dry voice, and each a button that opens its answer", () => {
  const src = readFileSync(here("src/design/sections/faq.tsx"), "utf8");
  const asked = [...src.matchAll(/q:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? "");
  const answers = [...src.matchAll(/\ba:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? "");
  assert.ok(asked.length >= 6 && asked.length <= 8, `${asked.length} questions`);
  assert.equal(answers.length, asked.length);
  for (const a of answers) {
    const sentences = a.match(/[.!?](?:\s+|$)/g) ?? [];
    assert.ok(
      sentences.length >= 1 && sentences.length <= 3,
      `"${a.slice(0, 40)}" has ${sentences.length} sentences`,
    );
  }
  const all = `${asked.join(" ")} ${answers.join(" ")}`;
  for (const topic of [
    /pool lies/i,
    /keys/i,
    /passkey/i,
    /wallet/i,
    /standing order/i,
    /books/i,
    /test network/i,
  ])
    assert.ok(topic.test(all), `the questions cover ${topic}`);
  assert.ok(!/[\u2013\u2014]/.test(all), "no long dashes");
  assert.ok(
    src.includes("aria-expanded") && src.includes("aria-controls"),
    "a button with its state and its answer",
  );
  assert.ok(
    /setOpen\(isOpen \? undefined : i\)/.test(src),
    "opening one closes the one that was open",
  );
  const css = readFileSync(here("src/design/sections/faq.css"), "utf8");
  assert.ok(css.includes("prefers-reduced-motion") && css.includes("position: sticky"));
});

test("the close is the field alone, with the way in written once, and nothing of the slip finale or the old seal left", () => {
  const dir = "src/design/sections/";
  const read = (file: string): string => readFileSync(here(dir + file), "utf8");
  const close = read("closing.tsx");
  const parts = read("closing-parts.tsx");
  const field = read("closing-field.ts");
  const css = read("closing.css");
  // The way in is the one it always was, and is written once.
  assert.ok(parts.includes('href="/create"') && parts.includes('guide.start("own")'));
  assert.ok(parts.includes('data-testid="closing-walk"') && parts.includes('href="/"'));
  assert.ok(parts.includes('guide.start("twin")') && parts.includes("REFERENCE_TREASURY"));
  assert.ok(close.includes("StartButton") && close.includes("WalkLink"));
  // The temporary switch and the second finale are gone: no file reads a "closing" query, and the
  // slip finale's file and styles do not exist.
  assert.ok(!readdirSync(here(dir)).includes("closing-slip.tsx"));
  const readers = readdirSync(here("src"), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts"))
    .filter((f) =>
      /get\("closing"\)|SlipClosing|CLOSING_DEFAULT/.test(readFileSync(here(`src/${f}`), "utf8")),
    );
  assert.deepEqual(readers, []);
  assert.ok(!/cl-b\b|cl-slip|cl-b-|--feed|--tear/.test(css), "no slip finale styles");
  // The field is the hero's own: the glyph atlas and the painter are the film engine's, not copies.
  assert.ok(field.includes('from "../hero/engine.js"') && field.includes("buildAtlas"));
  assert.ok(field.includes("FieldBlitter") && field.includes("heroBytes"));
  assert.ok(!field.includes("getImageData"), "no second atlas is built here");
  // It ticks only on screen through the one frame loop, and a still frame is drawn with reduced motion.
  assert.ok(field.includes("animate(stage") && field.includes("follow(stage"));
  assert.ok(field.includes("prefersReducedMotion()") && field.includes("const still"));
  // The note under the button says what the guided walk's own cost line says.
  assert.ok(close.includes("about 8 minutes, test network"));
  assert.match(GUIDE_COST_LINE, /about 8 minutes/);
  assert.match(GUIDE_COST_LINE, /test network/);
  assert.ok(/\.cl-field\s*\{[^}]*pointer-events:\s*none/.test(css));
  // Nothing of the seal is left anywhere in the sections.
  for (const file of readdirSync(here(dir))) {
    const text = read(file);
    assert.ok(!/laurel|wreath|cl-seal|cl-stamp|cl-ring|Signature\b/.test(text), `${file}: no seal`);
  }
  for (const text of [close, parts, field, css])
    assert.ok(!/[\u2013\u2014]/.test(text), "no long dashes");
});

test("the header has two states that move by transform and opacity alone, and the foot is one component, the same on every page", () => {
  const read = (file: string): string => readFileSync(here(`src/${file}`), "utf8");
  const header = read("design/header.tsx");
  const headerCss = read("design/header.css");
  const footer = read("design/footer.tsx");
  const footerCss = read("design/footer.css");
  const shell = read("app.tsx");
  // One header and one foot, in the page's frame, so every page has the same two.
  assert.equal(shell.match(/<Header \/>/g)?.length, 1);
  assert.equal(shell.match(/<Footer \/>/g)?.length, 1);
  // The slide between the states changes transform and opacity only, and not at all with reduced motion.
  const slide =
    /\.hd\[data-ready\] \.hd-bar,\s*\.hd\[data-ready\] \.hd-pill\s*\{\s*transition:([^;]+);/.exec(
      headerCss,
    );
  assert.ok(slide, "the two layers share one transition");
  const properties = [...(slide[1] ?? "").matchAll(/(?:^|,)\s*([a-z-]+)\s/g)].map((m) => m[1]);
  assert.deepEqual(properties, ["transform", "opacity"]);
  // Its time and easing are the system's: the slide token, between 300 and 499 ms, and the eased-out curve.
  const tokens = read("design/tokens.css");
  assert.ok(/--hd-t:\s*var\(--dur-slide\)/.test(headerCss));
  assert.ok(/--dur-slide:\s*(3\d\d|4\d\d)ms/.test(tokens), "eased between 300 and 499 ms");
  assert.ok(/--hd-ease:\s*var\(--ease-out\)/.test(headerCss));
  assert.ok(
    /--ease-out:\s*cubic-bezier\(/.test(tokens) && headerCss.includes("prefers-reduced-motion"),
  );
  // A short scroll in the new direction before the state changes, never while typing or with the menu open.
  assert.ok(/const SETTLE = \{ down: \d+, up: \d+ \}/.test(header));
  assert.ok(header.includes("typing") && header.includes("hold.current.menu"));
  // The card is the page's card treatment; the hidden layer cannot be reached by keyboard or screen
  // reader, nor either layer while the foot is in view and the header has stepped aside.
  assert.ok(
    header.includes("hd-pill pcard") &&
      header.includes("inert={compact || away}") &&
      header.includes("inert={!compact || away}"),
  );
  // Stepping aside for the foot uses the same slide, and the page learns which of the three it is.
  assert.ok(/\.hd\[data-away\] \.hd-bar\s*\{[^}]*transform:/.test(headerCss));
  assert.ok(
    /\.hd\[data-away\]\[data-state="compact"\] \.hd-pill\s*\{[^}]*transform:/.test(headerCss),
  );
  assert.ok(header.includes("dataset.header"));
  // The menu: a real button that says what it does, focus into the panel, Escape and a button close it, focus returns.
  assert.ok(header.includes("aria-expanded={open}") && header.includes("aria-controls"));
  assert.ok(header.includes('e.key === "Escape"') && header.includes(".focus()"));
  assert.ok(header.includes("hd-close"));
  // The main button is the landing's way in: the header carries it, the foot no longer offers one.
  assert.ok(header.includes('href="/create"') && header.includes('guide.start("own")'));
  assert.ok(!footer.includes('href="/create"') && !footer.includes("footer-make"));
  assert.ok(!/<ButtonLink|<Button\b/.test(footer), "the foot has no button of its own");
  // No shadow, glow, blur or gradient anywhere in the header or the foot.
  for (const css of [headerCss, footerCss])
    assert.ok(!/gradient|blur\(|drop-shadow|box-shadow|text-shadow/.test(css));
  // The foot: the copyright in the product's name, exactly this line, and the name in the wordmark's style, pressed in by scroll.
  assert.ok(footer.includes('const COPYRIGHT = "Copyright (c) 2026 Motion Carried";'));
  assert.equal(footer.match(/Copyright \(c\)/g)?.length, 1, "one copyright line");
  assert.ok(footer.includes("<Wordmark"));
  assert.ok(/--fs:\s*1;/.test(footerCss) && footerCss.includes("prefers-reduced-motion"));
  assert.ok(footer.includes('data-testid="more-pages"'));
  for (const text of [header, headerCss, footer, footerCss])
    assert.ok(!/[\u2013\u2014]/.test(text), "no long dashes");
});

test("the foot is the index of the ledger, on the ink only, made only of the page's own tokens and the kit", () => {
  const read = (file: string): string => readFileSync(here(`src/${file}`), "utf8");
  const footer = read("design/footer.tsx");
  const css = read("design/footer.css");
  const tokens = read("design/tokens.css");
  // One foot: no switch, no paper version, nothing anywhere that reads `?footer=`.
  assert.ok(!/data-version|"paper"/.test(footer + css), "the paper foot is gone");
  for (const file of readdirSync(here("src"), { recursive: true, encoding: "utf8" })) {
    if (!/\.(tsx?|css)$/.test(file) || file.endsWith(".test.ts")) continue;
    assert.ok(!read(file).includes('get("footer")'), `${file} does not read a switch`);
  }
  // Its parts are the kit's: the index rows (it offers no button; the header, hero and close do).
  assert.ok(footer.includes("<IndexRow"));
  // Every colour is a token the page already has (or one of the four slip tones); none comes from anywhere else.
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(css), "no colour of its own");
  assert.ok(!/gradient|blur\(|drop-shadow|box-shadow|text-shadow/.test(css));
  assert.ok(!/gold/.test(css + footer + tokens), "the gold plane is gone");
  const declared = new Set<string>();
  for (const file of [
    "design/tokens.css",
    "design/footer.css",
    "design/cards.css",
    "design/kit/index-row.css",
    "styles.css",
  ])
    for (const m of read(file).matchAll(/(--[\w-]+)\s*:/g)) declared.add(m[1] ?? "");
  for (const m of css.matchAll(/var\((--[\w-]+)/g))
    assert.ok(
      declared.has(m[1] ?? ""),
      `${m[1]} is declared by the page's tokens or the foot itself`,
    );
  // The ink is the slip's own: its ground, text, muted, value and line tokens, and its plate colour.
  const ink = /\.ft\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  for (const token of ["slip-bg", "slip-text", "slip-muted", "slip-value", "slip-line", "accent"])
    assert.ok(ink.includes(`var(--${token})`), `the foot uses --${token}`);
  // The index: one row for every sheet, from the one list the sheets are held equal to, with its own test id, and the pages in the same style.
  assert.ok(footer.includes("LEDGER") && /ledger-\$\{s\.id\}/.test(footer));
  assert.ok(footer.includes('data-testid="ledger-index"'));
  for (const id of ["example", "catch-a-lie", "verify", "tokens", "passkey", "inspect", "resume"])
    assert.ok(footer.includes(`testId="page-${id}"`), `the page row page-${id} keeps its test id`);
  const ledger = read("design/ledger.ts");
  const files: Record<string, string> = {
    "How it works": "how",
    "What you get": "features",
    "The standing order": "standing",
    "The checks": "checks",
    "The books": "books",
    "Who it is for": "currents",
    "Try it": "doors",
    Verify: "verify",
    Questions: "faq",
    "Make your own": "closing",
  };
  assert.equal(Object.keys(files).length, 10);
  for (const [name, file] of Object.entries(files)) {
    const entry = new RegExp(
      `\\{ n: "(\\d\\d)", name: "${name}", id: "([\\w-]+)", tone: "(\\w+)" \\}`,
    ).exec(ledger);
    assert.ok(entry, `${name} is in the ledger`);
    const tag = /<Sheet([\s\S]*?)>/.exec(read(`design/sections/${file}.tsx`))?.[1] ?? "";
    assert.ok(tag.includes(`n="${entry[1]}"`), `${name}: number`);
    assert.ok(tag.includes(`name="${name}"`), `${name}: name`);
    assert.ok(tag.includes(`id="${entry[2]}"`), `${name}: id`);
    assert.ok(tag.includes(`tone="${entry[3]}"`), `${name}: tone`);
  }
  // Plain names for the app's pages, each to the page it was, and the tests' links kept.
  const pages: Array<[string, string]> = [
    ["/verify", "Verify a file"],
    ["/tokens", "Open a private treasury"],
    ["/passkey", "Add a passkey"],
    ["/inspect", "Look up a real account"],
    ["/create/resume", "Finish a treasury you started"],
  ];
  for (const [href, label] of pages)
    assert.ok(
      new RegExp(`href="${href}" testId="[\\w-]+"[^>]*>\\s*${label}\\s*<`).test(footer),
      `${label} goes to ${href}`,
    );
  // The name at the foot is whole (never cropped by the page's edge) and stays inside its container:
  // its size follows the container's width, with a ceiling, and its press never grows it past a tenth.
  assert.ok(/\.ft-sign\s*\{[^}]*font-size:\s*var\(--t-sign\)/.test(css));
  assert.ok(/--t-sign:\s*clamp\([^;]*cqw/.test(tokens));
  assert.ok(/scale:\s*calc\(1 \+ \(1 - var\(--fs\)\) \* 0\.1\)/.test(css));
  assert.ok(!/overflow:\s*hidden/.test(css), "nothing is cut off");
  assert.ok(/overflow-x:\s*clip/.test(css), "and nothing scrolls the page sideways");
  // While the foot is in view the header steps aside; the header itself says so (the header test).
  assert.ok(footer.includes('data-testid="site-footer"'));
});

test("every main and secondary button is one stamp on its plate: lifted on a hover or a focus, leaning toward the pointer, pressed down onto the plate", () => {
  const read = (file: string): string => readFileSync(here(`src/${file}`), "utf8");
  const css = read("design/press.css");
  const engine = read("design/press.ts");
  // The look: a hard plate and a face behind the label, moved only by translate and transform; no shadow, glow, blur or gradient.
  assert.ok(css.includes("[data-press]::before") && css.includes("[data-press]::after"));
  assert.ok(/translate:\s*var\(--pt, 0px\) var\(--pt, 0px\)/.test(css));
  assert.ok(/rotateX\(var\(--prx, 0deg\)\) rotateY\(var\(--pry, 0deg\)\)/.test(css));
  assert.ok(!/gradient|blur\(|drop-shadow|box-shadow|text-shadow|transition/.test(css));
  assert.ok(css.includes("prefers-reduced-motion") && css.includes(":focus-visible"));
  // The engine: a small lean, a press that is quicker than the lift, no lean on touch or with reduced motion, and a frame loop that stops when every button has settled.
  const lean = Number(/const LEAN = ([\d.]+)/.exec(engine)?.[1]);
  assert.ok(lean >= 3 && lean <= 4, "the lean is 3 to 4 degrees");
  const tau = /const TAU = \{ lift: (\d+), press: (\d+), lean: (\d+) \}/.exec(engine);
  assert.ok(tau && Number(tau[2]) < Number(tau[1]), "the press is crisper than the lift");
  assert.ok(engine.includes('e.pointerType !== "touch"') && engine.includes("REDUCED_QUERY"));
  assert.ok(engine.includes("moving.size > 0 ? requestAnimationFrame(tick) : 0"));
  for (const key of ['"Enter"', '" "', "focus-visible"])
    assert.ok(engine.includes(key), `the keyboard: ${key}`);
  // The kit's one button carries it: Button and ButtonLink always set `data-press`, and the file
  // field's chooser is the same stamp.
  const kit = read("design/kit/button.tsx");
  assert.equal(kit.match(/"data-press"|data-press=\{press\}/g)?.length, 2);
  assert.ok(/className="kb" data-press="line"/.test(read("design/kit/field.tsx")));
  // Every button of the designed surfaces is the kit's, and none of them keeps a hover, press or
  // ground of its own.
  const marked: Array<[string, RegExp]> = [
    ["design/sections/closing-parts.tsx", /<ButtonLink href="\/create"/],
    ["design/sections/currents.tsx", /<ButtonLink href="\/create"/],
    ["design/sections/currents.tsx", /<ButtonLink href="\/verify"/],
    ["design/sections/doors.tsx", /<ButtonLink hosted href=\{watch\.href\}/],
    ["design/sections/doors.tsx", /<ButtonLink href="\/verify"/],
    ["design/sections/verify.tsx", /<ButtonLink href="\/verify"/],
    ["design/sections/verify.tsx", /<ButtonLink\s+press="line"\s+size="s"\s+className="pk-check"/],
    ["pages/landing.tsx", /<ButtonLink\s+hosted\s+size="l"/],
    ["pages/verify.tsx", /<Button type="submit" size="l" className="vf-go">/],
    ["pages/verify.tsx", /<FileField/],
    ["pages/verify-packs.tsx", /<Button\s+press="line"\s+size="s"\s+className="pk-check"/],
    ["design/header.tsx", /<ButtonLink\s+className="hd-cta"/],
    ["design/header.tsx", /<Button\s+press="line"\s+size="s"\s+className="hd-menu"/],
    ["design/header.tsx", /<Button press="line" size="s" className="hd-close"/],
    ["design/header.tsx", /<Button\s+press="line"\s+size="s"\s+data-testid="header-address-open"/],
    // The foot offers no button of its own (the header and foot test holds that).
  ];
  for (const [file, pattern] of marked) assert.ok(pattern.test(read(file)), `${file}: ${pattern}`);
  // No surface keeps a raw `data-press` element of its own, nor the old per-section copies.
  for (const file of [
    "design/sections/closing-parts.tsx",
    "design/sections/currents.tsx",
    "design/sections/doors.tsx",
    "design/sections/verify.tsx",
    "design/header.tsx",
    "design/footer.tsx",
    "pages/landing.tsx",
    "pages/verify.tsx",
    "pages/verify-packs.tsx",
  ]) {
    const text = read(file);
    assert.ok(!/data-press=/.test(text), `${file} has no button of its own`);
    assert.ok(!/"pill"|pill-arrow|link-line/.test(text), `${file} uses no old copy`);
  }
  const ground: Array<[string, string]> = [
    ["design/kit/button.css", ".kb"],
    ["design/hero/hero.css", ".hero-cta"],
    ["design/verify-form.css", ".vf-go"],
    ["design/header.css", ".hd .hd-cta"],
    ["design/header.css", ".hd .hd-menu"],
  ];
  for (const [file, selector] of ground) {
    const block = new RegExp(`${selector.replaceAll(".", "\\.")}\\s*\\{([^}]*)\\}`).exec(
      read(file),
    )?.[1];
    assert.ok(block, `${file} has ${selector}`);
    assert.ok(
      !/background|transition|transform|border:|cursor/.test(block),
      `${selector} leaves the ground and the motion to the shared button`,
    );
  }
  assert.ok(
    !/\.pill\b|\.link-line\b/.test(read("design/sections/base.css")),
    "the copies are gone",
  );
  // The shared engine is installed once, for the whole page.
  assert.equal(read("app.tsx").match(/installPress\(\)/g)?.length, 1);
  for (const text of [css, engine]) assert.ok(!/[\u2013\u2014]/.test(text), "no long dashes");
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

test("the slip's three lines are the id, the digest and the chain, and a state with no record leaves them empty", () => {
  const done = faceOf({ kind: "done", text: "t", record: RECORD });
  const lines = done.facts.filter((f) => f.id !== "signatures");
  assert.deepEqual(
    lines.map((f) => f.label),
    ["Proposal id", "Digest signed", "On the chain"],
  );
  assert.deepEqual(
    lines.map((f) => f.value),
    [
      `${"ab".repeat(4)}\u2026${"ab".repeat(3)}`,
      `${"cd".repeat(4)}\u2026${"cd".repeat(3)}`,
      "ledger 1234",
    ],
  );
  for (const card of [
    undefined,
    { kind: "pool-silent", text: "t" },
    { kind: "pool-lacks", text: "t" },
    { kind: "problem", text: "t" },
  ] as const) {
    const face = faceOf(card);
    const blank = face.facts.filter((f) => f.id !== "signatures");
    assert.equal(blank.length, 3);
    assert.ok(blank.every((f) => f.value === undefined && f.full === undefined));
    assert.equal(face.figure, undefined, "no figure unless the recompute ran");
  }
  // The chain was not read: the figure is there (the recompute ran) and the chain line is empty.
  const unread = faceOf({
    kind: "chain-unread",
    text: "t",
    record: { ...RECORD, chain: { kind: "unread", why: "no network" } },
  });
  assert.deepEqual(unread.figure, { agree: 7, of: 7 });
  assert.equal(unread.facts.find((f) => f.id === "chain")?.value, undefined);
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

/** The designed surfaces' stylesheets: the landing's sections and film, the header, the foot, the guide bar, Verify and the kit. */
const GUARDED = [
  "design/header.css",
  "design/footer.css",
  "design/guide-bar.css",
  "design/verify-form.css",
  "design/packs.css",
  "design/cards.css",
  "design/press.css",
  "design/sheet.css",
  "design/marks.css",
  "design/count.css",
  "design/hero/hero.css",
  "design/not-found.css",
  "design/kit-page.css",
  ...readdirSync(here("src/design/kit"))
    .filter((f) => f.endsWith(".css"))
    .map((f) => `design/kit/${f}`),
  ...readdirSync(here("src/design/sections"))
    .filter((f) => f.endsWith(".css"))
    .map((f) => `design/sections/${f}`),
];

/** A stylesheet without its comments, line by line, so a comment that names a value is not counted. */
function cssLines(file: string): string[] {
  const text = readFileSync(here(`src/${file}`), "utf8").replace(/\/\*[\s\S]*?\*\//g, (c) =>
    c.replace(/[^\n]/g, " "),
  );
  return text.split("\n");
}

test("the designed surfaces take every size, time, easing and colour from the tokens, and none has a shadow, gradient, blur or glow", () => {
  // The film's headline comes out of a blur: that entrance is the owner's, and it is the one exception.
  const FILM_BLUR = /^\s*filter: blur\((14px|0)\);$/;
  const found: string[] = [];
  for (const file of GUARDED) {
    cssLines(file).forEach((line, i) => {
      const at = `${file}:${i + 1}: ${line.trim()}`;
      if (/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|oklch\(/.test(line)) found.push(`colour ${at}`);
      if (/font-size:\s*(?!\s)(?!var\(|inherit\b|calc\(var\()/.test(line)) found.push(`size ${at}`);
      if (
        /(?:transition|animation)[\w-]*:/.test(line) &&
        /(?<![-\w.])(?!0m?s\b)\d*\.?\d+m?s\b/.test(line)
      )
        found.push(`time ${at}`);
      if (/^\s+[\w-]+\s+\d*\.?\d+m?s\b/.test(line) && !/(?<![-\w.])0m?s\b/.test(line))
        found.push(`time ${at}`);
      if (
        /(?<![-\w])(?:ease-in-out|ease-in|ease-out|ease|linear)(?![-\w])|cubic-bezier\(/.test(line)
      )
        found.push(`easing ${at}`);
      if (/box-shadow|text-shadow|drop-shadow|gradient\(|backdrop-filter/.test(line))
        found.push(`effect ${at}`);
      if (/blur\(/.test(line) && !(file === "design/hero/hero.css" && FILM_BLUR.test(line)))
        found.push(`blur ${at}`);
    });
  }
  assert.deepEqual(found, []);
});

test("every custom property a designed surface reads is declared: by the tokens, by a stylesheet, by a script, or with a fallback", () => {
  const declared = new Set<string>();
  for (const file of [...GUARDED, "design/tokens.css", "styles.css", "design/card/card.css"])
    for (const line of cssLines(file))
      for (const m of line.matchAll(/(--[\w-]+)\s*:/g)) declared.add(m[1] ?? "");
  // What the scripts set: a literal name, or a name made from a fixed stem (`--r${n}`, `--on-${name}`).
  const stems: string[] = [];
  for (const file of readdirSync(here("src"), { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || file.endsWith(".test.ts")) continue;
    const text = readFileSync(here(`src/${file}`), "utf8");
    for (const m of text.matchAll(/["'`](--[\w-]+)["'`]/g)) declared.add(m[1] ?? "");
    for (const m of text.matchAll(/`(--[\w-]*)\$\{/g)) stems.push(m[1] ?? "");
  }
  const missing: string[] = [];
  for (const file of GUARDED)
    for (const line of cssLines(file))
      for (const m of line.matchAll(/var\((--[\w-]+)\s*(,)?/g)) {
        const name = m[1] ?? "";
        if (m[2] || declared.has(name) || stems.some((s) => s && name.startsWith(s))) continue;
        missing.push(`${file}: ${name}`);
      }
  assert.deepEqual([...new Set(missing)], []);
});

test("on the designed surfaces every button is the kit's stamp and every card the kit's card", () => {
  const surfaces = [
    ...readdirSync(here("src/design/sections"))
      .filter((f) => f.endsWith(".tsx"))
      .map((f) => `design/sections/${f}`),
    "design/header.tsx",
    "design/footer.tsx",
    "design/card/card.tsx",
    "design/hero/hero.tsx",
    "pages/landing.tsx",
    "pages/verify.tsx",
    "pages/verify-packs.tsx",
    "pages/guide.tsx",
    "pages/not-found.tsx",
    "pages/kit-page.tsx",
  ];
  // The controls that are not buttons to look at: each is named, with what it is instead.
  const plain: Record<string, string> = {
    "ck-dot": "the checks' dots, a row of small marks that each show one card",
    "fq-btn": "a question's whole row, which opens its answer",
    "gb-leave": "the guide's quiet way out, a text action beside its one main button",
    "hero-skip": "the film's skip control, shown only to the keyboard",
    kl: "a text action in the link style (it fills the Verify box)",
  };
  for (const file of surfaces) {
    const text = readFileSync(here(`src/${file}`), "utf8");
    for (const m of text.matchAll(/<button\b([\s\S]*?)>/g)) {
      const cls = /className="([^"]+)"/.exec(m[1] ?? "")?.[1] ?? "";
      assert.ok(
        cls.split(/\s+/).some((c) => c in plain),
        `${file}: a <button class="${cls}"> that is not the kit's Button`,
      );
    }
    assert.ok(
      !/data-press=/.test(text),
      `${file}: a stamp of its own; the kit's Button carries it`,
    );
    // A card is the kit's: a class that names a card carries `pcard`, or holds one (the names below).
    const holders = new Set(["how-card", "ck-card", "hero-card"]);
    for (const m of text.matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)) {
      const cls = (m[1] ?? m[2] ?? "").split(/\s+/);
      if (cls.some((c) => /-card$/.test(c) && !holders.has(c)))
        assert.ok(
          cls.includes("pcard"),
          `${file}: "${cls.join(" ")}" is a card without the kit's card`,
        );
    }
  }
});

test("the head names the icon, the preview and a description, and every file it names is in the public folder at its stated size", () => {
  const html = readFileSync(here("index.html"), "utf8");
  const size = (name: string): [number, number] => {
    const png = readFileSync(here(`public/${name}`));
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG", `${name} is a PNG`);
    return [png.readUInt32BE(16), png.readUInt32BE(20)];
  };
  assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml" \/>/);
  assert.match(readFileSync(here("public/favicon.svg"), "utf8"), /^<svg [^>]*viewBox="0 0 64 64"/);
  assert.match(
    html,
    /<link rel="icon" href="\/favicon-32\.png" type="image\/png" sizes="32x32" \/>/,
  );
  assert.deepEqual(size("favicon-32.png"), [32, 32]);
  assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png" \/>/);
  assert.deepEqual(size("apple-touch-icon.png"), [180, 180]);
  assert.deepEqual(size("og.png"), [1200, 630]);
  for (const tag of ["og:image", "twitter:image"]) {
    assert.match(
      html,
      new RegExp(`"${tag}" content="https://motion-carried\\.vercel\\.app/og\\.png"`),
    );
  }
  assert.match(html, /<meta property="og:image:width" content="1200" \/>/);
  assert.match(html, /<meta property="og:image:height" content="630" \/>/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image" \/>/);
  // The live check of the hosted site reads this exact title.
  assert.match(html, /<title>Motion Carried<\/title>/);
  const description = /<meta name="description" content="([^"]+)" \/>/.exec(html)?.[1] ?? "";
  assert.ok(description.length >= 50 && description.length <= 160, description);
});

test("the glide ends exactly on the scroll position", () => {
  let shown = 0;
  for (let i = 0; i < 200; i++) shown = follow(shown, 0.6, 16);
  assert.equal(shown, 0.6);
});

const KIT = here("src/design/kit/");
const kitFiles = (ext: string): string[] =>
  readdirSync(KIT)
    .filter((f) => f.endsWith(ext))
    .sort();

test("every kit part has its own stylesheet and is taken from the kit's index", () => {
  const index = readFileSync(here("src/design/kit/index.ts"), "utf8");
  for (const tsx of kitFiles(".tsx")) {
    const stem = tsx.replace(/\.tsx$/, "");
    const text = readFileSync(new URL(tsx, KIT), "utf8");
    assert.ok(index.includes(`from "./${stem}.js"`), `${tsx} is not in the kit's index`);
    // card.tsx is the one part whose stylesheet is the landing's cards.css.
    if (stem !== "card") {
      assert.ok(kitFiles(".css").includes(`${stem}.css`), `${tsx} has no ${stem}.css`);
      assert.ok(text.includes(`import "./${stem}.css";`), `${tsx} does not load ${stem}.css`);
    }
  }
});

test("every kit stylesheet that moves anything has a reduced-motion version", () => {
  for (const css of [...kitFiles(".css").map((f) => `design/kit/${f}`), "design/kit-page.css"]) {
    const text = cssLines(css).join("\n");
    if (!/\b(?:transition|animation)\s*:/.test(text)) continue;
    assert.ok(
      /@media \(prefers-reduced-motion: reduce\)/.test(text),
      `${css} moves with no reduced-motion version`,
    );
  }
});

test("notifications and arrivals move only transform and opacity", () => {
  for (const css of [
    "toast",
    "confirmation",
    "approval-slots",
    "lifecycle",
    "short-id",
    "tabs",
    "placeholder",
  ]) {
    const text = cssLines(`design/kit/${css}.css`).join("\n");
    for (const m of text.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/g))
      for (const prop of (m[1] ?? "").matchAll(/([\w-]+)\s*:/g))
        assert.ok(
          ["opacity", "transform"].includes(prop[1] ?? ""),
          `${css}.css animates ${prop[1]}`,
        );
  }
});

test("the new kit controls are at least the tap height a finger needs", () => {
  const tokens = readFileSync(here("src/design/tokens.css"), "utf8");
  assert.match(tokens, /--tap: 2\.75rem;/);
  const needs: Record<string, string> = {
    "choice.css": ".kc {",
    "select.css": ".ks-input {",
    "amount-field.css": ".ka-input {",
    "address-field.css": ".kd-input {",
    "short-id.css": ".si .kb {",
    "toast.css": ".ts-act .kb {",
    "back-link.css": ".bl {",
    "confirm-step.css": ".cs-code-input {",
    "tabs.css": ".tb-tab {",
  };
  for (const [css, rule] of Object.entries(needs)) {
    const text = cssLines(`design/kit/${css}`).join("\n");
    const at = text.indexOf(rule);
    assert.ok(at >= 0, `${css}: ${rule}`);
    const body = text.slice(at, text.indexOf("}", at));
    assert.match(body, /min-height: var\(--tap\);/, `${css}: ${rule} has no tap height`);
  }
});

test("the page frame sits on the header's edges, with twelve columns", () => {
  const page = cssLines("design/kit/page.css").join("\n");
  assert.match(page, /padding: var\(--sp-9\) var\(--gutter\) var\(--sp-11\);/);
  assert.match(page, /grid-template-columns: repeat\(12, minmax\(0, 1fr\)\);/);
  assert.match(page, /column-gap: var\(--col-gap\);/);
  const header = readFileSync(here("src/design/header.css"), "utf8");
  assert.ok(header.includes("var(--gutter)"), "the header keeps the gutter the frame follows");
});

test("the kit page is unlisted, kept out of search engines and shows every part of the kit", () => {
  const appText = readFileSync(here("src/app.tsx"), "utf8");
  assert.match(
    appText,
    /\{ path: "\/kit", Page: lazy\(\(\) => import\("\.\/pages\/kit-page\.js"\)\), standalone: true \}/,
  );
  const page = readFileSync(here("src/pages/kit-page.tsx"), "utf8");
  assert.ok(page.includes('meta.name = "robots"') && page.includes('"noindex, nofollow"'));
  // Linked from nowhere: no page, part or stylesheet names the route.
  for (const file of readdirSync(here("src"), { recursive: true, encoding: "utf8" })) {
    if (!/\.(tsx?|css|html)$/.test(file) || file.endsWith(".test.ts") || file === "app.tsx")
      continue;
    const text = readFileSync(here(`src/${file}`), "utf8");
    assert.ok(!/["'`(]\/kit["'`)#?]/.test(text), `${file} links to the kit page`);
  }
  const index = readFileSync(here("src/design/kit/index.ts"), "utf8");
  const parts = [...index.matchAll(/export \{([^}]*)\} from "\.\/[\w-]+\.js";/g)]
    .flatMap((m) => (m[1] ?? "").split(","))
    .map((s) => s.trim())
    .filter((s) => /^[A-Z]/.test(s) && !/^(?:TOAST_STAYS_MS|ASK_WORDS)$/.test(s));
  for (const name of parts)
    if (
      !["ToastProvider"].includes(name) &&
      !/^(?:Ask|Approval|LedgerColumn|PageTone|RadioOption|Stage|Step|TabItem|TimelineItem|ToastInput)$/.test(
        name,
      )
    )
      assert.ok(page.includes(`<${name}`), `the kit page does not show ${name}`);
  assert.ok(page.includes("<ToastProvider>") && page.includes("useToast()"));
  // Real values only: the page takes its examples from the fixtures.
  assert.ok((page.match(/from "\.\.\/fixtures\//g) ?? []).length >= 5);
});

test("a proposal's stage reads every status the pool gives in the How it works card's words", () => {
  assert.equal(stageOf("collecting"), "proposed");
  assert.equal(stageOf("draft"), "proposed");
  assert.equal(stageOf("ready"), "approved");
  assert.equal(stageOf("executing"), "approved");
  assert.equal(stageOf("executed"), "done");
  assert.equal(stageOf("partially-executed"), "done");
  assert.equal(stageOf("expired"), "expired");
  assert.equal(stageOf("invalidated", "cancelled"), "cancelled");
  assert.equal(stageOf("invalidated", "cannot-run"), "refused");
});

test("amounts and addresses are checked and shown exactly", () => {
  assert.equal(fromStroops("-12345678"), "-1.2345678");
  assert.equal(fromStroops("100000000000"), "10000");
  assert.equal(fromStroops(15000000n), "1.5");
  assert.equal(grouped("10000.5"), "10,000.5");
  assert.equal(amountProblem("1.2345678"), undefined);
  assert.match(amountProblem("12.345678901") ?? "", /at most 7 decimals/);
  assert.match(amountProblem("0") ?? "", /more than zero/);
  const payee = "GD3DWQHHLCLDEDK3MJXAREIR6HZI3P7JNOU4PSV5AHXQFQI6UK5WECK4";
  assert.equal(addressProblem(payee), undefined);
  assert.match(addressProblem(payee.slice(0, 40)) ?? "", /not a whole address/);
  assert.match(addressProblem(payee.toLowerCase()) ?? "", /capital letters/);
  assert.match(addressProblem(payee, "C") ?? "", /starts with C/);
  assert.equal(shortOf(payee), "GD3DW...WECK4");
});

test("a stat tile keeps its figure inside its own tile: a size container, a figure that follows it, wrapping text and a row that reflows", () => {
  const css = readFileSync(here("src/design/kit/stat.css"), "utf8");
  const rule = (selector: string): string => {
    const start = css.indexOf(`\n${selector} {`);
    assert.ok(start >= 0, `${selector} has its own rule`);
    return css.slice(start, css.indexOf("}", start));
  };
  // The tile is the container the figure is sized against, and its one column may shrink to the tile.
  assert.match(rule(".st"), /container-type:\s*inline-size/);
  assert.match(rule(".st"), /grid-template-columns:\s*minmax\(0, 1fr\)/);
  // The figure is sized by the tile's width, between two tokens, never wider than the page's own figure step.
  assert.match(rule(".st-figure"), /font-size:\s*var\(--t-figure-stat\)/);
  const tokens = readFileSync(here("src/design/tokens.css"), "utf8");
  assert.match(
    tokens,
    /--t-figure-stat:\s*clamp\(var\(--t-figure-stat-min\), [\d.]+cqw, var\(--t-figure-s\)\);/,
  );
  // The unit drops under the number when the two do not fit on one line, and the number itself stays whole.
  assert.match(rule(".st-figure"), /display:\s*flex/);
  assert.match(rule(".st-figure"), /flex-wrap:\s*wrap/);
  assert.match(rule(".st-value"), /white-space:\s*nowrap/);
  // The label wraps inside the tile; the source wraps at its slashes, in the mono step.
  assert.match(rule(".st-label"), /overflow-wrap:\s*(break-word|anywhere)/);
  assert.match(rule(".st-source"), /overflow-wrap:\s*anywhere/);
  assert.match(rule(".st-source"), /font-family:\s*var\(--font-mono\)/);
  assert.match(rule(".st-source"), /font-size:\s*var\(--t-micro\)/);
  // The row reflows to fewer columns (down to one) on a tile minimum and the tiles of a row share a height.
  assert.match(
    rule(".st-row"),
    /grid-template-columns:\s*repeat\(auto-fit, minmax\(min\(100%, var\(--stat-min\)\), 1fr\)\)/,
  );
  assert.match(rule(".st-row"), /align-items:\s*stretch/);
  // In a docs section the prose list rules do not take the row.
  assert.match(css, /\.ds-body \.st-row\s*\{/);
  // No size of its own: every size, gap and colour is a token or a container-relative unit.
  assert.ok(
    !/\d(px|rem)\b/.test(css.replace(/\/\*[\s\S]*?\*\//g, "")),
    "no raw length in the tile",
  );
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(css), "no colour of its own");
  for (const name of ["--t-figure-stat-min", "--t-unit-stat", "--stat-min"])
    assert.ok(new RegExp(`${name}:`).test(tokens), `${name} is a token`);
  // The docs table wraps its cells (a long first cell or an address never widens the table past its box).
  const docs = readFileSync(here("src/design/kit/docs-topic.css"), "utf8");
  const table = docs.slice(docs.indexOf(".ds-table {"), docs.indexOf("/* Related topics"));
  assert.ok(
    table.length > 0 && !/white-space:\s*nowrap/.test(table),
    "no cell is kept on one line",
  );
  assert.match(docs, /\.ds-table td code\s*\{\s*overflow-wrap:\s*anywhere/);
});
