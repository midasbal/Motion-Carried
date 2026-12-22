import { Address, Contract, type rpc } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";

/** Wasm hash (lowercase hex) of the code each contract address runs, as read from the chain. */
export type WasmHashes = Readonly<Record<string, string>>;

const key = (address: string): string => address.trim().toUpperCase();

/** Per node: addresses already read and when. Wasm hashes only change by an upgrade, so a short memory is enough. */
const memory = new WeakMap<rpc.Server, Map<string, { hash: string; at: number }>>();
const MEMORY_MS = 10 * 60 * 1000;

/**
 * The wasm hash of each address, read in one request and remembered per node for ten minutes (the
 * decode and the health check can use the memory). An enforcement that must see the code as it is
 * right now asks with `fresh`, which skips the memory. An address that is not a wasm contract,
 * does not exist or cannot be read is left out of the answer.
 */
export async function readWasmHashes(
  server: rpc.Server,
  addresses: readonly string[],
  options: { readonly fresh?: boolean } = {},
): Promise<WasmHashes> {
  const mem = memory.get(server) ?? new Map<string, { hash: string; at: number }>();
  memory.set(server, mem);
  const now = Date.now();
  const out: Record<string, string> = {};
  const missing: string[] = [];
  for (const address of new Set(addresses.map((a) => a.trim()))) {
    const hit = options.fresh ? undefined : mem.get(key(address));
    if (hit && now - hit.at < MEMORY_MS) out[address] = hit.hash;
    else missing.push(address);
  }
  const valid = missing.filter((a) => {
    try {
      new Address(a);
      return true;
    } catch {
      return false;
    }
  });
  for (let i = 0; i < valid.length; i += 50) {
    const chunk = valid.slice(i, i + 50);
    const res = await server.getLedgerEntries(...chunk.map((a) => new Contract(a).getFootprint()));
    for (const entry of res.entries) {
      const data = entry.val.type === "contractData" ? entry.val.contractData : undefined;
      if (data?.val.type !== "scvContractInstance") continue;
      const exec = data.val.instance.executable;
      if (exec.type !== "contractExecutableWasm") continue;
      const address = Address.fromScAddress(data.contract).toString();
      const hash = toHex(exec.wasmHash.value);
      mem.set(key(address), { hash, at: now });
      const asked = chunk.find((a) => key(a) === key(address));
      if (asked !== undefined) out[asked] = hash;
    }
  }
  return out;
}
