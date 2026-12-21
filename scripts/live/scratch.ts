import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A scratch directory for one live script: keys, a pool's database, audit packs. It is removed by
 * the script when it ends and again when the process exits, so a run that crashes or is
 * interrupted leaves nothing behind. `env` points the program's own state (the record of what was
 * sent, the payee book) inside it, so a live run never writes to the person's real home.
 */
export class Scratch {
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;

  constructor(label: string) {
    this.dir = mkdtempSync(join(tmpdir(), `carried-${label}-`));
    this.env = {
      CARRIED_STATE_DIR: join(this.dir, "state"),
      CARRIED_PAYEES_DIR: join(this.dir, "payees"),
    };
    open.add(this);
  }

  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  /** The environment of one lane of a run that runs several at once: its own state and payee book. */
  laneEnv(lane: string): NodeJS.ProcessEnv {
    return {
      CARRIED_STATE_DIR: this.path(lane, "state"),
      CARRIED_PAYEES_DIR: this.path(lane, "payees"),
    };
  }

  remove(): void {
    open.delete(this);
    // A browser that has just been stopped may still be writing into its profile for a moment.
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

const open = new Set<Scratch>();

export const scratchDir = (label: string): Scratch => new Scratch(label);

/** Remove every scratch directory still there. */
export function removeAllScratch(): void {
  for (const s of [...open]) s.remove();
}

process.once("exit", removeAllScratch);
