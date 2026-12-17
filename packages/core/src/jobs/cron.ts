import type { ChannelAdapter } from '../channels/interface.js';
import type { Syndik8Config, Syndik8Env } from '../config.js';
import type { EmailTransport } from '../transports/interface.js';
import { type DrainOutboxResult, drainOutbox } from './drain-outbox.js';
import {
  type PollFeedResult,
  type PromoteScheduledResult,
  pollFeeds,
  promoteScheduledSends,
} from './poll-feeds.js';
import { type PruneResult, prunePendingSubscribers } from './prune.js';

export interface CronTickDeps {
  db?: D1Database;
  transport?: EmailTransport;
  fetchImpl?: typeof fetch;
  now?: Date;
  channels?: ChannelAdapter[];
  forcePoll?: boolean;
  runPrune?: boolean;
}

export interface CronTickResult {
  feeds: PollFeedResult[];
  promoted: PromoteScheduledResult;
  outbox: DrainOutboxResult;
  pruned: PruneResult;
}

/**
 * Executes a single Cloudflare Cron Trigger tick in strict order per SPEC.md §8:
 * 1. `pollFeeds()`
 * 2. `promoteScheduledSends()`
 * 3. `drainOutbox()`
 * 4. `prunePendingSubscribers()`
 */
export async function runCronTick(
  config: Syndik8Config,
  env: Syndik8Env,
  deps: CronTickDeps = {},
): Promise<CronTickResult> {
  const db = deps.db ?? env.DB;
  const now = deps.now ?? new Date();

  const feeds = await pollFeeds(config, env, {
    db,
    transport: deps.transport,
    fetchImpl: deps.fetchImpl,
    now,
    force: deps.forcePoll,
  });

  const promoted = await promoteScheduledSends(config, env, {
    db,
    fetchImpl: deps.fetchImpl,
    now,
    channels: deps.channels,
  });

  const outbox = await drainOutbox(config, env, {
    db,
    transport: deps.transport,
    fetchImpl: deps.fetchImpl,
    now,
  });

  const shouldPrune = deps.runPrune ?? true;
  const pruned = shouldPrune
    ? await prunePendingSubscribers(config, db, now)
    : { deleted: 0, ttlDays: config.subscribe?.unconfirmedTtlDays ?? 7 };

  return {
    feeds,
    promoted,
    outbox,
    pruned,
  };
}
