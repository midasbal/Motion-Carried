import { describeError } from "./checks.js";
import { inClaim, record, recordSetup, type Status } from "./claims.js";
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
      /** The claims and setup steps this one needed and that did not pass: it was not run. */
      readonly blockedBy?: readonly Entry[];
    }
  | {
      readonly kind: "setup";
      readonly title: string;
      readonly ok: boolean;
      readonly note: string;
      readonly blockedBy?: readonly Entry[];
    };

/** What a lane's check may ask for besides what every check takes: the entries it cannot run without. */
export interface LaneOptions extends StepOptions {
  readonly needs?: readonly Entry[];
}

/**
 * Whether an entry stops the ones that need it: a claim that failed or was itself left unrun, a
 * setup step that broke. A claim that passed, was only observed or was skipped for a missing tool
 * does not (a missing tool is said once, at the claim that needs it).
 */
export const stops = (e: Entry): boolean =>
  e.kind === "claim" ? e.status === "FAIL" || e.blockedBy !== undefined : !e.ok;

export class Lane {
  readonly entries: Entry[] = [];

  constructor(
    readonly name: string,
    private readonly say: (line: string) => void = console.log,
  ) {}

  /** The entry this lane made last: what a later check names in `needs`. */
  last(): Entry {
    const e = this.entries.at(-1);
    if (!e) throw new Error(`the ${this.name} lane has no entry yet`);
    return e;
  }

  /** What a slow command says it is working for: the lane and the first words of the claim. */
  private named(sentence: string): string {
    return `${this.name} lane: ${sentence.length > 110 ? `${sentence.slice(0, 107)}...` : sentence}`;
  }

  private stoppedBy(needs: readonly Entry[] | undefined): readonly Entry[] {
    return (needs ?? []).filter(stops);
  }

  /** A claim: the check throws when the outcome does not hold. It is not run when an entry it needs did not pass. */
  async step(sentence: string, fn: () => Promise<string>, opts: LaneOptions = {}): Promise<void> {
    const by = this.stoppedBy(opts.needs);
    if (by.length > 0) return this.addBlocked(sentence, by);
    this.add(sentence, await attempt(() => inClaim(this.named(sentence), fn), "PASS", opts));
  }

  /** A step expected to be refused: the refusal is the pass. */
  async refusal(
    sentence: string,
    fn: () => Promise<unknown>,
    expect: RegExp,
    opts: LaneOptions = {},
  ): Promise<void> {
    const by = this.stoppedBy(opts.needs);
    if (by.length > 0) return this.addBlocked(sentence, by);
    this.add(sentence, await attemptRefusal(() => inClaim(this.named(sentence), fn), expect, opts));
  }

  /** A setup step: not a claim; it takes an id number in the order, and a failed one fails the run. Returns whether it worked. */
  async setup(
    title: string,
    fn: () => Promise<string>,
    needs?: readonly Entry[],
  ): Promise<boolean> {
    const by = this.stoppedBy(needs);
    if (by.length > 0) {
      this.entries.push({ kind: "setup", title, ok: false, note: "", blockedBy: by });
      this.say(`[${this.name}] SKIPPED  setup ${title}  needs a step that did not pass`);
      return false;
    }
    try {
      const note = await inClaim(this.named(`setup: ${title}`), fn);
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

  private addBlocked(sentence: string, by: readonly Entry[]): void {
    this.entries.push({
      kind: "claim",
      sentence,
      status: "SKIP",
      detail: "",
      ms: 0,
      blockedBy: by,
    });
    this.say(`[${this.name}] SKIPPED  ${sentence}  needs a step that did not pass`);
  }

  private add(sentence: string, o: { status: Status; detail: string; ms: number }): void {
    this.entries.push({ kind: "claim", sentence, ...o });
    this.say(`[${this.name}] ${o.status.padEnd(8)} ${sentence}  ${o.detail}`);
  }
}

/** Record every lane into the registry as one set: the first lane's entries, then the second's, each in the order asked for. */
export function recordLanes(set: string, lanes: readonly Lane[]): void {
  const ids = new Map<Entry, string>();
  /** "needs <claim id>, which failed": the ids are known here, once the entries before it are recorded. */
  const needs = (by: readonly Entry[]): string =>
    `needs ${by
      .map(
        (d) =>
          `${ids.get(d) ?? "an earlier step"}, which ${d.blockedBy !== undefined ? "was skipped" : "failed"}`,
      )
      .join(", and ")}`;
  for (const lane of lanes) {
    for (const e of lane.entries) {
      if (e.kind === "claim") {
        const r = e.blockedBy
          ? record(set, e.sentence, "SKIP", needs(e.blockedBy), 0, true)
          : record(set, e.sentence, e.status, e.detail, e.ms);
        ids.set(e, r.id);
      } else {
        const r = recordSetup(
          set,
          e.title,
          e.ok,
          e.blockedBy ? `skipped: ${needs(e.blockedBy)}` : e.note,
        );
        ids.set(e, r.id);
      }
    }
  }
}
