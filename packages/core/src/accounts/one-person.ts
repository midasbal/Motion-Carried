// One person can hold two signer slots without it showing: an Ed25519 key and a delegated account
// of the same G address, or a key that is also a key of a classic member, are the same private key.
// Counting approvals by slot then overstates how many people have to agree. This groups the slots
// by the addresses behind them and says how few people can meet a threshold.
import { StrKey } from "@stellar/stellar-sdk";
import { isEd25519Verifier } from "./registry.js";
import type { SignerRef } from "./signers.js";

/** One signer slot of a rule: its name on screen and the G addresses whose keys can approve for it. */
export interface SignerSlot {
  readonly label: string;
  readonly addresses: readonly string[];
}

/**
 * The G address behind a signer on chain: an Ed25519 key's own address, or a delegated account's.
 * A passkey, another verifier's key or a contract has none, so it is never taken for anyone else.
 */
export function addressesBehind(s: SignerRef): string[] {
  if (s.kind === "delegated") return StrKey.isValidEd25519PublicKey(s.address) ? [s.address] : [];
  return isEd25519Verifier(s.verifier) && s.keyData.length === 32
    ? [StrKey.encodeEd25519PublicKey(new Uint8Array(s.keyData))]
    : [];
}

export interface SharedAddress {
  readonly address: string;
  /** The slots that stand for it, by their names. */
  readonly labels: readonly string[];
}

export interface PeopleCheck {
  /** Addresses that more than one slot stands for. */
  readonly shared: readonly SharedAddress[];
  /** The fewest people whose slots add up to the threshold, counting every slot one person holds. */
  readonly fewestPeople: number;
  /** One person holds enough slots to approve alone while the threshold names more than one approval. */
  readonly alone: boolean;
}

/** Group slots that share an address into people, then count how few people reach `threshold` slots. */
export function peopleBehind(slots: readonly SignerSlot[], threshold: number): PeopleCheck {
  const person = slots.map((_, i) => i);
  const find = (i: number): number => {
    let root = i;
    while (person[root] !== root) root = person[root] as number;
    return root;
  };
  const holders = new Map<string, number[]>();
  slots.forEach((slot, i) => {
    for (const a of new Set(slot.addresses)) holders.set(a, [...(holders.get(a) ?? []), i]);
  });
  for (const at of holders.values()) {
    for (const i of at) person[find(i)] = find(at[0] as number);
  }
  const sizes = new Map<number, number>();
  slots.forEach((_, i) => {
    const root = find(i);
    sizes.set(root, (sizes.get(root) ?? 0) + 1);
  });
  let covered = 0;
  let fewestPeople = 0;
  for (const size of [...sizes.values()].sort((a, b) => b - a)) {
    if (covered >= threshold) break;
    covered += size;
    fewestPeople += 1;
  }
  return {
    shared: [...holders]
      .filter(([, at]) => at.length > 1)
      .map(([address, at]) => ({ address, labels: at.map((i) => (slots[i] as SignerSlot).label) })),
    fewestPeople,
    alone: threshold > 1 && fewestPeople === 1,
  };
}

/** The shared addresses and what they mean for one threshold, in a sentence a treasurer can act on. */
export function peopleText(check: PeopleCheck, threshold: number): string {
  const who = check.shared.map((s) => `${s.labels.join(" and ")} share the key ${s.address}`);
  return check.alone
    ? `${who.join("; ")}: those slots are one person, and ${threshold} approvals are asked for, so that one person alone could give them. Give each signer its own key.`
    : `${who.join("; ")}: those slots are one person, so ${threshold} approvals can come from ${check.fewestPeople} people, not ${threshold}.`;
}
