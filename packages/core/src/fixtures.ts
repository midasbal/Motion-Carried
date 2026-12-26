import { readFileSync } from "node:fs";
import { authDigestPreimage } from "./accounts/digest.js";
import type { SmartProposal } from "./accounts/proposal.js";

export * from "./books/pack-fixture.js";

/** Recorded testnet data (public) used by the unit tests. */
export function loadFixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../test-data/${name}`, import.meta.url), "utf8")) as T;
}

interface SmartFixture {
  account: string;
  wasmHash: string;
  verifier?: string;
  call: { contract: string; function: string; args: string[] };
  ruleIds: number[];
  expiryLedger: number;
  accountEntry: string;
  payload: string;
  digest: string;
  preimage?: string;
}

export function proposalFromFixture(name: string): { proposal: SmartProposal; raw: SmartFixture } {
  const raw = loadFixture<SmartFixture>(name);
  const preimage =
    raw.preimage ??
    Buffer.from(
      authDigestPreimage(raw.account, raw.ruleIds, Buffer.from(raw.payload, "hex")).toXDR(),
    ).toString("base64");
  return {
    raw,
    proposal: {
      version: 1,
      network: "testnet",
      account: raw.account,
      wasmHash: raw.wasmHash,
      call: raw.call,
      ruleIds: raw.ruleIds,
      expiryLedger: raw.expiryLedger,
      accountEntry: raw.accountEntry,
      payload: raw.payload,
      digest: raw.digest,
      preimage,
    },
  };
}
