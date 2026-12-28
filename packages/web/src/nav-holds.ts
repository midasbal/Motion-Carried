/**
 * Things a page is busy with that leaving would orphan (a creation that is running: its prompts and
 * its steps go on with nothing on screen). A page that is busy holds navigation with a sentence;
 * any in-app move then asks first. Closing or reloading the tab is covered by the browser's own
 * leave prompt, which the page sets separately.
 */
export interface NavigationHolds {
  /** Hold navigation with a sentence; the returned function lets go. */
  hold(message: string): () => void;
  /** True when nothing is held, or `ask` (given the sentence of the oldest hold) says leave anyway. */
  mayLeave(ask: (message: string) => boolean): boolean;
}

export function createNavigationHolds(): NavigationHolds {
  const held = new Map<symbol, string>();
  return {
    hold(message) {
      const key = Symbol("hold");
      held.set(key, message);
      return () => {
        held.delete(key);
      };
    },
    mayLeave(ask) {
      const first = held.values().next();
      return first.done ? true : ask(first.value);
    },
  };
}

/**
 * The browser's Back or Forward has already moved the address when the page hears of it. While
 * something is held it is asked about; a no puts the address back where it was (`restore`), and the
 * page stays as it is. Returns whether the move stands.
 */
export function settleBack(
  holds: NavigationHolds,
  ask: (message: string) => boolean,
  shown: string,
  restore: (path: string) => void,
): boolean {
  if (holds.mayLeave(ask)) return true;
  restore(shown);
  return false;
}
