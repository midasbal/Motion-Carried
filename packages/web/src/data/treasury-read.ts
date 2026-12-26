import {
  type AuthorityInput,
  type ClassicHealth,
  type ContractHealth,
  readAuthorityInput,
  readTreasuryHealth,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import { isClassic } from "./treasury.js";

/**
 * What one load of a treasury page reads from the chain, once. The attention list, the authority
 * map, the rent screen and the standing orders are all drawn from the same few reads (the rules,
 * the signers, the ledger and its clock), so each section asks here and the first to ask makes the
 * read; the others use its answer. A page makes one of these per load. `renew` forgets the answers,
 * so the next ask reads the chain again (a page that must show a change it just caused).
 */
export interface TreasuryReads {
  /** The treasury's authority input: signers, rules, ledger and its clock. Without labels. */
  authority(): Promise<AuthorityInput>;
  /** The authority input, only when a section has already asked for it (never starts a read). */
  started(): Promise<AuthorityInput> | undefined;
  /** The rent screen's data, built on the same rules. */
  health(): Promise<ContractHealth | ClassicHealth>;
  renew(): void;
}

export function newTreasuryReads(app: AppEnv, address: string): TreasuryReads {
  let authority: Promise<AuthorityInput> | undefined;
  let health: Promise<ContractHealth | ClassicHealth> | undefined;
  const readAuthority = (): Promise<AuthorityInput> => {
    if (authority === undefined) {
      const read = readAuthorityInput(app.readers, app.network, address, isClassic(address));
      authority = read;
      // A read that failed is not kept: asking again (Retry) reads again.
      read.catch(() => {
        if (authority === read) authority = undefined;
      });
    }
    return authority;
  };
  return {
    authority: readAuthority,
    started: () => authority,
    health() {
      health ??= (async () => {
        // The rent screen needs the rules the authority read holds; when that read fails it makes its own.
        const rules = isClassic(address)
          ? undefined
          : await readAuthority().then(
              (a) => (a.kind === "smart" ? a.state.rules : undefined),
              () => undefined,
            );
        return readTreasuryHealth(app.readers, app.network, address, rules ? { rules } : {});
      })();
      const read = health;
      read.catch(() => {
        if (health === read) health = undefined;
      });
      return read;
    },
    renew() {
      authority = undefined;
      health = undefined;
    },
  };
}
