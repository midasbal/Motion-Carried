import {
  type ChainReaders,
  createClassicProposal,
  type Proposal,
  TESTNET,
  webSettings,
} from "@motion-carried/core";
import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { type AppEnv, makeAppEnv } from "./env.js";
import { browserSentNotes } from "./sent-notes.js";
import { type KeyValueStore, TokenStore } from "./tokens.js";

/** A storage that lives in memory, as a test double for the browser's. */
export function memoryStore(): KeyValueStore {
  const items = new Map<string, string>();
  return {
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, v),
    removeItem: (k) => void items.delete(k),
  };
}

export interface Call {
  readonly path: string;
  readonly authorization: string | undefined;
}

/** A pool that answers each path with a canned JSON body (status 200 unless the answer says otherwise), and remembers what it was asked. */
export function fakePool(answers: Record<string, unknown | { status: number; body: unknown }>): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = String(input).replace("https://pool.test", "");
    calls.push({ path, authorization: (init?.headers as Record<string, string>)?.authorization });
    const key = Object.keys(answers).find((k) => path.startsWith(k));
    const answer = key === undefined ? undefined : answers[key];
    const shaped = answer as { status?: number; body?: unknown } | undefined;
    const status = typeof shaped?.status === "number" ? shaped.status : 200;
    const body = typeof shaped?.status === "number" ? shaped.body : answer;
    return new Response(
      JSON.stringify(body ?? { error: { code: "not_found", message: "nothing" } }),
      {
        status: key === undefined ? 404 : status,
        headers: { "content-type": "application/json" },
      },
    );
  };
  return { fetch: fetcher as typeof fetch, calls };
}

export const POOL_ERROR = (code: string, message: string) => ({
  status: code === "not_found" ? 404 : 400,
  body: { error: { code, message } },
});

/** An app on the test network with a pool at https://pool.test, tokens in memory and the clock at 1000. */
export function testApp(
  pool: ReturnType<typeof fakePool>,
  readers?: ChainReaders,
  env: Record<string, string> = {},
  origin?: string,
  sites?: readonly string[],
): AppEnv {
  const tokens = new TokenStore(memoryStore(), memoryStore());
  const app = makeAppEnv(webSettings({ VITE_POOL_URL: "https://pool.test", ...env }), tokens, {
    notes: browserSentNotes(memoryStore()),
    fetch: pool.fetch,
    now: () => 1000,
    ...(origin ? { origin } : {}),
    ...(sites ? { sites } : {}),
  });
  return readers ? { ...app, readers } : app;
}

/** A Horizon that has no transaction and no account, as the real one answers for an unknown hash. */
export const emptyHorizon = {
  transactions: () => ({
    transaction: () => ({
      call: async () => {
        throw Object.assign(new Error("Not Found"), { response: { status: 404 } });
      },
    }),
  }),
} as unknown as ChainReaders["horizon"];

export const TOKEN = `mcr_${"1".repeat(16)}_${"a".repeat(64)}`;
export const FEED_TOKEN = `mcf_${"1".repeat(16)}_${"a".repeat(64)}`;
export const ACCOUNT = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
export const ID = "ab".repeat(32);

/** A classic treasury with two signers, its open payout of 5 XLM to a fresh address, and a Horizon that knows the account. */
export function classicTreasury(): {
  readonly treasury: Keypair;
  readonly signers: readonly Keypair[];
  readonly payee: string;
  readonly proposal: Proposal;
  readonly horizon: ChainReaders["horizon"];
} {
  const treasury = Keypair.random();
  const signers = [Keypair.random(), Keypair.random()];
  const payee = Keypair.random().publicKey();
  const proposal = createClassicProposal({
    account: treasury.publicKey(),
    creator: signers[0]?.publicKey() as string,
    accountSequence: "100",
    groups: [[Operation.payment({ destination: payee, asset: Asset.native(), amount: "5" })]],
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: 1000,
  });
  const horizon = {
    loadAccount: async () => ({
      accountId: () => treasury.publicKey(),
      sequenceNumber: () => "100",
      signers: signers.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
      thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 2 },
    }),
  } as unknown as ChainReaders["horizon"];
  return { treasury, signers, payee, proposal, horizon };
}
