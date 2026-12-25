import type { Options, Parsed } from "../args.js";
import type { Ctx } from "../context.js";

export interface Command {
  /** One or two words: "verify", "webhook add". */
  readonly name: string;
  readonly summary: string;
  readonly usage: string;
  readonly description?: string;
  readonly positionals: readonly { readonly name: string; readonly help: string }[];
  /** More words than `positionals` lists that the command accepts (a fix number after the address); a word beyond this is refused. */
  readonly maxPositionals?: number;
  readonly options: Options;
  readonly examples: readonly string[];
  /** Returns the exit status. A thrown error is turned into a message and status 1 (usage errors 2). */
  run(args: Parsed, ctx: Ctx): Promise<number>;
}
