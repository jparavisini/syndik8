import type { Syndik8Config } from '../config.js';
import { pruneExpiredPending } from '../db/queries.js';

export interface PruneResult {
  deleted: number;
  ttlDays: number;
}

/**
 * Deletes `pending` (unconfirmed) subscribers older than `subscribe.unconfirmedTtlDays`
 * (default: 7 days). Preserves re-subscribed or recently refreshed pending rows.
 */
export async function prunePendingSubscribers(
  config: Syndik8Config,
  db: D1Database,
  now?: Date,
): Promise<PruneResult> {
  const ttlDays = config.subscribe?.unconfirmedTtlDays ?? 7;
  const deleted = await pruneExpiredPending(db, ttlDays, now);
  return { deleted, ttlDays };
}
