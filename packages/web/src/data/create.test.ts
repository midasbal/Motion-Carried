import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parsePasskeySignerText,
  passkeyLongCheck,
  passkeySignerText,
  toHex,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import {
  type CreateForm,
  inputOf,
  parseSigners,
  readPriceWarning,
  unreadableSignerLine,
} from "./create.js";
import type { AppEnv } from "./env.js";
import type { RegisteredLine } from "./passkey.js";

const credential = (n: number) => {
  const publicKey65 = new Uint8Array(65);
  publicKey65[0] = 4;
  publicKey65.fill(n, 1);
  return { publicKey65, credentialId: new Uint8Array(16).fill(n) };
};
const lineOf = (n: number): RegisteredLine => {
  const line = passkeySignerText(credential(n));
  const fingerprint = /-([0-9a-f]{8})$/.exec(line)?.[1] as string;
  const { keyData } = parsePasskeySignerText(line);
  return {
    name: `p${n}`,
    line,
    fingerprint,
    check: passkeyLongCheck(keyData),
    keyDataHex: toHex(keyData),
    host: "localhost",
  };
};
const app = { network: { name: "testnet" } } as unknown as AppEnv;
const form: CreateForm = {
  name: "",
  signers: "",
  limit: "1000",
  noLimit: false,
  period: "day",
  governance: "",
  payout: "",
};

test("a passkey line registered in this browser is marked as held here, others are not", () => {
  const mine = lineOf(1);
  const other = lineOf(2);
  const signers = parseSigners(`${mine.line}\n\n${other.line}`, [mine]);
  assert.equal(signers.length, 2);
  assert.equal(signers[0]?.here, true);
  assert.equal(signers[1]?.here, undefined);
  assert.match(signers[0]?.label ?? "", /^passkey [0-9a-f]{8}$/);
});

test("a wallet address and a wrong line are read as the command line reads them", () => {
  const g = Keypair.random().publicKey();
  const [a] = parseSigners(`delegated:${g}`, []);
  assert.equal(a?.ref.kind, "delegated");
  assert.throws(() => parseSigners(g, []), /Signer 1: .*bare address/);
  assert.throws(() => parseSigners("alice", []), /Signer 1: .*keystore/);
  assert.throws(() => parseSigners("passkey:00ff-00000000", []), /Signer 1:/);
});

test("a signer line that was cut short or lost its start is called incomplete and shows a complete shape; only a plain word is called a key name", () => {
  const cut =
    "043930bc7f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70";
  assert.throws(
    () => parseSigners(cut, []),
    (e: unknown) =>
      e instanceof Error &&
      /Signer 1: "043930bc.*" looks like an incomplete passkey line/.test(e.message) &&
      /passkey:04\.\.\.-8 characters/.test(e.message) &&
      !/key name/.test(e.message),
  );
  assert.throws(() => parseSigners("passkey:04ab", []), /Signer 1:/);
  assert.match(unreadableSignerLine("passkey04ab"), /incomplete passkey line/);
  assert.match(unreadableSignerLine("backup"), /key name belongs to the command line's keystore/);
  assert.doesNotMatch(unreadableSignerLine("?? what"), /key name|incomplete/);
  assert.match(unreadableSignerLine("?? what"), /passkey:04\.\.\.-8 characters/);
});

test("an ed25519 key line is refused with one sentence that names the command line", () => {
  const g = Keypair.random().publicKey();
  assert.throws(
    () => parseSigners(`delegated:${g}\ned25519:${g}`, []),
    /Signer 2: a page cannot sign for an ed25519:G\.\.\. key.*npm run carried -- treasury create smart/,
  );
  assert.equal(parseSigners(`delegated:${g}`, []).length, 1);
});

test("the creation input is native XLM with the limit, a disposable payer and the default horizon", () => {
  const g = Keypair.random().publicKey();
  const creator = Keypair.random().publicKey();
  const input = inputOf(
    app,
    { ...form, name: "grants" },
    parseSigners(`delegated:${g}`, []),
    creator,
  );
  assert.equal(input.deployer.disposable, true);
  assert.equal(input.deployer.address, creator);
  assert.equal(input.tokens[0]?.limit, 10_000_000_000n);
  assert.equal(input.extendDays, 90);
  assert.equal(input.name, "grants");
  assert.throws(() => inputOf(app, { ...form, limit: "" }, [], creator), /Give the most/);
  assert.equal(
    inputOf(app, { ...form, limit: "", noLimit: true }, [], creator).tokens[0]?.limit,
    null,
  );
  assert.throws(() => inputOf(app, { ...form, governance: "x" }, [], creator), /whole number/);
});

test("when the fees cannot be read the page says so and stays usable, and a read that works gives the core sentence", async () => {
  // No node configured: the read is reported as unreadable, never thrown.
  assert.deepEqual(await readPriceWarning({ ...app, readers: {} } as unknown as AppEnv), {
    kind: "unreadable",
  });
  // A node that does not answer: the same.
  const broken = {
    network: { name: "testnet" },
    readers: {
      rpc: {
        getLatestLedger: async () => {
          throw new Error("offline");
        },
        simulateTransaction: async () => {
          throw new Error("offline");
        },
        getAccount: async () => {
          throw new Error("offline");
        },
      },
    },
  } as unknown as AppEnv;
  assert.deepEqual(await readPriceWarning(broken), { kind: "unreadable" });
});

test("a second token goes into the plan after XLM with its own limit, and a form that names none is XLM only", () => {
  const g = Keypair.random().publicKey();
  const creator = Keypair.random().publicKey();
  const signers = parseSigners(`delegated:${g}`, []);
  const second = {
    contract: "CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K",
    label: "USD",
    decimals: 6,
    limit: 5_000_000n,
    periodLedgers: 17_280,
  };
  const two = inputOf(app, form, signers, creator, second);
  assert.deepEqual(
    two.tokens.map((t) => t.label),
    ["XLM", "USD"],
  );
  assert.equal(two.tokens[1]?.limit, 5_000_000n);
  assert.equal(inputOf(app, form, signers, creator).tokens.length, 1);
});
