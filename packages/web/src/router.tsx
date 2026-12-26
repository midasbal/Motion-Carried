import { type AnchorHTMLAttributes, type MouseEvent, useEffect, useSyncExternalStore } from "react";
import { createNavigationHolds } from "./nav-holds.js";

/** A small history router: the app has few routes and no nested layouts yet. */

const listeners = new Set<() => void>();
const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  window.addEventListener("popstate", fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("popstate", fn);
  };
};

export const usePath = (): string =>
  useSyncExternalStore(
    subscribe,
    () => window.location.pathname.replace(/\/+$/, "") || "/",
    () => "/",
  );

const holds = createNavigationHolds();

/**
 * While `busy`, a move inside the app asks first, saying what would be left running. The page that
 * is busy calls this with the sentence; leaving anyway is the person's choice.
 */
export function useNavigationHold(busy: boolean, message: string): void {
  useEffect(() => {
    if (!busy) return;
    return holds.hold(message);
  }, [busy, message]);
}

export function navigate(to: string): void {
  if (!holds.mayLeave((message) => window.confirm(`${message}\n\nLeave this page anyway?`))) return;
  window.history.pushState(null, "", to);
  for (const fn of listeners) fn();
  window.scrollTo(0, 0);
}

export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const go = (e: MouseEvent<HTMLAnchorElement>): void => {
    onClick?.(e);
    if (e.defaultPrevented || !href || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0)
      return;
    e.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={go} {...rest} />;
}
