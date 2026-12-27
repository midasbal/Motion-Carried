import { type rpc, xdr } from "@stellar/stellar-sdk";

/**
 * What the network lets one transaction use that an execution is checked against: computing,
 * bytes read from and written to the ledger, and bytes of contract events. The simulation does not
 * enforce the event cap, and a transaction budgeted past the others is refused by the network.
 */
export interface ExecutionLimits {
  readonly instructions: number;
  readonly readBytes: number;
  readonly writeBytes: number;
  readonly eventBytes: number;
}

/** Testnet's values when this was written, used only when the network's own cannot be read. */
export const FALLBACK_EXECUTION_LIMITS: ExecutionLimits = {
  instructions: 100_000_000,
  readBytes: 200_000,
  writeBytes: 132_096,
  eventBytes: 16_384,
};

const settingKey = (id: xdr.ConfigSettingId): xdr.LedgerKey =>
  xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: id }));

/**
 * The network's per-transaction limits for an execution, read from its configuration; the fallback
 * values for any part it does not return (or when it cannot be read at all, which is never a reason
 * to stop an execution). `fromNetwork` says which one the numbers are.
 */
export async function readExecutionLimits(
  server: Pick<rpc.Server, "getLedgerEntries">,
  log: (line: string) => void = (line) => console.error(line),
): Promise<{ limits: ExecutionLimits; fromNetwork: boolean }> {
  try {
    const res = await server.getLedgerEntries(
      settingKey(xdr.ConfigSettingId.configSettingContractComputeV0),
      settingKey(xdr.ConfigSettingId.configSettingContractLedgerCostV0),
      settingKey(xdr.ConfigSettingId.configSettingContractEventsV0),
    );
    let instructions: number | undefined;
    let readBytes: number | undefined;
    let writeBytes: number | undefined;
    let eventBytes: number | undefined;
    for (const e of res.entries) {
      if (e.val.type !== "configSetting") continue;
      const s = e.val.configSetting;
      if (s.type === "configSettingContractComputeV0") {
        instructions = Number(s.contractCompute.txMaxInstructions);
      } else if (s.type === "configSettingContractLedgerCostV0") {
        readBytes = Number(s.contractLedgerCost.txMaxDiskReadBytes);
        writeBytes = Number(s.contractLedgerCost.txMaxWriteBytes);
      } else if (s.type === "configSettingContractEventsV0") {
        eventBytes = Number(s.contractEvents.txMaxContractEventsSizeBytes);
      }
    }
    // A value far from what the network has ever had (outside one eighth to eight times the
    // fallback) is not believed: one too big would let a transaction pass the check that the network
    // then refuses, one too small would refuse every batch. The fallback is used for that part, and
    // the line says so.
    const checked = (
      name: keyof ExecutionLimits,
      n: number | undefined,
    ): { value: number; ok: boolean } => {
      const fallback = FALLBACK_EXECUTION_LIMITS[name];
      if (n === undefined || !Number.isSafeInteger(n) || n <= 0)
        return { value: fallback, ok: false };
      if (n < fallback / 8 || n > fallback * 8) {
        log(
          `The network reports ${n} for its ${name} limit, which is outside one eighth to eight times ${fallback}; ${fallback} is used instead.`,
        );
        return { value: fallback, ok: false };
      }
      return { value: n, ok: true };
    };
    const parts = {
      instructions: checked("instructions", instructions),
      readBytes: checked("readBytes", readBytes),
      writeBytes: checked("writeBytes", writeBytes),
      eventBytes: checked("eventBytes", eventBytes),
    };
    return {
      fromNetwork: Object.values(parts).every((p) => p.ok),
      limits: {
        instructions: parts.instructions.value,
        readBytes: parts.readBytes.value,
        writeBytes: parts.writeBytes.value,
        eventBytes: parts.eventBytes.value,
      },
    };
  } catch {
    return { limits: FALLBACK_EXECUTION_LIMITS, fromNetwork: false };
  }
}
