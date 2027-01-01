import { type AnchorHTMLAttributes, useEffect } from "react";
import { Link, usePath } from "../router.js";
import { prefersReducedMotion } from "./sections/frame.js";

/**
 * Links to the first page's sections. A section is a sheet with an id (sheet.tsx); a link to one is
 * `/#id`. On the first page it scrolls there; from any other page it opens the first page, which
 * scrolls to the section once the section has loaded (`useScrollToHash`).
 */

/** Scrolls to the section with this id, if it is on the page. The sheet's own scroll margin keeps its tab clear of the header. */
export function scrollToSection(id: string, smooth: boolean): boolean {
  const el = document.getElementById(id);
  if (!el) return false;
  el.scrollIntoView({
    block: "start",
    behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto",
  });
  return true;
}

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href">;

export function SectionLink({ id, onClick, ...rest }: LinkProps & { readonly id: string }) {
  const path = usePath();
  const href = `/#${id}`;
  return (
    <Link
      href={href}
      onClick={(e) => {
        onClick?.(e);
        if (path !== "/" || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        window.history.replaceState(null, "", href);
        scrollToSection(id, true);
      }}
      {...rest}
    />
  );
}

/**
 * On the first page: when the address names a section (`/#questions`), scroll to it as soon as it
 * exists. The sections load after the first paint, so this waits for them for a few seconds, then
 * once more after the layout has settled.
 */
export function useScrollToHash(): void {
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (id === "") return;
    const started = performance.now();
    let frame = 0;
    let later = 0;
    const tick = (): void => {
      if (scrollToSection(id, false)) {
        later = window.setTimeout(() => scrollToSection(id, false), 700);
        return;
      }
      if (performance.now() - started < 8000) frame = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(later);
    };
  }, []);
}
