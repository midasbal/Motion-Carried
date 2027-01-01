import { type AnchorHTMLAttributes, type MouseEvent, useEffect, useSyncExternalStore } from "react";
import { createNavigationHolds, settleBack } from "./nav-holds.js";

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

/** The query string of the address, read through the router: a move that changes only the query (`?step=7`) is seen too. */
export const useSearch = (): string =>
  useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => "",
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

const ask = (message: string): boolean => window.confirm(`${message}\n\nLeave this page anyway?`);
const mayLeave = (): boolean => holds.mayLeave(ask);
const here = (): string => window.location.pathname + window.location.search;

/** The path the page is showing: where the browser's Back button is put back to while a hold stands. */
let shown = typeof window === "undefined" ? "/" : here();

// Back and Forward move the address before the page can ask. While something is held the move is
// asked about first, and a no puts the address back where it was (this listener is added before any
// page's own, so the pages read the restored address).
if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    if (settleBack(holds, ask, shown, (path) => window.history.pushState(null, "", path))) {
      shown = here();
    }
  });
}

/**
 * The same hold for a step that is running in this page (a send, an execution, a restore): a move
 * inside the app asks first, Back asks first, and closing or reloading the tab gets the browser's
 * own leave prompt.
 */
export function useLeaveGuard(busy: boolean, message: string): void {
  useNavigationHold(busy, message);
  useEffect(() => {
    if (!busy) return;
    const guard = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [busy]);
}

export function navigate(to: string): void {
  if (!mayLeave()) return;
  window.history.pushState(null, "", to);
  shown = here();
  for (const fn of listeners) fn();
  window.scrollTo(0, 0);
}

/** Goes to another address in place of this one, so Back does not return to an address that only forwards. */
export function redirect(to: string): void {
  window.history.replaceState(null, "", to);
  shown = here();
  for (const fn of listeners) fn();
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
