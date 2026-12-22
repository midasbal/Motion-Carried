import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BATCH_WASM_HASHES,
  deployContract,
  fetchContractWasmHash,
  isKnownBatchWasm,
  lookupWasm,
  PINNED_TESTNET_CONTRACTS,
  STANDING_ORDER_WASM_HASH,
  standingOrderPolicy,
  uploadWasm,
} from "@motion-carried/core";
import {
  buildWasm,
  loadWasm,
  probe,
  readRecord,
  rebuildSkip,
  sourceStampOf,
  wasmFile,
} from "./digest-wasm.js";
import { contractsDir, repoPath } from "./repo.js";
import { explorer, finish, funded, network, Skip, server, step } from "./support.js";
import { probeToolchain, readRecorded, toolchainSkip } from "./toolchain.js";
import { skipForTooling } from "./tooling.js";

/**
 * The contract that ships in this repository is the contract the product trusts: the file in
 * contracts/artifacts has the hash the registry pins, a copy deployed on the test network reports
 * that same hash from the chain, and a fresh build from source reproduces the file byte for byte
 * when this machine has the toolchain that built it (recorded next to the file). The test-only fee
 * token is never one the registry trusts.
 */
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const batchFile = repoPath("contracts", "artifacts", "motion_carried_batch.wasm");
const recordFile = repoPath("contracts", "artifacts", "motion_carried_batch.toolchain.json");
const feeFile = repoPath("contracts", "test-artifacts", "motion_carried_test_token_fee.wasm");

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
    const file = sha256(readFileSync(batchFile));
    if (onChain !== file || !BATCH_WASM_HASHES.includes(onChain))
      throw new Error(`the chain reports ${onChain}, the file is ${file}, which must be pinned`);
    return `contract ${dep.contract} runs wasm ${onChain}, pinned; ${explorer(dep.outcome.hash)}`;
  },
);

await step(
  "a fresh build from source reproduces the shipped file byte for byte, on the toolchain that built it",
  async () => {
    const recorded = readRecorded(recordFile);
    if (!existsSync(repoPath("contracts", "Cargo.toml")))
      throw new Skip("the contracts' source is not here, so the build was not reproduced");
    const why = toolchainSkip(recorded, probeToolchain());
    if (why) skipForTooling(why);
    const build = spawnSync("stellar", ["contract", "build", "--package", "motion-carried-batch"], {
      cwd: contractsDir,
      encoding: "utf8",
    });
    if (build.status !== 0) throw new Error(`the build failed: ${build.stderr.slice(0, 300)}`);
    const fresh = sha256(
      readFileSync(
        repoPath("contracts", "target", "wasm32v1-none", "release", "motion_carried_batch.wasm"),
      ),
    );
    const shipped = sha256(readFileSync(batchFile));
    if (fresh !== shipped)
      throw new Error(`a fresh build gives ${fresh}, the shipped file is ${shipped}`);
    const t = recorded.builtWith;
    return `with rustc ${t.rustc} and stellar ${t.stellar}, a fresh build gives ${fresh}, the same as the shipped file and the pinned hash`;
  },
);

await step(
  "the standing order policy file in the repository has exactly the pinned code hash",
  async () => {
    const bytes = readFileSync(
      repoPath("contracts", "artifacts", "motion_carried_standing_order.wasm"),
    );
    const hash = sha256(bytes);
    if (hash !== STANDING_ORDER_WASM_HASH)
      throw new Error(`the file hashes to ${hash}, the product pins ${STANDING_ORDER_WASM_HASH}`);
    return `sha256 ${hash}, ${bytes.length} bytes, equals the pinned hash`;
  },
);

await step(
  "the pinned standing order policy address, read from the test network, runs the pinned code",
  async () => {
    const policy = standingOrderPolicy(network);
    if (policy === undefined)
      throw new Error("no standing order policy address is pinned for the test network");
    const onChain = await fetchContractWasmHash(server, policy);
    if (onChain !== STANDING_ORDER_WASM_HASH)
      throw new Error(
        `the chain says ${policy} runs ${onChain}, the product pins ${STANDING_ORDER_WASM_HASH}`,
      );
    return `contract ${policy} runs code ${onChain}, the pinned build`;
  },
);

await step("the test-only fee token is not a contract the registry trusts", async () => {
  const hash = sha256(readFileSync(feeFile));
  if (isKnownBatchWasm(hash))
    throw new Error("the test token's hash is pinned as a batch contract");
  if (lookupWasm(hash) !== undefined || PINNED_TESTNET_CONTRACTS.some((c) => c.wasmHash === hash))
    throw new Error("the test token's hash is trusted by the registry");
  return `its hash ${hash.slice(0, 16)}... is not pinned; it is labelled test only in its source and only the live checks deploy it`;
});

await step(
  "the independent checker the web app loads is the recorded file: its hash, no imports, the source's own stamp, and the digest of a recorded proposal",
  async () => {
    const bytes = readFileSync(wasmFile);
    const record = readRecord();
    if (sha256(bytes) !== record.sha256)
      throw new Error(`the file hashes to ${sha256(bytes)}, the record says ${record.sha256}`);
    if (sourceStampOf() !== record.sourceStamp)
      throw new Error(
        "the checker's source is not the source the file was built from: run npm run digest:wasm",
      );
    const { imports, ask } = await loadWasm(bytes);
    if (imports.length > 0) throw new Error(`the file imports ${imports.join(", ")}`);
    if (ask("version") !== record.sourceStamp)
      throw new Error("the file's own version is not the recorded source stamp");
    // A recorded proposal: its signature payload and the digest the account's signers approve.
    const digest = ask(
      "digest CANE2KKRBAG3B7GDOXKTZ7NQLQWFQWXRTKS7FRXGZ63Z6GNXI2XKEP63 0 f710d1b8de705fe5942903125dcb93a9068861f5ef7c2dba17bf1e8c93d6ed8b",
    );
    if (digest !== "55cb7cf71898a3f997c36dcaf8558c4c15ab82f2245de21ec3fee4657c174a30")
      throw new Error(`the digest of the recorded proposal is ${digest}`);
    if (!ask("nonsense").startsWith("error: "))
      throw new Error("a request it cannot read was not refused");
    return `${bytes.length} bytes, sha256 ${record.sha256}, no imports, stamp ${record.sourceStamp.slice(0, 16)}..., the recorded digest 55cb7cf7...`;
  },
);

await step(
  "a fresh build of the independent checker reproduces the shipped WebAssembly file byte for byte, on the compiler that built it",
  async () => {
    const record = readRecord();
    if (!existsSync(repoPath("contracts", "Cargo.toml")))
      throw new Skip("the contracts' source is not here, so the build was not reproduced");
    const why = rebuildSkip(record, probe());
    if (why) skipForTooling(why);
    const scratch = mkdtempSync(join(tmpdir(), "carried-digest-wasm-"));
    try {
      const fresh = sha256(buildWasm(scratch));
      const shipped = sha256(readFileSync(wasmFile));
      if (fresh !== shipped || fresh !== record.sha256)
        throw new Error(
          `a fresh build gives ${fresh}, the shipped file is ${shipped}, the record says ${record.sha256}`,
        );
      return `with rustc ${record.builtWith.rustc}, a fresh build gives ${fresh}, the shipped file and the recorded hash`;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);

finish("Contract artifacts");
