import {
  type LoadedSent,
  type NetworkName,
  parseSentRecord,
  type SentNotes,
  type SentRecord,
} from "@motion-carried/core";
import type { KeyValueStore } from "./tokens.js";

/** One key per proposal and network in the browser's local storage. */
export const SENT_KEY = "motion-carried-sent";

const keyOf = (network: NetworkName, proposal: string): string =>
  `${SENT_KEY}:${network}:${proposal}`;

const UNREADABLE =
  "The notes of sent transactions kept in this browser for this proposal could not be read. Nothing was changed. Clear this site's stored data in the browser's settings to start again.";

/** The stored list: each entry is one note's text, so a note that cannot be read never hides the others. */
function entriesOf(store: KeyValueStore, key: string): string[] {
  const text = store.getItem(key);
  if (text === null) return [];
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(UNREADABLE);
  }
  if (!Array.isArray(json) || !json.every((x): x is string => typeof x === "string")) {
    throw new Error(UNREADABLE);
  }
  return json;
}

function write(store: KeyValueStore, key: string, entries: readonly string[]): void {
  if (entries.length === 0) store.removeItem(key);
  else store.setItem(key, JSON.stringify(entries));
}

const chunkOf = (entry: string): number | undefined => {
  try {
    return parseSentRecord(entry).chunk;
  } catch {
    return undefined;
  }
};

/**
 * The notes of sent transactions in the browser's own storage (the counterpart of the command
 * line's files). A note is written before its transaction is sent, so after a reload or a crash the
 * page settles the earlier transaction from the chain before it sends anything.
 */
export function browserSentNotes(store: KeyValueStore): SentNotes {
  return {
    load(network, proposal): LoadedSent {
      let entries: string[];
      try {
        entries = entriesOf(store, keyOf(network, proposal));
      } catch {
        return { records: [], unreadable: ["the notes kept in this browser for this proposal"] };
      }
      const records: SentRecord[] = [];
      const unreadable: string[] = [];
      entries.forEach((entry, i) => {
        try {
          records.push(parseSentRecord(entry));
        } catch {
          unreadable.push(`note ${i + 1} kept in this browser for this proposal`);
        }
      });
      return { records, unreadable };
    },
    save(record) {
      const key = keyOf(record.network, record.proposal);
      const kept = entriesOf(store, key).filter((e) => chunkOf(e) !== record.chunk);
      write(store, key, [...kept, JSON.stringify(record)]);
    },
    remove({ network, proposal, chunk }) {
      const key = keyOf(network, proposal);
      write(
        store,
        key,
        entriesOf(store, key).filter((e) => chunkOf(e) !== chunk),
      );
    },
  };
}
