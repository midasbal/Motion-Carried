import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BATCH_WASM_HASHES,
  deployContract,
  fetchContractWasmHash,
  isKnownBatchWasm,
  uploadWasm,
} from "@motion-carried/core";
import { explorer, finish, funded, network, Skip, server, step } from "./support.js";

/**
 * The contract that ships in this repository is the contract the product trusts: the file in
 * contracts/artifacts has the hash the registry pins, a copy deployed on the test network reports
 * that same hash from the chain, and a fresh build from source (when a Rust toolchain is here)
 * reproduces the file byte for byte. The test-only fee token is never one the registry trusts.
 */
const repo = join(new URL(".", import.meta.url).pathname, "..", "..", "..");
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const batchFile = join(repo, "contracts", "artifacts", "motion_carried_batch.wasm");
const feeFile = join(repo, "contracts", "test-artifacts", "motion_carried_test_token_fee.wasm");

await step(
  "the batch contract file in the repository has exactly the wasm hash the registry pins",
  async () => {
    const hash = sha256(readFileSync(batchFile));
    if (!BATCH_WASM_HASHES.includes(hash))
      throw new Error(
        `the file hashes to ${hash}, the registry pins ${BATCH_WASM_HASHES.join(", ")}`,
      );
    return `sha256 ${hash} equals the pinned hash`;
  },
);

await step(
  "deployed on the test network, that file reports the pinned hash from the chain itself",
  async () => {
    const funder = await funded("small");
    const up = await uploadWasm(server, network, funder, readFileSync(batchFile));
    const dep = await deployContract(server, network, funder, up.wasmHash);
    const onChain = await fetchContractWasmHash(server, dep.contract);
    if (!isKnownBatchWasm(onChain))
      throw new Error(`the chain reports ${onChain}, which the registry does not pin`);
    return `contract ${dep.contract} runs wasm ${onChain}, pinned; ${explorer(dep.outcome.hash)}`;
  },
);

await step(
  "a fresh build from source reproduces the shipped file byte for byte (when a Rust toolchain is here)",
  async () => {
    const have = spawnSync("stellar", ["--version"], { encoding: "utf8" });
    const cargo = spawnSync("cargo", ["--version"], { encoding: "utf8" });
    if (
      have.status !== 0 ||
      cargo.status !== 0 ||
      !existsSync(join(repo, "contracts", "Cargo.toml"))
    ) {
      throw new Skip(
        "this machine has no cargo and stellar CLI, so the build was not reproduced here (run it where they exist)",
      );
    }
    const build = spawnSync("stellar", ["contract", "build", "--package", "motion-carried-batch"], {
      cwd: join(repo, "contracts"),
      encoding: "utf8",
    });
    if (build.status !== 0) throw new Error(`the build failed: ${build.stderr.slice(0, 300)}`);
    const fresh = sha256(
      readFileSync(
        join(repo, "contracts", "target", "wasm32v1-none", "release", "motion_carried_batch.wasm"),
      ),
    );
    const shipped = sha256(readFileSync(batchFile));
    if (fresh !== shipped)
      throw new Error(`a fresh build gives ${fresh}, the shipped file is ${shipped}`);
    return `a fresh build gives ${fresh}, the same as the shipped file and the pinned hash`;
  },
);

await step("the test-only fee token is not a contract the registry trusts", async () => {
  const hash = sha256(readFileSync(feeFile));
  if (isKnownBatchWasm(hash))
    throw new Error("the test token's hash is pinned as a batch contract");
  return `its hash ${hash.slice(0, 16)}... is not pinned; it is labelled test only in its source and only the live checks deploy it`;
});

finish("Contract artifacts");
