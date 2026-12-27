import assert from "node:assert/strict";
import { test } from "node:test";
import { xdr } from "@stellar/stellar-sdk";
import { FALLBACK_EXECUTION_LIMITS, readExecutionLimits } from "./execution-limits.js";

const entry = (setting: xdr.ConfigSettingEntry) => ({
  key: "",
  val: xdr.LedgerEntryData.configSetting(setting),
});

const compute = (tx: number) =>
  entry(
    xdr.ConfigSettingEntry.configSettingContractComputeV0(
      new xdr.ConfigSettingContractComputeV0({
        ledgerMaxInstructions: 500_000_000n,
        txMaxInstructions: BigInt(tx),
        feeRatePerInstructionsIncrement: 25n,
        txMemoryLimit: 41_943_040,
      }),
    ),
  );

const cost = (read: number, write: number) =>
  entry(
    xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
      new xdr.ConfigSettingContractLedgerCostV0({
        ledgerMaxDiskReadEntries: 2000,
        ledgerMaxDiskReadBytes: 400000,
        ledgerMaxWriteLedgerEntries: 2000,
        ledgerMaxWriteBytes: 297000,
        txMaxDiskReadEntries: 200,
        txMaxDiskReadBytes: read,
        txMaxWriteLedgerEntries: 150,
        txMaxWriteBytes: write,
        feeDiskReadLedgerEntry: 781n,
        feeWriteLedgerEntry: 1250n,
        feeDiskRead1Kb: 223n,
        sorobanStateTargetSizeBytes: 7000000000n,
        rentFee1KbSorobanStateSizeLow: -17000n,
        rentFee1KbSorobanStateSizeHigh: 10000n,
        sorobanStateRentFeeGrowthFactor: 5000,
      }),
    ),
  );

const events = (bytes: number) =>
  entry(
    xdr.ConfigSettingEntry.configSettingContractEventsV0(
      new xdr.ConfigSettingContractEventsV0({
        txMaxContractEventsSizeBytes: bytes,
        feeContractEvents1Kb: 10n,
      }),
    ),
  );

test("the execution limits are the network's own when it answers, not the values this was written with", async () => {
  const server = {
    getLedgerEntries: async () => ({
      entries: [compute(300_000_000), cost(250_000, 150_000), events(20_000)],
    }),
  };
  const read = await readExecutionLimits(server as never);
  assert.equal(read.fromNetwork, true);
  assert.deepEqual(read.limits, {
    instructions: 300_000_000,
    readBytes: 250_000,
    writeBytes: 150_000,
    eventBytes: 20_000,
  });
});

test("a network that cannot be read, or leaves a setting out, gives the fallback for it and never stops an execution", async () => {
  const broken = {
    getLedgerEntries: async () => {
      throw new Error("down");
    },
  };
  assert.deepEqual(await readExecutionLimits(broken as never), {
    limits: FALLBACK_EXECUTION_LIMITS,
    fromNetwork: false,
  });
  const partial = { getLedgerEntries: async () => ({ entries: [events(30_000)] }) };
  const read = await readExecutionLimits(partial as never);
  assert.equal(read.fromNetwork, false);
  assert.equal(read.limits.eventBytes, 30_000);
  assert.equal(read.limits.instructions, FALLBACK_EXECUTION_LIMITS.instructions);
});

test("a limit far outside what the network has had is not believed, and the line says which one was replaced", async () => {
  const lines: string[] = [];
  const server = {
    getLedgerEntries: async () => ({
      entries: [compute(100_000_000_000), cost(250_000, 1), events(20_000)],
    }),
  };
  const read = await readExecutionLimits(server as never, (l) => lines.push(l));
  assert.equal(read.fromNetwork, false);
  assert.equal(read.limits.instructions, FALLBACK_EXECUTION_LIMITS.instructions);
  assert.equal(read.limits.writeBytes, FALLBACK_EXECUTION_LIMITS.writeBytes);
  assert.equal(read.limits.readBytes, 250_000, "a value inside the range is kept");
  assert.equal(read.limits.eventBytes, 20_000);
  assert.equal(lines.length, 2);
  assert.match(lines.join("\n"), /instructions limit/);
  assert.match(lines.join("\n"), /writeBytes limit/);
  // The edges: one eighth and eight times the fallback are still believed.
  const edge = {
    getLedgerEntries: async () => ({
      entries: [
        compute(FALLBACK_EXECUTION_LIMITS.instructions * 8),
        cost(FALLBACK_EXECUTION_LIMITS.readBytes / 8, FALLBACK_EXECUTION_LIMITS.writeBytes),
        events(FALLBACK_EXECUTION_LIMITS.eventBytes),
      ],
    }),
  };
  assert.equal((await readExecutionLimits(edge as never, () => {})).fromNetwork, true);
});
