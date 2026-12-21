import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import type { NetworkName } from "../network.js";
import { type PasskeySigner, passkeysOfRules } from "../proposals/signing.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import type { TreasuryState } from "./membership.js";
import {
  proofFromAssertion,
  type ReadAccessAction,
  readAccessMessage,
  readTokenTarget,
  sep53Hash,
} from "./proof.js";
import {
  type ActionProof,
  type GKeyActionProof,
  READ_TOKEN_MAX_SECONDS,
  type ReadAccessChange,
  type ReadTokenIssueRequest,
  type ReadTokenKind,
} from "./wire.js";

/**
 * The signed actions on a treasury's private reads: turn them on or off, issue a read token,
 * revoke one. A request is the text a signer signs, what it names and when it was made; the
 * signer (a key in a program, a wallet, a passkey) proves it, and the body for the pool is made
 * from the request and the proof.
 */

interface Made {
  /** The text the signer signs: it names the action, what it is for, the network, the treasury and the time. */
  readonly message: string;
  /** What the action is for: none, the kind and life of a token, or a token's id. */
  readonly target: string;
  /** Unix seconds when the proof is made; the pool refuses a proof far from its own clock and accepts each once. */
  readonly at: number;
}

export type ReadAccessRequest =
  | (Made & { readonly action: "on" | "off" | "revoke" })
  | (Made & {
      readonly action: "issue";
      readonly kind: ReadTokenKind;
      readonly lifetimeSeconds: number;
    });

export type IssueRequest = Extract<ReadAccessRequest, { action: "issue" }>;

interface Where {
  readonly network: NetworkName;
  readonly treasury: string;
  /** Unix seconds now. */
  readonly now: number;
}

const TOKEN_ID = /^[0-9a-f]{16}$/;

export function readAccessRequest(action: "on" | "off", where: Where): ReadAccessRequest;
export function readAccessRequest(
  action: "issue",
  where: Where & { readonly kind: ReadTokenKind; readonly lifetimeSeconds: number },
): IssueRequest;
export function readAccessRequest(
  action: "revoke",
  where: Where & { readonly tokenId: string },
): ReadAccessRequest;
export function readAccessRequest(
  action: ReadAccessAction,
  where: Where & {
    readonly kind?: ReadTokenKind;
    readonly lifetimeSeconds?: number;
    readonly tokenId?: string;
  },
): ReadAccessRequest {
  const made = (target: string): Made => ({
    target,
    at: where.now,
    message: readAccessMessage(action, { ...where, target, at: where.now }),
  });
  if (action === "issue") {
    const { kind, lifetimeSeconds } = where;
    if (kind === undefined || lifetimeSeconds === undefined) {
      throw new Error("A read token needs its kind and how long it lives.");
    }
    if (
      !Number.isInteger(lifetimeSeconds) ||
      lifetimeSeconds < 1 ||
      lifetimeSeconds > READ_TOKEN_MAX_SECONDS
    ) {
      throw new Error(
        `A read token lives a whole number of seconds, at most ${READ_TOKEN_MAX_SECONDS / 86400} days.`,
      );
    }
    return { action, kind, lifetimeSeconds, ...made(readTokenTarget(kind, lifetimeSeconds)) };
  }
  if (action === "revoke") {
    if (where.tokenId === undefined || !TOKEN_ID.test(where.tokenId)) {
      throw new Error("A token id is 16 hex characters, as the list of read tokens shows it.");
    }
    return { action, ...made(where.tokenId) };
  }
  return { action, ...made("none") };
}

/** The body the pool takes, from the request and the signer's proof. */
export function readAccessBody(request: IssueRequest, proof: ActionProof): ReadTokenIssueRequest;
export function readAccessBody(request: ReadAccessRequest, proof: ActionProof): ReadAccessChange;
export function readAccessBody(
  request: ReadAccessRequest,
  proof: ActionProof,
): ReadAccessChange | ReadTokenIssueRequest {
  return request.action === "issue"
    ? { at: request.at, proof, kind: request.kind, lifetimeSeconds: request.lifetimeSeconds }
    : { at: request.at, proof };
}

/**
 * The body from a wallet's message signature (SEP-53, raw 64 bytes) of a G key. The signature is
 * checked against the key and the request's text here, so a wallet that signed something else is
 * caught before the pool is asked.
 */
export function readAccessBodyFromGKey(
  request: ReadAccessRequest,
  publicKey: string,
  signature: Uint8Array,
): ReadAccessChange | ReadTokenIssueRequest {
  let valid = false;
  try {
    valid = Keypair.fromPublicKey(publicKey).verify(sep53Hash(request.message), signature as never);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new Error(
      "The signature does not match the message that was to be signed. Sign the text exactly as shown, with the key of the address named.",
    );
  }
  const proof: GKeyActionProof = { publicKey, signature: toHex(signature) };
  return readAccessBody(request, proof);
}

/**
 * The body from a passkey's answer. The browser was asked for an assertion over
 * `messageChallenge(request.message)`; the answer is checked here to be for this message and to
 * verify (`proofFromAssertion`).
 */
export async function readAccessBodyFromPasskey(
  request: ReadAccessRequest,
  credential: Pick<PasskeySigner, "publicKey65" | "credentialId" | "verifier">,
  response: Parameters<typeof proofFromAssertion>[3],
  expect?: Parameters<typeof proofFromAssertion>[4],
): Promise<ReadAccessChange | ReadTokenIssueRequest> {
  return readAccessBody(
    request,
    await proofFromAssertion(request.message, credential, credential.verifier, response, expect),
  );
}

/** A signer of the treasury that can prove a message: a G key (in a wallet or held) or a passkey. */
export type MessageSigner =
  | { readonly kind: "g-key"; readonly address: string }
  | { readonly kind: "passkey"; readonly passkey: PasskeySigner };

/**
 * Which of the treasury's signers can sign a message as proof, as the pool counts them: a classic
 * key with weight, and for a smart treasury the signers of a rule that has not ended: a delegated G
 * key, a raw key of the pinned Ed25519 verifier (it signs as the G address of the same key), and a
 * passkey of the pinned WebAuthn verifier. A signer that cannot sign a message (a contract account)
 * is left out.
 */
export function messageSignersOf(state: TreasuryState): MessageSigner[] {
  if (!("ledger" in state)) {
    return state.account.signers
      .filter((s) => s.weight > 0 && s.type === "ed25519_public_key")
      .map((s) => ({ kind: "g-key" as const, address: s.key }));
  }
  const live = state.rules.filter((r) => r.validUntil === null || r.validUntil >= state.ledger);
  const keys = new Set<string>();
  for (const rule of live) {
    for (const s of rule.signers) {
      if (s.kind === "delegated" && StrKey.isValidEd25519PublicKey(s.address)) keys.add(s.address);
      if (
        s.kind === "external" &&
        s.verifier === TESTNET_CONTRACTS.ed25519Verifier &&
        s.keyData.length === 32
      ) {
        keys.add(StrKey.encodeEd25519PublicKey(s.keyData as never));
      }
    }
  }
  return [
    ...[...keys].map((address) => ({ kind: "g-key" as const, address })),
    ...passkeysOfRules(live).map((passkey) => ({ kind: "passkey" as const, passkey })),
  ];
}
