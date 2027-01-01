import type { DocSection } from "../types.js";

/** One topic's content module: a list of sections, loaded only when its page is opened. */
export interface TopicContent {
  readonly sections: readonly DocSection[];
}

/** The loader of every topic's content, by slug. A test holds this equal to the topic list. */
export const LOADERS: Readonly<Record<string, () => Promise<TopicContent>>> = {
  "what-is-motion-carried": () => import("./what-is-motion-carried.js"),
  "make-a-treasury": () => import("./make-a-treasury.js"),
  "approve-a-payout": () => import("./approve-a-payout.js"),
  "standing-orders": () => import("./standing-orders.js"),
  "books-and-audit-packs": () => import("./books-and-audit-packs.js"),
  verify: () => import("./verify.js"),
  "private-treasuries": () => import("./private-treasuries.js"),
  rent: () => import("./rent.js"),
  safety: () => import("./safety.js"),
  questions: () => import("./questions.js"),
  architecture: () => import("./architecture.js"),
  fingerprint: () => import("./fingerprint.js"),
  contracts: () => import("./contracts.js"),
  "pool-api": () => import("./pool-api.js"),
  "command-line": () => import("./command-line.js"),
  "independent-checker": () => import("./independent-checker.js"),
  "run-it-yourself": () => import("./run-it-yourself.js"),
  "security-model": () => import("./security-model.js"),
  "whats-next": () => import("./whats-next.js"),
};
