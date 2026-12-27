// Finishing a handover: the one governance proposal that removes the bootstrap rule 0 under the
// treasury's own governance rule. The command line's `govern remove-rule` and the web page's
// finishing step both plan it here, so what a signer reads and approves is the same. Nothing here
// signs or posts.
import type { Horizon, rpc } from "@stellar/stellar-sdk";
import {
  GovernRefused,
  planSmartGovernance,
  readRuleStructs,
  type SmartGovernPlan,
  smartGovernCalls,
  structRulesOf,
} from "../govern/smart.js";
import { smartPlanText } from "../govern/smart-text.js";
import type { NetworkConfig } from "../network.js";
import { planToken } from "../plan-token.js";
import type { PoolClient } from "../pool/client.js";
import { openProposalsOrWhy } from "../pool/open-proposals.js";
import { createSmartProposal } from "../proposals/create.js";
import type { Proposal } from "../proposals/model.js";
import { NATIVE_UNITS } from "../proposals/screen.js";
import { readSmartState } from "../proposals/state.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { liveLintContext } from "./pins.js";
import { type SignerNames, signerLabel } from "./signer-label.js";
import type { SignerRef } from "./signers.js";
import { TESTNET_POLICIES } from "./template.js";

export interface BootstrapRemoval {
  readonly plan: SmartGovernPlan;
  readonly proposal: Proposal;
  /** What a signer reads before approving: the change in plain words. */
  readonly text: string;
  /** A short code of the change itself, the same each time it is planned for the same state. */
  readonly changeId: string;
}

/**
 * Plan and draft the proposal that removes rule 0 from a treasury that still has its bootstrap rule,
 * recorded as drafted by `creator` (a G address or a passkey proposer id). Throws `GovernRefused`
 * (a sentence) when the governance rule could not authorize it, so nothing is posted that would fail.
 */
export async function draftBootstrapRemoval(
  server: rpc.Server,
  network: NetworkConfig,
  horizon: Horizon.Server,
  input: {
    readonly account: string;
    readonly creator: string;
    readonly now: number;
    /** The names this screen knows signers by (a browser's remembered passkeys, a keystore). */
    readonly names?: SignerNames;
    /** The pool, to read the treasury's open proposals for the impact section; without it they are not read. */
    readonly client?: () => PoolClient;
    readonly surface?: "command-line" | "web";
  },
): Promise<BootstrapRemoval> {
  const state = await readSmartState(
    server,
    network,
    input.account,
    TESTNET_READ_SOURCE,
    TESTNET_POLICIES,
    { units: NATIVE_UNITS, horizon },
  );
  if (!state.rules.some((r) => r.id === 0)) {
    throw new GovernRefused(["This treasury has no rule 0: there is nothing to remove."]);
  }
  const lint = await liveLintContext(server, input.account, state.rules);
  const label = (s: SignerRef): string => signerLabel(s, input.names ?? {});
  const open = input.client ? await openProposalsOrWhy(input.client(), input.account) : undefined;
  const plan = planSmartGovernance(
    {
      account: input.account,
      state,
      ops: [{ kind: "remove-rule", ruleId: 0 }],
      ...(open?.proposals ? { proposals: open.proposals } : {}),
      ...(open?.unavailable ? { proposalsUnavailable: open.unavailable } : {}),
      ...(open?.cut ? { proposalsCut: true } : {}),
      batchContracts: lint.batchContracts ?? [],
      units: NATIVE_UNITS,
    },
    label,
  );
  const structs = await readRuleStructs(
    server,
    network,
    input.account,
    TESTNET_READ_SOURCE,
    structRulesOf(plan),
  );
  const { calls, ruleIds } = smartGovernCalls(plan, structs);
  const proposal = await createSmartProposal(server, network, {
    account: input.account,
    creator: input.creator,
    sourceAccount: TESTNET_READ_SOURCE,
    calls,
    ruleIds,
    now: input.now,
    directory: TESTNET_POLICIES,
    units: NATIVE_UNITS,
    label: "remove rule 0 (the bootstrap rule)",
  });
  const text = smartPlanText(plan, {
    label,
    units: NATIVE_UNITS,
    ledger: state.ledger,
    ...(input.surface ? { surface: input.surface } : {}),
  }).join("\n");
  const changeId = planToken(
    JSON.stringify({ a: plan.account, v: plan.via, s: plan.steps.map((s) => s.summary) }),
    12,
  );
  return { plan, proposal, text, changeId };
}
