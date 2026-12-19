import { carryOverFrom, memberPlanFrom, readClassicMemberFacts } from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import type { Command } from "./command.js";
import { emit } from "./shared.js";

export const treasuryCarryover: Command = {
  name: "treasury carryover",
  summary:
    "Dry run: what stays and what cannot carry over when a classic multisig account becomes a member of a smart treasury",
  usage: "carried treasury carryover <G address> [--network testnet|mainnet]",
  description:
    "Read only: it signs nothing, needs no key and no pool, on the test network or on mainnet. A classic multisig account can be one signer of a smart treasury (carried treasury create smart --signer-classic G...). Nothing moves when it does: the old account stays exactly as it is and remains the member container. This lists, from the chain, what the new smart treasury does NOT inherit: the account's transaction history, offers, trustlines, data entries, sponsorships, claimable balances, flags, home domain, its sequence-number proposals and its balances, each with how many there are. It also says which of the account's thresholds applies to it as a member (its medium one) and whether its keys can reach it.",
  positionals: [{ name: "address", help: "the classic account (a G address)" }],
  options: {},
  examples: ["carried treasury carryover GABC...", "carried treasury carryover GABC... --json"],
  async run(args, ctx) {
    const address = args.positionals[0];
    if (!address || !StrKey.isValidEd25519PublicKey(address)) {
      throw new UsageError("Give the classic account's G address.");
    }
    const facts = await readClassicMemberFacts(ctx.horizon(), address);
    const report = carryOverFrom(facts);
    const member = memberPlanFrom(facts.info);
    const text = [
      ...report.lines,
      "",
      ...member.lines,
      "",
      ...member.findings.map(
        (f) =>
          `${f.severity === "critical" ? "CRITICAL" : f.severity === "warning" ? "WARNING " : "NOTE    "} ${f.message}`,
      ),
    ].join("\n");
    emit(ctx, text, { network: ctx.network.name, report, member });
    return 0;
  },
};
