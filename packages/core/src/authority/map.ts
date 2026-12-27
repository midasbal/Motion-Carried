import type { ClassicAccountInfo } from "../classic/threshold.js";
import { classicAuthorityMap } from "./classic.js";
import { type SmartAuthorityInput, smartAuthorityMap } from "./smart.js";
import type { AuthorityMap } from "./types.js";

/** What the map and the drill read: an account as the CLI has read it. Nothing here touches a network. */
export type AuthorityInput =
  | {
      readonly kind: "classic";
      readonly account: ClassicAccountInfo;
      /** How a key is written on screen (the address by default). */
      readonly labelOf?: (key: string) => string;
    }
  | ({ readonly kind: "smart" } & SmartAuthorityInput);

/** Who can do what on a treasury, from the rules and signers the chain reports. */
export function buildAuthorityMap(input: AuthorityInput): AuthorityMap {
  return input.kind === "classic"
    ? classicAuthorityMap(input.account, input.labelOf)
    : smartAuthorityMap(input);
}

/** What the map and the drill cannot know, in plain sentences for a CLI to print under them. */
export const AUTHORITY_LIMITS: readonly string[] = [
  "The map reads what the chain says about who can sign. It cannot know who holds which key.",
  "One person holding two keys is flagged only where the same key stands for two slots of a rule (an Ed25519 key and a delegated account with the same address). Two unrelated keys held by one person are not seen.",
  "A delegated signer is another account. How that account itself approves or recovers is not inspected.",
  "A policy this product does not know is shown as unknown. Its signers are never counted, and what it could grant is marked incomplete.",
  "A rule scoped to a contract covers every function of it: the account's rules do not restrict function names. Only a spending limit on the rule narrows that: it lets through nothing but a transfer inside the limit.",
  "A drill is arithmetic on the rules and weights as they stand now. Its draft is a dry run of the govern planner: nothing is signed, proposed or sent.",
];
