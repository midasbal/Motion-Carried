import {
  fromBase64,
  fromHex,
  type MessageSigner,
  messageSignersOf,
  NATIVE_UNITS,
  type PasskeySigner,
  plain,
  poolKey,
  READ_TOKEN_DEFAULT_SECONDS,
  READ_TOKEN_MAX_SECONDS,
  type ReadAccessChange,
  type ReadAccessRequest,
  type ReadTokenInfo,
  type ReadTokenIssueRequest,
  readAccessBodyFromGKey,
  readAccessBodyFromPasskey,
  readAccessRequest,
  readClassicState,
  readSmartState,
  recognise,
  type StoredReadToken,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  type TreasuryState,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import type { PasskeyKit, WalletKit } from "./signers.js";
import { passkeyHostSentence, signingRefusal } from "./signing.js";
import { failureText, short, utcDay } from "./text.js";

const DAY = 86400;

/** The days a read token lives when none is asked for. */
export const DEFAULT_DAYS = READ_TOKEN_DEFAULT_SECONDS / DAY;
const MAX_DAYS = READ_TOKEN_MAX_SECONDS / DAY;

/** A token the pool lists: never its secret, only what the pool knows of it. */
export interface ListedToken {
  readonly id: string;
  readonly kind: string;
  readonly issuer: string;
  readonly status: string;
}

/** The treasury a signer proves for: who can sign here, and the tokens the pool lists when this browser holds one. */
export interface AccessTarget {
  readonly treasury: string;
  readonly signers: readonly MessageSigner[];
  /** Absent when no token for this treasury is held: the pool lists them only to a holder. */
  readonly tokens?: readonly ListedToken[];
  /** Said when the tokens are not listed. */
  readonly tokensNote?: string;
}

export type AccessLoad =
  | { readonly kind: "unavailable"; readonly why: string }
  | { readonly kind: "ready"; readonly target: AccessTarget };

const tokenStatus = (app: AppEnv, t: ReadTokenInfo): string =>
  t.revokedAt !== undefined
    ? "revoked"
    : t.expiresAt <= app.now()
      ? "expired"
      : `valid until ${utcDay(t.expiresAt)}`;

function scopeOf(app: AppEnv, treasury: string) {
  return { pool: poolKey(app.poolUrl ?? ""), network: app.network.name, treasury };
}

export async function readTreasury(
  app: AppEnv,
  treasury: string,
  classic: boolean,
): Promise<TreasuryState> {
  if (classic) {
    if (!app.readers.horizon)
      throw new Error("No Horizon reader is configured, so the treasury cannot be read.");
    return await readClassicState(app.readers.horizon, treasury);
  }
  if (!app.readers.rpc)
    throw new Error("No Soroban RPC is configured, so the treasury cannot be read.");
  return readSmartState(
    app.readers.rpc,
    app.network,
    treasury,
    TESTNET_READ_SOURCE,
    TESTNET_POLICIES,
    {
      units: NATIVE_UNITS,
      ...(app.readers.horizon ? { horizon: app.readers.horizon } : {}),
    },
  );
}

/** Read the treasury's signers from the chain and, when this browser holds a token for it, the pool's list of its tokens. */
export async function loadAccess(app: AppEnv, address: string): Promise<AccessLoad> {
  const refusal = signingRefusal(app);
  if (refusal) return { kind: "unavailable", why: refusal };
  if (app.poolUrl === undefined) {
    return {
      kind: "unavailable",
      why: `This app has no pool configured for the ${app.network.name}, so read access cannot be changed here.`,
    };
  }
  const named = recognise(address);
  if (named.kind !== "treasury") {
    return { kind: "unavailable", why: "Give the treasury address (a G or a C address)." };
  }
  const signers = messageSignersOf(await readTreasury(app, named.address, named.classic));
  const held = app.tokens.tokensFor(scopeOf(app, named.address), app.now()).length > 0;
  if (!held) {
    return {
      kind: "ready",
      target: {
        treasury: named.address,
        signers,
        tokensNote:
          "The pool lists a treasury's read tokens only to a holder of one. Save a token for this treasury in the form above to see the list.",
      },
    };
  }
  try {
    const { items } = await app.client(false).listReadTokens(named.address);
    return {
      kind: "ready",
      target: {
        treasury: named.address,
        signers,
        tokens: items.map((t) => ({
          id: plain(t.id),
          kind: plain(t.kind),
          issuer: plain(t.issuer),
          status: tokenStatus(app, t),
        })),
      },
    };
  } catch (e) {
    return {
      kind: "ready",
      target: {
        treasury: named.address,
        signers,
        tokensNote: `The pool did not list the tokens (${failureText(e)}).`,
      },
    };
  }
}

// ---------------------------------------------------------------- the request

export type AccessAction =
  | { readonly kind: "on" }
  | { readonly kind: "off" }
  | { readonly kind: "issue"; readonly days: number }
  | { readonly kind: "revoke"; readonly tokenId: string };

/**
 * What the box is ticked for, in words: the command line asks the same question (y/N) for each action,
 * naming the treasury.
 */
export function accessConfirmLabel(treasury: string, days: number): string {
  return `Turn private reads on for ${treasury}; issue a read token for ${treasury}, valid ${days} days; or revoke a token of ${treasury}. The button you press is the action that is done.`;
}

/**
 * What turning private reads off asks for, on its own: it is the one action that cannot be taken
 * back by pressing another button, so it has its own confirmation and is never covered by the
 * shared one.
 */
export function accessOffLabel(treasury: string): string {
  return `Turn private reads off for ${treasury} and revoke every read token. Anyone can then read its payouts and books.`;
}

/** The text a signer signs for the action, made now. Refused, in a sentence, unless the confirmation box was ticked. */
export function accessRequest(
  app: AppEnv,
  treasury: string,
  action: AccessAction,
  confirmed: boolean,
): ReadAccessRequest {
  if (!confirmed) {
    throw new Error("Tick the box to confirm what is done for this treasury. Nothing was signed.");
  }
  const where = { network: app.network.name, treasury, now: app.now() };
  switch (action.kind) {
    case "on":
    case "off":
      return readAccessRequest(action.kind, where);
    case "revoke":
      return readAccessRequest("revoke", { ...where, tokenId: action.tokenId });
    case "issue": {
      if (!Number.isInteger(action.days) || action.days < 1 || action.days > MAX_DAYS) {
        throw new Error(`The days a token lives are a whole number from 1 to ${MAX_DAYS}.`);
      }
      return readAccessRequest("issue", {
        ...where,
        kind: "bearer",
        lifetimeSeconds: action.days * DAY,
      });
    }
  }
}

/** What the action does, in words, shown before anything is signed. */
export function accessSentence(request: ReadAccessRequest, treasury: string): string {
  switch (request.action) {
    case "on":
      return `Turn private reads on for ${treasury}, signed by a current signer: the pool will then answer reads of this treasury (proposals, labels, approvals, events, feed, books) only with a read token.`;
    case "off":
      return `Turn private reads off for ${treasury}, signed by a current signer: reads become public again and every read token of this treasury is revoked.`;
    case "issue":
      return `Issue a read token for ${treasury}, valid ${request.lifetimeSeconds / DAY} days, signed by a current signer.`;
    case "revoke":
      return `Revoke read token ${request.target} of ${treasury}, signed by a current signer.`;
  }
}

// ---------------------------------------------------------------- the proof

export type Proof =
  | { readonly kind: "passkey"; readonly kit: PasskeyKit }
  | { readonly kind: "wallet"; readonly kit: WalletKit }
  | { readonly kind: "paste"; readonly address: string; readonly signature: string };

type Body = ReadAccessChange | ReadTokenIssueRequest;

/** A message signature pasted as 128 hexadecimal characters or as base64, as 64 bytes. */
export function parseSignature(text: string): Uint8Array {
  const t = text.trim();
  try {
    const bytes = /^[0-9a-fA-F]{128}$/.test(t) ? fromHex(t) : fromBase64(t);
    if (bytes.length === 64) return bytes;
  } catch {
    // not base64: said below
  }
  throw new Error("A signature is 64 bytes, written as 128 hexadecimal characters or as base64.");
}

function gKeyAmong(target: AccessTarget, address: string): void {
  if (!target.signers.some((s) => s.kind === "g-key" && s.address === address)) {
    throw new Error(
      `${address} is not a current signer of ${target.treasury} that can sign a message. Nothing was signed.`,
    );
  }
}

/** The pool's body for the action, from the signer's proof, checked here before the pool is asked. */
export async function proveAccess(
  app: AppEnv,
  target: AccessTarget,
  request: ReadAccessRequest,
  proof: Proof,
): Promise<Body> {
  if (proof.kind === "paste") {
    const address = proof.address.trim();
    gKeyAmong(target, address);
    return readAccessBodyFromGKey(request, address, parseSignature(proof.signature));
  }
  if (proof.kind === "wallet") {
    const address = await proof.kit.connect();
    gKeyAmong(target, address);
    return readAccessBodyFromGKey(
      request,
      address,
      await proof.kit.signMessage(request.message, address),
    );
  }
  const passkeys = target.signers.flatMap((s): PasskeySigner[] =>
    s.kind === "passkey" ? [s.passkey] : [],
  );
  if (passkeys.length === 0) {
    throw new Error(
      "No passkey is a current signer of this treasury, so there is nothing to ask the browser for. Use a wallet or a pasted signature.",
    );
  }
  let response: Awaited<ReturnType<PasskeyKit["forMessage"]>>;
  try {
    response = await proof.kit.forMessage(request.message, passkeys);
  } catch (e) {
    throw new Error(passkeyHostSentence(app, proof.kit.rpId, failureText(e), passkeys));
  }
  const credential = passkeys.find(
    (k) =>
      k.credentialId.length === response.credentialId.length &&
      k.credentialId.every((b, i) => b === response.credentialId[i]),
  );
  if (!credential) {
    throw new Error(
      "A passkey answered, but it is not one of this treasury's signers. Nothing was signed; use one of the passkeys registered for it.",
    );
  }
  return readAccessBodyFromPasskey(request, credential, response, {
    rpId: proof.kit.rpId,
    origin: proof.kit.origin,
  });
}

// ---------------------------------------------------------------- the pool

export interface AccessDone {
  /** What happened, in words. */
  readonly text: string;
  /** A token just issued: shown once, then only in the browser's token store. */
  readonly issued?: string;
}

/** Forget the tokens this browser holds for a treasury (all, or one by id). */
function forget(app: AppEnv, treasury: string, id?: string): number {
  const scope = scopeOf(app, treasury);
  let n = 0;
  for (const held of app.tokens.list()) {
    if (held.pool !== scope.pool || held.network !== scope.network || held.treasury !== treasury)
      continue;
    if (id !== undefined && held.id !== id) continue;
    app.tokens.remove(held);
    n++;
  }
  return n;
}

/** Send the signed action to the pool, and keep this browser's tokens in step with what it did. */
export async function sendAccess(
  app: AppEnv,
  treasury: string,
  request: ReadAccessRequest,
  body: Body,
  tabOnly: boolean,
): Promise<AccessDone> {
  const client = app.client(false);
  switch (request.action) {
    case "on":
      await client.setPrivateReads(treasury, true, body);
      return {
        text: `Private reads are on for ${treasury}. Issue a read token for each person and machine that reads it.`,
      };
    case "off": {
      await client.setPrivateReads(treasury, false, body);
      const forgot = forget(app, treasury);
      return {
        text: `Private reads are off for ${treasury}; its read tokens are revoked${forgot > 0 ? " and forgotten in this browser" : ""}.`,
      };
    }
    case "revoke": {
      await client.revokeReadToken(treasury, request.target, body);
      forget(app, treasury, request.target);
      return { text: `Revoked read token ${request.target}.` };
    }
    case "issue": {
      const { token, info } = await client.issueReadToken(treasury, body as ReadTokenIssueRequest);
      const entry: StoredReadToken = {
        pool: poolKey(app.poolUrl ?? ""),
        network: app.network.name,
        treasury,
        token,
        id: info.id,
        issuer: info.issuer,
        issuedAt: info.issuedAt,
        expiresAt: info.expiresAt,
      };
      let kept = `It is kept in this browser${tabOnly ? " for this tab only" : ""} and sent with every read of this treasury.`;
      try {
        app.tokens.keep(entry, tabOnly, app.now());
      } catch (e) {
        kept = `It could NOT be kept in this browser (${failureText(e)}), so keep this copy.`;
      }
      return {
        text: `Read token ${short(info.id)} issued, valid until ${utcDay(info.expiresAt)}. The token is shown once. ${kept}`,
        issued: token,
      };
    }
  }
}
