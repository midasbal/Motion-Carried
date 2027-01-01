import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { matchPath } from "../route-match.js";
import { docsPath, GROUPS, neighbours, TOPICS, titleOf, topicOf } from "./topics.js";

const here = (path: string): URL => new URL(`../../../../web/${path}`, import.meta.url);
const CONTENT = here("src/docs/content/");
const contentFiles = readdirSync(CONTENT).filter((f) => f.endsWith(".tsx"));
const text = (file: string): string => readFileSync(new URL(file, CONTENT), "utf8");

test("every docs topic has a unique address, a content module, a loader and a place in a group", () => {
  const slugs = TOPICS.map((t) => t.slug);
  assert.equal(new Set(slugs).size, slugs.length, "a slug is used twice");
  const loaders = text("index.ts");
  for (const t of TOPICS) {
    assert.match(t.slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${t.slug} is not an address`);
    assert.ok(contentFiles.includes(`${t.slug}.tsx`), `${t.slug} has no content module`);
    assert.ok(loaders.includes(`import("./${t.slug}.js")`), `${t.slug} has no loader`);
    assert.ok(
      GROUPS.some((g) => g.id === t.group),
      `${t.slug} is in no group`,
    );
    assert.ok(t.lead.length > 10 && t.description.length > 40, `${t.slug} is missing words`);
    assert.equal(titleOf(t), `${t.title}: Motion Carried docs`);
    assert.equal(topicOf(t.slug), t);
    assert.equal(docsPath(t.slug), `/docs/${t.slug}`);
    for (const r of t.related) assert.ok(topicOf(r), `${t.slug} points to the missing topic ${r}`);
    assert.ok(!t.related.includes(t.slug), `${t.slug} points to itself`);
  }
  for (const f of contentFiles) {
    if (f === "index.ts") continue;
    assert.ok(topicOf(f.replace(/\.tsx$/, "")), `${f} is no topic's content`);
  }
  assert.equal(topicOf("nope"), undefined);
});

test("the sidebar's order is the user docs, then the developer docs, then what's next, and the pager follows it", () => {
  const order = TOPICS.map((t) => t.group);
  const rank = (g: string): number => GROUPS.findIndex((x) => x.id === g);
  for (let i = 1; i < order.length; i++)
    assert.ok(
      rank(order[i] as string) >= rank(order[i - 1] as string),
      "topics are out of group order",
    );
  assert.equal(TOPICS[0]?.group, "user");
  assert.equal(TOPICS[TOPICS.length - 1]?.slug, "whats-next");
  assert.equal(neighbours(TOPICS[0]?.slug ?? "").prev, undefined);
  assert.equal(neighbours(TOPICS[TOPICS.length - 1]?.slug ?? "").next, undefined);
  assert.equal(neighbours(TOPICS[1]?.slug ?? "").prev, TOPICS[0]);
  assert.equal(neighbours(TOPICS[1]?.slug ?? "").next, TOPICS[2]);
});

test("every internal link in the docs leads to a real page or a real part of a topic", () => {
  const app = readFileSync(here("src/app.tsx"), "utf8");
  const patterns = [...app.matchAll(/path: "(\/[^"]*)"/g)].map((m) => m[1] as string);
  assert.ok(patterns.includes("/docs/:slug"), "the docs route is missing");
  const ids = new Map<string, string[]>();
  for (const t of TOPICS) {
    const found = [...text(`${t.slug}.tsx`).matchAll(/\bid: "([^"]+)"/g)].map(
      (m) => m[1] as string,
    );
    ids.set(t.slug, found);
  }
  const files: Array<[string, string]> = contentFiles.map((f) => [f, text(f)]);
  files.push(["topics.ts", readFileSync(here("src/docs/topics.ts"), "utf8")]);
  files.push(["diagrams.tsx", readFileSync(here("src/docs/diagrams.tsx"), "utf8")]);
  const bad: string[] = [];
  for (const [file, body] of files)
    for (const m of body.matchAll(/href=(?:"|\{")(\/[^"#?]*)(#[^"]*)?"/g)) {
      const path = (m[1] as string).replace(/\/+$/, "") || "/";
      const hash = m[2]?.slice(1);
      const docs = /^\/docs\/([^/]+)$/.exec(path);
      if (docs) {
        const slug = docs[1] as string;
        if (!topicOf(slug)) bad.push(`${file}: ${path}`);
        else if (hash && !ids.get(slug)?.includes(hash)) bad.push(`${file}: ${path}#${hash}`);
        continue;
      }
      if (path !== "/docs" && !patterns.some((p) => matchPath(p, path)))
        bad.push(`${file}: ${path}`);
    }
  assert.deepEqual(bad, []);
});

test("a topic's parts have their own ids, and the docs hold no Markdown, no dash and no stub", () => {
  for (const t of TOPICS) {
    const body = text(`${t.slug}.tsx`);
    const ids = [...body.matchAll(/\bid: "([^"]+)"/g)].map((m) => m[1] as string);
    assert.ok(ids.length >= 1, `${t.slug} has no sections`);
    assert.equal(new Set(ids).size, ids.length, `${t.slug} repeats a section id`);
    for (const id of ids) assert.match(id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${t.slug}: ${id}`);
    assert.ok(!body.includes("Being written"), `${t.slug} is still a stub`);
  }
  const all = readdirSync(here("src/docs/"), { recursive: true, encoding: "utf8" });
  for (const f of all) {
    assert.ok(!/\.mdx?$/i.test(f), `${f} is Markdown`);
    if (!/\.(tsx?|css)$/.test(f)) continue;
    const body = readFileSync(here(`src/docs/${f}`), "utf8");
    assert.ok(!/[\u2013\u2014]/.test(body), `${f} has a long dash`);
  }
  assert.ok(existsSync(here("src/docs/topics.ts")));
});
