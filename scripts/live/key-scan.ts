import { Keypair } from "@stellar/stellar-sdk";
import type { Tab } from "./browser.js";

/**
 * A page that makes a paying key (a creation, an order's Send button, an execution) must keep it in
 * memory for that one action. This finds the keys the page made in a tab, as the 32-byte seeds it
 * asked the browser to generate whose public key the faucet was then asked to fund, and fails if the
 * secret seed (as an S key, in hex or in base64) is held by local storage, session storage or
 * IndexedDB, or is carried by any request the page sent.
 */

const FAUCET_ADDRESS = /[?&]addr=(G[A-Z2-7]{55})/;

const formsOf = (seed: Buffer, secret: string): string[] => [
  secret,
  seed.toString("hex"),
  seed.toString("base64"),
  seed.toString("base64url"),
];

/** The paying keys the tab made and funded, by seed. */
export async function fundedKeysOf(tab: Tab): Promise<{ address: string; seed: Buffer }[]> {
  const asked = new Set<string>();
  for (const r of tab.requests) {
    const m = FAUCET_ADDRESS.exec(r.url);
    if (m?.[1]) asked.add(m[1]);
  }
  const found: { address: string; seed: Buffer }[] = [];
  for (const bytes of await tab.random32()) {
    const seed = Buffer.from(bytes);
    const address = Keypair.fromRawEd25519Seed(seed).publicKey();
    if (asked.has(address)) found.push({ address, seed });
  }
  return found;
}

/**
 * Fail unless the tab made `expected` paying keys and none of them is stored or sent. Returns a
 * sentence for the claim's detail.
 */
export async function assertPayingKeysNotStored(tab: Tab, expected: number): Promise<string> {
  const keys = await fundedKeysOf(tab);
  if (keys.length < expected) {
    throw new Error(
      `the page made ${keys.length} funded paying keys, ${expected} expected: the check has nothing to look for`,
    );
  }
  const storage = await tab.storageDump();
  const sent = tab.requests.map((r) => `${r.url}\n${r.body}`).join("\n");
  for (const k of keys) {
    const secret = Keypair.fromRawEd25519Seed(k.seed).secret();
    for (const form of formsOf(k.seed, secret)) {
      if (storage.includes(form))
        throw new Error(`a paying key (${k.address}) is held in browser storage`);
      if (sent.includes(form))
        throw new Error(`a paying key (${k.address}) was carried by a request`);
    }
  }
  return `${keys.length} paying key${keys.length === 1 ? "" : "s"} checked against local storage, session storage, IndexedDB and ${tab.requests.length} requests: none is held or sent`;
}

/** The number of requests to the faucet the tab has made. */
export const faucetRequests = (tab: Tab): number =>
  tab.requests.filter((r) => FAUCET_ADDRESS.test(r.url)).length;
