import { describeError } from "./checks.js";
import { record, recordSetup, type Status } from "./claims.js";
import { attempt, attemptRefusal, type StepOptions } from "./support.js";

/**
 * Lanes for the story run: two parts of the story run at the same time (the smart treasury and the
 * classic one), and the claims table still has to read the same on every run.
 *
 * The claims registry gives an id to a claim when it is recorded, so two parts recording as they
 * finish would swap ids from one run to the next. A lane therefore only COLLECTS: each check runs
 * at once and its outcome is kept in the lane, in the order the lane's code asked for it, and
 * `recordLanes` writes every lane into the registry afterwards, lane after lane, entry after entry.
 * The id of a claim depends only on the story's code, never on which lane finished first.
 *
 * A lane runs a check exactly as the sequential scripts do (support.ts): once, retried only when
 * marked `retry: "read-only"`, a refusal judged by its own text, a missing tool a SKIP.
 */
export type Entry =
  | {
      readonly kind: "claim";
      readonly sentence: string;
      readonly status: Status;
      readonly detail: string;
      readonly ms: number;
    }
  | { readonly kind: "setup"; readonly title: string; readonly ok: boolean; readonly note: string };

export class Lane {
  readonly entries: Entry[] = [];

  constructor(
    readonly name: string,
    private readonly say: (line: string) => void = console.log,
  ) {}

  /** A claim: the check throws when the outcome does not hold. */
  async step(sentence: string, fn: () => Promise<string>, opts: StepOptions = {}): Promise<void> {
    this.add(sentence, await attempt(fn, "PASS", opts));
  }

  /** A step expected to be refused: the refusal is the pass. */
  async refusal(
    sentence: string,
    fn: () => Promise<unknown>,
    expect: RegExp,
    opts: StepOptions = {},
  ): Promise<void> {
    this.add(sentence, await attemptRefusal(fn, expect, opts));
  }

  /** A setup step: not a claim; it takes an id number in the order, and a failed one fails the run. Returns whether it worked. */
  async setup(title: string, fn: () => Promise<string>): Promise<boolean> {
    try {
      const note = await fn();
      this.entries.push({ kind: "setup", title, ok: true, note });
      this.say(`[${this.name}] setup    ${title}  ${note}`);
      return true;
    } catch (e) {
      const note = describeError(e);
      this.entries.push({ kind: "setup", title, ok: false, note });
      this.say(`[${this.name}] SETUP FAILED ${title}  ${note}`);
      return false;
    }
  }

  private add(sentence: string, o: { status: Status; detail: string; ms: number }): void {
    this.entries.push({ kind: "claim", sentence, ...o });
    this.say(`[${this.name}] ${o.status.padEnd(8)} ${sentence}  ${o.detail}`);
  }
}

/** Record every lane into the registry as one set: the first lane's entries, then the second's, each in the order asked for. */
export function recordLanes(set: string, lanes: readonly Lane[]): void {
  for (const lane of lanes) {
    for (const e of lane.entries) {
      if (e.kind === "claim") record(set, e.sentence, e.status, e.detail, e.ms);
      else recordSetup(set, e.title, e.ok, e.note);
    }
  }
}
