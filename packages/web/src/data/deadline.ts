/**
 * The one time limit of every page step that only reads the chain or the pool, or simulates. A node
 * that takes the request and never answers would otherwise leave a page "working" for good. After
 * this long without an answer (or, for a read that reports its progress, without any progress) the
 * step is abandoned and says what did not answer. A step that sends a transaction or posts to the
 * pool is not given this limit: it is settled from the chain, never repeated.
 */
export const CALL_DEADLINE_MS = 60_000;

/** The failure of a step that was abandoned at the deadline; its message is the one sentence shown. */
export class DidNotAnswer extends Error {
  constructor(
    readonly what: string,
    readonly seconds: number,
  ) {
    super(
      `${what[0]?.toUpperCase() ?? ""}${what.slice(1)} did not answer within ${seconds} seconds, so this step was stopped. Nothing was sent. Try again.`,
    );
    this.name = "DidNotAnswer";
  }
}

/**
 * Run `call` and give up on it after `ms` without an answer, with a `DidNotAnswer` naming `what`.
 * `alive` restarts the clock for a call that reports how far it has got. The abandoned call is not
 * stopped (a read cannot do harm), but whatever it answers later is ignored.
 */
export function withDeadline<T>(
  what: string,
  call: (alive: () => void) => Promise<T>,
  ms: number = CALL_DEADLINE_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const arm = (): void => {
      if (over) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        over = true;
        reject(new DidNotAnswer(what, Math.round(ms / 1000)));
      }, ms);
    };
    arm();
    call(arm).then(
      (value) => {
        clearTimeout(timer);
        if (!over) {
          over = true;
          resolve(value);
        }
      },
      (e: unknown) => {
        clearTimeout(timer);
        if (!over) {
          over = true;
          reject(e);
        }
      },
    );
  });
}
