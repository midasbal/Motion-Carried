import { useEffect, useMemo, useState } from "react";
import {
  ButtonLink,
  DocsFrame,
  DocsHead,
  type DocsIndexGroup,
  type DocsLinkTarget,
  DocsPager,
  DocsRelated,
  DocsSection,
  Placeholder,
} from "../design/kit/index.js";
import { LOADERS, type TopicContent } from "../docs/content/index.js";
import {
  docsPath,
  FIRST_TOPIC,
  GROUPS,
  neighbours,
  TOPICS,
  type TopicMeta,
  titleOf,
  topicOf,
} from "../docs/topics.js";
import { redirect, usePath } from "../router.js";

/**
 * The docs: `/docs` goes to the first topic and `/docs/<slug>` is one topic. The frame (the index,
 * "On this page") is the kit's; a topic's words live in `docs/content/`, loaded when its page is
 * opened. An address that is no topic shows the same frame with a page that says so and the way back.
 * Each topic sets its own page title and description, and puts the site's own back when it is left.
 */

const GROUP_BY_ID = new Map(GROUPS.map((g) => [g.id, g]));

const INDEX: readonly DocsIndexGroup[] = GROUPS.map((g) => ({
  id: g.id,
  name: g.name,
  tone: g.tone,
  numbered: g.id !== "next",
  items: TOPICS.filter((t) => t.group === g.id).map((t) => ({
    href: docsPath(t.slug),
    label: t.title,
  })),
}));

const targetOf = (t: TopicMeta): DocsLinkTarget => ({
  href: docsPath(t.slug),
  title: t.title,
  lead: t.lead,
  group: GROUP_BY_ID.get(t.group)?.name,
});

/** The head's tags the page changes, put back when the docs are left. */
function useDocsHead(title: string, description: string, url: string, robots?: string): void {
  useEffect(() => {
    const restore: Array<() => void> = [];
    const oldTitle = document.title;
    document.title = title;
    restore.push(() => {
      document.title = oldTitle;
    });
    const set = (selector: string, make: () => HTMLMetaElement, value: string): void => {
      let el = document.head.querySelector<HTMLMetaElement>(selector);
      if (el) {
        const was = el.content;
        el.content = value;
        restore.push(() => {
          if (el) el.content = was;
        });
      } else {
        el = make();
        el.content = value;
        document.head.append(el);
        const added = el;
        restore.push(() => added.remove());
      }
    };
    const named = (name: string) => () => {
      const m = document.createElement("meta");
      m.name = name;
      return m;
    };
    const prop = (property: string) => () => {
      const m = document.createElement("meta");
      m.setAttribute("property", property);
      return m;
    };
    set('meta[name="description"]', named("description"), description);
    set('meta[property="og:title"]', prop("og:title"), title);
    set('meta[property="og:description"]', prop("og:description"), description);
    set('meta[property="og:url"]', prop("og:url"), url);
    set('meta[name="twitter:title"]', named("twitter:title"), title);
    set('meta[name="twitter:description"]', named("twitter:description"), description);
    if (robots) set('meta[name="robots"]', named("robots"), robots);
    return () => {
      for (const undo of restore.reverse()) undo();
    };
  }, [title, description, url, robots]);
}

/** False until a topic has been shown once: the first one shown, on a direct load, does not take the focus. */
let arrived = false;

export default function DocsPage() {
  const path = usePath();
  const slug = path.startsWith("/docs/") ? decodeURIComponent(path.slice("/docs/".length)) : "";
  useEffect(() => {
    if (path === "/docs") redirect(docsPath(FIRST_TOPIC.slug));
  }, [path]);
  if (path === "/docs") return null;
  const topic = topicOf(slug);
  return topic ? <Topic key={topic.slug} topic={topic} /> : <MissingTopic path={path} />;
}

function Topic({ topic }: { readonly topic: TopicMeta }) {
  const [content, setContent] = useState<TopicContent | "failed" | undefined>(undefined);
  const group = GROUP_BY_ID.get(topic.group);
  useDocsHead(
    titleOf(topic),
    topic.description,
    `${window.location.origin}${docsPath(topic.slug)}`,
  );
  useEffect(() => {
    let live = true;
    LOADERS[topic.slug]?.().then(
      (c) => live && setContent(c),
      () => live && setContent("failed"),
    );
    return () => {
      live = false;
    };
  }, [topic.slug]);
  const sections = content && content !== "failed" ? content.sections : undefined;
  const parts = useMemo(
    () => (sections ?? []).map((s) => ({ id: s.id, title: s.title })),
    [sections],
  );
  // After a move to another topic the title takes the focus, so a screen reader starts at the top; a first load does not.
  // A link with a #part goes to that part once it is there.
  useEffect(() => {
    if (!sections) return;
    const hash = decodeURIComponent(window.location.hash.slice(1));
    const target = hash ? document.getElementById(hash) : null;
    if (target) {
      target.scrollIntoView({ block: "start" });
      target.focus({ preventScroll: true });
    } else if (arrived) {
      document.getElementById("docs-title")?.focus({ preventScroll: true });
    }
    arrived = true;
  }, [sections]);
  const { prev, next } = neighbours(topic.slug);
  const related = topic.related
    .map((s) => topicOf(s))
    .filter((t): t is TopicMeta => t !== undefined)
    .map(targetOf);
  return (
    <DocsFrame
      testId="docs"
      state={sections ? "ready" : content === "failed" ? "error" : "loading"}
      groups={INDEX}
      current={docsPath(topic.slug)}
      topicKey={topic.slug}
      parts={parts}
    >
      <article className="dl-article" aria-labelledby="docs-title" data-testid="docs-topic">
        <DocsHead
          label={group?.name ?? "Docs"}
          tone={group?.tone ?? "blue"}
          title={topic.title}
          lead={topic.lead}
        />
        <div className="dl-body">
          {sections ? (
            sections.map((s) => (
              <DocsSection key={s.id} id={s.id} title={s.title}>
                {s.body}
              </DocsSection>
            ))
          ) : content === "failed" ? (
            <p role="alert">This topic could not be opened. Reload the page to try again.</p>
          ) : (
            <Placeholder label={`Opening ${topic.title}`} lines={4} />
          )}
        </div>
        <DocsRelated items={related} />
        <DocsPager
          prev={prev ? targetOf(prev) : undefined}
          next={next ? targetOf(next) : undefined}
        />
      </article>
    </DocsFrame>
  );
}

function MissingTopic({ path }: { readonly path: string }) {
  useDocsHead(
    "Topic not found: Motion Carried docs",
    "There is no docs topic at this address.",
    `${window.location.origin}/docs`,
    "noindex",
  );
  return (
    <DocsFrame
      testId="docs-missing"
      state="error"
      groups={INDEX}
      current=""
      topicKey="missing"
      parts={[]}
    >
      <article className="dl-article" aria-labelledby="docs-title">
        <DocsHead
          label="Not found"
          tone="red"
          title="There is no topic at this address."
          lead={
            <>
              <code>{path}</code> is not one of the docs' topics. It may be mistyped, or from an
              older link. Pick one from the index, or start at the first.
            </>
          }
        />
        <p>
          <ButtonLink href={docsPath(FIRST_TOPIC.slug)} data-testid="docs-missing-first">
            Start with {FIRST_TOPIC.title}
          </ButtonLink>
        </p>
      </article>
    </DocsFrame>
  );
}
