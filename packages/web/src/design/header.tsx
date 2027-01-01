import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { app } from "../data/app.js";
import { treasuryEntry } from "../data/enter.js";
import { useGuide } from "../pages/guide.js";
import { Link, navigate, usePath } from "../router.js";
import { SectionLink } from "./anchor.js";
import { Button, ButtonLink, Notice } from "./kit/index.js";
import { Wordmark } from "./wordmark.js";
import "./cards.css";
import "./kit/field.css";
import "./header.css";

/**
 * The header, in two states. At the top of a page it is the full bar: the wordmark, three plain links,
 * the address box and the one main button. Scrolled down past the first screen it gathers into a
 * single small floating card at the top and centre (the wordmark and the main button), and scrolling
 * back up brings the full bar back. The move is one eased slide of two layers that only change their
 * transform and opacity (header.css); this file decides the state.
 *
 * The state changes only after a short scroll in the new direction (`SETTLE`), so a small back and
 * forth does not flicker it, and never while a field in the bar has focus or the menu is open. In a
 * narrow window the links and the address box move into a menu that opens under the bar or the card.
 */

/** How far the page must be scrolled, in the new direction, before the state changes. */
const SETTLE = { down: 28, up: 24 } as const;
/** Under this scroll position the full bar is always shown. */
const TOP = 80;
/** The foot counts as in view once its top edge is this far up the window (a share of its height). */
const FOOT_IN = 0.85;
/** The window width, in rem, under which the links and the address box are folded into the menu. */
const NARROW = "(max-width: 62rem)";

const narrowQuery = (): MediaQueryList => window.matchMedia(NARROW);
const subscribeNarrow = (fn: () => void): (() => void) => {
  const q = narrowQuery();
  q.addEventListener("change", fn);
  return () => q.removeEventListener("change", fn);
};

/** Whether the window is narrow enough for the menu. */
const useNarrow = (): boolean =>
  useSyncExternalStore(
    subscribeNarrow,
    () => narrowQuery().matches,
    () => false,
  );

/** The links of the header: four plain ones, each to a page or a section that exists. */
function Links({ onGo }: { readonly onGo?: () => void }) {
  const path = usePath();
  return (
    <>
      <SectionLink id="how-it-works" className="hd-link" onClick={onGo}>
        How it works
      </SectionLink>
      <Link
        href="/verify"
        className="hd-link"
        aria-current={path === "/verify" ? "page" : undefined}
        onClick={onGo}
      >
        Verify
      </Link>
      <SectionLink id="questions" className="hd-link" onClick={onGo}>
        Questions
      </SectionLink>
      <Link
        href="/docs"
        className="hd-link"
        aria-current={path === "/docs" || path.startsWith("/docs/") ? "page" : undefined}
        onClick={onGo}
      >
        Docs
      </Link>
    </>
  );
}

/** An address box: a valid smart or classic address opens its treasury page, anything else is refused in a sentence. */
function TreasuryBox({ onGo }: { readonly onGo?: () => void }) {
  const [problem, setProblem] = useState("");
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("treasury-address") as HTMLInputElement;
    const entry = treasuryEntry(field.value);
    if ("problem" in entry) {
      setProblem(entry.problem);
      return;
    }
    setProblem("");
    field.value = "";
    onGo?.();
    navigate(entry.path);
  };
  return (
    <form className="hd-find" onSubmit={submit} data-testid="header-address-form">
      <label>
        <span className="label-text">Open a treasury</span>{" "}
        <input
          name="treasury-address"
          type="text"
          className="kf-input"
          data-size="s"
          data-testid="header-address"
          autoComplete="off"
          spellCheck={false}
          placeholder="C... or G..."
          aria-invalid={problem ? "true" : undefined}
        />
      </label>{" "}
      <Button
        press="line"
        size="s"
        data-testid="header-address-open"
        onClick={(e) => e.currentTarget.form?.requestSubmit()}
      >
        Open
      </Button>
      {problem && (
        <Notice tone="error" className="hd-problem" testId="header-address-problem">
          {problem}
        </Notice>
      )}
    </form>
  );
}

/** The one main button: the same way in as the first page's, the guided route on a treasury of your own. */
function MakeButton({
  testId,
  children,
}: {
  readonly testId: string;
  readonly children: ReactNode;
}) {
  const guide = useGuide();
  return (
    <ButtonLink
      className="hd-cta"
      size="s"
      href="/create"
      data-testid={testId}
      onClick={() => guide.start("own")}
    >
      {children}
      <svg className="hd-chev" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
        <path d="M4 1.8 8.2 6 4 10.2" />
      </svg>
    </ButtonLink>
  );
}

interface MenuButtonProps {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly buttonRef: (el: HTMLButtonElement | null) => void;
  readonly testId: string;
}

function MenuButton({ open, onToggle, buttonRef, testId }: MenuButtonProps) {
  return (
    <Button
      press="line"
      size="s"
      className="hd-menu"
      ref={buttonRef}
      aria-expanded={open}
      aria-controls="hd-panel"
      data-testid={testId}
      onClick={onToggle}
    >
      <span className="hd-menu-bars" aria-hidden="true" />
      <span className="hd-menu-text">Menu</span>
    </Button>
  );
}

export function Header() {
  const narrow = useNarrow();
  const [compact, setCompact] = useState(false);
  const [menu, setMenu] = useState(false);
  const root = useRef<HTMLElement>(null);
  const barButton = useRef<HTMLButtonElement | null>(null);
  const pillButton = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const path = usePath();
  const hasApp = "env" in app;

  const [away, setAway] = useState(false);

  // What the scroll handler needs to know without being set up again.
  const hold = useRef({ menu, compact, away });
  hold.current = { menu, compact, away };

  // The state the rest of the page follows (the guide bar slims with the card and steps aside with it).
  const shown = away ? "away" : compact ? "compact" : "full";
  useEffect(() => {
    document.documentElement.dataset.header = shown;
  }, [shown]);

  // The two states, from the scroll position.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const threshold = (): number => Math.max(window.innerHeight * 0.85, 280);
    let last = window.scrollY;
    let anchor = last;
    let heading = 0;
    let state = last > threshold();
    setCompact(state);
    let queued = 0;
    const settle = (): void => {
      queued = 0;
      const y = window.scrollY;
      if (y !== last) {
        const to = y > last ? 1 : -1;
        if (to !== heading) {
          heading = to;
          anchor = last;
        }
        last = y;
      }
      // The sheet under the card names its colour: the card's plate takes it.
      let tone = "";
      for (const s of document.querySelectorAll<HTMLElement>(".sheet")) {
        if (s.getBoundingClientRect().top > 90) break;
        tone = s.dataset.tone ?? "";
      }
      if ((el.dataset.tone ?? "") !== tone) el.dataset.tone = tone;
      // While the foot is in view the card steps aside, up out of the window with the same slide, and
      // it comes back when the page is scrolled up out of the foot. The full bar at the top is never sent away.
      const foot = document.querySelector<HTMLElement>(".ft");
      const footIn =
        y >= TOP &&
        foot !== null &&
        foot.getBoundingClientRect().top < window.innerHeight * FOOT_IN &&
        !hold.current.menu;
      if (footIn !== hold.current.away) setAway(footIn);
      if (hold.current.menu) return;
      const typing =
        el.contains(document.activeElement) && document.activeElement instanceof HTMLInputElement;
      let next = state;
      if (!state && heading === 1 && y > threshold() && y - anchor >= SETTLE.down && !typing)
        next = true;
      else if (state && (y < TOP || (heading === -1 && anchor - y >= SETTLE.up))) next = false;
      if (next !== state) {
        state = next;
        setCompact(next);
      }
    };
    const onScroll = (): void => {
      if (queued === 0) queued = requestAnimationFrame(settle);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    settle();
    // Transitions are switched on once the first state is placed, so a page opened part way down does not slide.
    const ready = requestAnimationFrame(() => requestAnimationFrame(() => (el.dataset.ready = "")));
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      cancelAnimationFrame(queued);
      cancelAnimationFrame(ready);
    };
  }, []);

  // The menu closes when the page changes, and is never open in a window wide enough for the bar.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the path is the trigger
  useEffect(() => setMenu(false), [path]);
  useEffect(() => {
    if (!narrow) setMenu(false);
  }, [narrow]);

  // Closing by Escape or the close button gives focus back to the menu button of the state that is showing.
  const close = useCallback((giveFocusBack: boolean) => {
    setMenu(false);
    if (giveFocusBack)
      requestAnimationFrame(() =>
        (hold.current.compact ? pillButton.current : barButton.current)?.focus(),
      );
  }, []);

  // Open: focus goes into the panel. Escape and a press outside close it.
  useEffect(() => {
    if (!menu) return;
    const first =
      panel.current?.querySelector<HTMLElement>(".hd-panel-links a") ??
      panel.current?.querySelector<HTMLElement>("button");
    first?.focus();
    const key = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        close(true);
      }
    };
    const outside = (e: PointerEvent): void => {
      const target = e.target as Node | null;
      if (target && !root.current?.contains(target)) close(false);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", outside);
    };
  }, [menu, close]);

  const toggle = (): void => {
    if (menu) close(true);
    else setMenu(true);
  };

  return (
    <header
      className="site-header hd"
      data-state={compact ? "compact" : "full"}
      data-away={away ? "" : undefined}
      data-menu={menu ? "open" : "closed"}
      ref={root}
    >
      <div className="hd-bar" data-testid="header-full" inert={compact || away}>
        <nav aria-label="Main">
          <Link href="/" className="hd-mark" aria-label="Motion Carried, the first page">
            <Wordmark />
          </Link>
          {!narrow && (
            <span className="hd-links">
              <Links />
            </span>
          )}
          <span className="hd-gap" />
          {!narrow && hasApp && <TreasuryBox />}
          {narrow && (
            <MenuButton
              open={menu}
              onToggle={toggle}
              buttonRef={(el) => {
                barButton.current = el;
              }}
              testId="header-menu"
            />
          )}
          <MakeButton testId="header-make">Make your own</MakeButton>
        </nav>
      </div>
      <div className="hd-float">
        <div className="hd-pill pcard" data-testid="header-compact" inert={!compact || away}>
          <Link href="/" className="hd-mark" aria-label="Motion Carried, the first page">
            <Wordmark testId="wordmark-compact" />
          </Link>
          {narrow && (
            <MenuButton
              open={menu}
              onToggle={toggle}
              buttonRef={(el) => {
                pillButton.current = el;
              }}
              testId="header-compact-menu"
            />
          )}
          <MakeButton testId="header-compact-make">Make your own</MakeButton>
        </div>
      </div>
      {narrow && (
        <div
          className="hd-panel pcard"
          id="hd-panel"
          ref={panel}
          hidden={!menu}
          data-testid="header-panel"
        >
          <div className="hd-panel-top">
            <span className="hd-panel-label">Menu</span>
            <Button press="line" size="s" className="hd-close" onClick={() => close(true)}>
              Close
            </Button>
          </div>
          <nav aria-label="Menu" className="hd-panel-links">
            <Links onGo={() => close(false)} />
          </nav>
          {hasApp && <TreasuryBox onGo={() => close(false)} />}
        </div>
      )}
    </header>
  );
}
