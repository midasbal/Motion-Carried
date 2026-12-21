import {
  PoolError,
  plain,
  poolKey,
  READ_TOKEN_PATTERN,
  recognise,
  type StoredReadToken,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import { failureText, short, utcDay, utcMinute } from "./text.js";
import type { TokenRef } from "./tokens.js";

export type SaveOutcome = { readonly saved: boolean; readonly message: string };

const refused = (message: string): SaveOutcome => ({ saved: false, message });

/**
 * Keep a read token for a treasury. The pool is asked first, with this token alone, whether it
 * accepts it for that treasury: a token it does not accept is not kept. A feed token is refused:
 * it belongs in a feed reader. The token is never part of any sentence returned.
 */
export async function saveReadToken(
  app: AppEnv,
  input: { readonly treasury: string; readonly token: string; readonly tabOnly: boolean },
): Promise<SaveOutcome> {
  const treasury = input.treasury.trim();
  const token = input.token.trim();
  const named = recognise(treasury);
  if (named.kind !== "treasury") return refused("Give the treasury address (a G or a C address).");
  if (token.startsWith("mcf_")) {
    return refused(
      "That is a feed token: it belongs in a feed reader's address and cannot be sent as a header. Nothing was kept.",
    );
  }
  if (!READ_TOKEN_PATTERN.test(token)) {
    return refused("That is not a read token (mcr_, then 16 and 64 hex characters).");
  }
  if (app.poolUrl === undefined) {
    return refused(
      `This app has no pool configured for the ${app.network.name}, so a token cannot be checked. Nothing was kept.`,
    );
  }
  const id = token.split("_")[1] as string;
  let entry: StoredReadToken | undefined;
  try {
    const { items } = await app.client(false, [token]).listReadTokens(named.address);
    const found = items.find((i) => i.id === id && i.kind === "bearer");
    if (found && found.revokedAt === undefined && found.expiresAt > app.now()) {
      entry = {
        pool: poolKey(app.poolUrl),
        network: app.network.name,
        treasury: named.address,
        token,
        id,
        issuer: found.issuer,
        issuedAt: found.issuedAt,
        expiresAt: found.expiresAt,
      };
    }
  } catch (e) {
    if (!(e instanceof PoolError) || e.code === "chain_unavailable") {
      return refused(`The pool could not be asked (${failureText(e)}). Nothing was kept.`);
    }
  }
  if (!entry) {
    return refused(
      `The pool does not accept this token for ${named.address} (it may be revoked, expired, for another treasury or another pool, or its issuer is no longer a signer). Nothing was kept.`,
    );
  }
  try {
    app.tokens.keep(entry, input.tabOnly, app.now());
  } catch (e) {
    return refused(`${failureText(e)} Nothing was kept.`);
  }
  return {
    saved: true,
    message: `Kept read token ${id} for ${named.address}${input.tabOnly ? " for this tab only" : ""}, valid until ${utcDay(entry.expiresAt)}. It is sent with every read of this treasury.`,
  };
}

/** What the saved-token list shows of a token: never the secret, only a short id. */
export interface TokenRow {
  /** Names the token for removal; the secret itself is never part of a row. */
  readonly ref: TokenRef;
  readonly treasury: string;
  readonly kind: "bearer";
  readonly shortId: string;
  readonly network: string;
  readonly pool: string;
  readonly expires: string;
  readonly where: string;
}

/** The tokens held, or the sentence that says they cannot be read. */
export function heldTokens(app: AppEnv): TokenRow[] {
  return app.tokens.list().map((held) => ({
    ref: {
      where: held.where,
      pool: held.pool,
      network: held.network,
      treasury: held.treasury,
      id: held.id,
    },
    treasury: plain(held.treasury),
    kind: "bearer",
    shortId: short(held.id),
    network: plain(held.network),
    pool: plain(held.pool),
    expires: utcMinute(held.expiresAt),
    where: held.where === "tab" ? "this tab only" : "this browser",
  }));
}
