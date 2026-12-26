import {
  type AuthorityInput,
  type ClassicHealth,
  type ContractHealth,
  type RuleView,
  readAccountRules,
  readAuthorityInput,
  readTreasuryHealth,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
} from "@motion-carried/core";
import type { AppEnv } from "./env.js";
import { isClassic } from "./treasury.js";

/**
 * What one load of a treasury page reads from the chain, once. The attention list, the authority
 * map, the rent screen and the standing orders are all drawn from the same few reads (the rules,
 * the signers, the ledger and its clock), so each section asks here and the first to ask makes the
 * read; the others use its answer. The rules are read first and alone, because every section needs
 * them and nothing else needs to wait for the rest of the authority read. A page makes one of these
 * per load. `renew` forgets the answers, so the next ask reads the chain again (a page that must
 * show a change it just caused).
 */
export interface TreasuryReads {
  /** The treasury's authority input: signers, rules, ledger and its clock. Without labels. */
  authority(): Promise<AuthorityInput>;
  /** A smart treasury's rules, as soon as they are read. */
  rules(): Promise<readonly RuleView[]>;
  /** The rent screen's data, built on the same rules. */
  health(): Promise<ContractHealth | ClassicHealth>;
  renew(): void;
}

export function newTreasuryReads(app: AppEnv, address: string): TreasuryReads {
  let authority: Promise<AuthorityInput> | undefined;
  let rules: Promise<readonly RuleView[]> | undefined;
  let health: Promise<ContractHealth | ClassicHealth> | undefined;
  /** Keep a read until it fails: asking again (Retry) then reads again. */
  const keep = <T>(read: Promise<T>, forget: () => void): Promise<T> => {
    read.catch(forget);
    return read;
  };
  const readRules = (): Promise<readonly RuleView[]> => {
    if (rules === undefined) {
      const rpc = app.readers.rpc;
      const read: Promise<readonly RuleView[]> = rpc
        ? readAccountRules(rpc, app.network, TESTNET_POLICIES, address, TESTNET_READ_SOURCE)
        : Promise.reject(new Error("This app has no Soroban RPC configured."));
      rules = keep(read, () => {
        if (rules === read) rules = undefined;
      });
    }
    return rules;
  };
  const readAuthority = (): Promise<AuthorityInput> => {
    if (authority === undefined) {
      const read = readAuthorityInput(
        app.readers,
        app.network,
        address,
        isClassic(address),
        {},
        isClassic(address) ? {} : { rules: readRules() },
      );
      authority = keep(read, () => {
        if (authority === read) authority = undefined;
      });
    }
    return authority;
  };
  return {
    authority: readAuthority,
    rules: readRules,
    health() {
      health ??= (async () => {
        // The rent screen needs only the rules; when that read fails it makes its own.
        const known = isClassic(address)
          ? undefined
          : await readRules().then(
              (r) => r,
              () => undefined,
            );
        return readTreasuryHealth(app.readers, app.network, address, known ? { rules: known } : {});
      })();
      const read = health;
      return keep(read, () => {
        if (health === read) health = undefined;
      });
    },
    renew() {
      authority = undefined;
      rules = undefined;
      health = undefined;
    },
  };
}
