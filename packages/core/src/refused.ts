/**
 * A transaction was not built or sent because the chain or the proposal said no. `message` is
 * the plain sentence for a person; `detail` is the raw reason for a log.
 */
export class ExecutionRefused extends Error {
  readonly detail: string;
  constructor(message: string, detail: string) {
    super(message);
    this.name = "ExecutionRefused";
    this.detail = detail;
  }
}

/**
 * A read could not be made as asked: the treasury is of a kind this network cannot show, the pool
 * keeps nothing for it, or a reader that was needed was not given. `message` is the plain sentence
 * for a person; a program that takes arguments from a person (the CLI) shows it as a usage error.
 */
export class ReadRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadRefused";
  }
}

/**
 * What a person typed or chose cannot be turned into a request: an unknown rule, a threshold with
 * no number, a time that is not a time. `message` is the plain sentence; a program that takes
 * arguments from a person (the CLI) shows it as a usage error, a page shows it beside the field.
 */
export class InputRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputRefused";
  }
}
