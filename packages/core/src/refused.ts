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
