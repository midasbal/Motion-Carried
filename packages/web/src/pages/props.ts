import type { AppEnv } from "../data/env.js";
import type { Params } from "../route-match.js";

/** What the app hands every page: the configured environment and the parts of the path. */
export interface PageProps {
  readonly app: AppEnv;
  readonly params: Params;
}
