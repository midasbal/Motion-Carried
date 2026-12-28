import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// Every page with a wallet button says, where the button is, that no real wallet has ever been used.
// The pages that carry the sentence in their own words (approve, execute) are named.
const OWN_WORDS = new Map([
  ["approve.tsx", /has not been\s+tried with a real extension/],
  ["execute.tsx", /has not been tried with a real one/],
]);

test("every page that offers a wallet button also carries the sentence that no real wallet has been tried", () => {
  const dir = new URL("../../src/pages/", import.meta.url);
  const wallets: string[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".tsx"))) {
    const text = readFileSync(new URL(name, dir), "utf8");
    const hasButton =
      /data-testid="[a-z-]*wallet"|data-testid=\{`[^`]*-wallet`\}|"wallet" as const|"wallet",/.test(
        text,
      ) && /(Varial|varialKit|addWallet)/.test(text);
    if (!hasButton) continue;
    wallets.push(name);
    const own = OWN_WORDS.get(name);
    if (own) assert.match(text, own, `${name} says it in its own words`);
    else assert.match(text, /<WalletCaveat \/>/, `${name} carries the shared sentence`);
  }
  // The pages with a wallet button, so one added later is noticed here.
  assert.deepEqual(wallets.sort(), [
    "access.tsx",
    "approve.tsx",
    "create.tsx",
    "execute.tsx",
    "govern-panel.tsx",
    "lifecycle.tsx",
    "propose.tsx",
  ]);
});
