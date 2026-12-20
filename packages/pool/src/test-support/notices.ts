import type { PoolStore } from "../store.js";

/**
 * Mark the deliveries of webhook change notices as done, so a test about proposal events counts
 * only those. Registering a webhook tells the treasury's other hooks about it.
 */
export async function skipNotices(store: PoolStore, now: number): Promise<number> {
  const due = await store.claimDeliveries(now + 10 ** 9, 1000, 0);
  let skipped = 0;
  for (const d of due) {
    if (d.event.type === "webhook.changed") {
      await store.finishDelivery(d.id, { kind: "skip" }, now);
      skipped += 1;
    }
  }
  return skipped;
}
