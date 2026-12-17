import type { ChannelAdapter } from '../channels/interface.js';
import type { FeedConfig, Syndik8Config, Syndik8Env } from '../config.js';
import {
  matchesFeedCategoryFilter,
  parseFeed,
  type ParsedFeed,
} from '../content/feed.js';
import { renderFeedItemContent, renderOwnerPreviewEmail } from '../content/render.js';
import { signOwnerActionToken } from '../crypto.js';
import {
  createSend,
  findFeedItem,
  getFeedState,
  hasFeedItems,
  insertFeedItem,
  listActiveSubscribersForSend,
  listDueScheduledSends,
  markOwnerNotified,
  updateSendContent,
  updateSendStatus,
  upsertFeedState,
} from '../db/queries.js';
import { createTransport } from '../transports/factory.js';
import type { EmailTransport } from '../transports/interface.js';
import { formatFromAddress } from './drain-outbox.js';
import { publishSend } from './publish.js';

const FEED_ACCEPT_HEADER =
  'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8';

export interface SeedFeedResult {
  feedId: string;
  seeded: number;
  totalItems: number;
}

export interface PollFeedResult {
  feedId: string;
  seeded: number;
  discovered: number;
  queued: number;
  skipped: number;
  notModified?: boolean;
  throttled?: boolean;
  error?: string;
}

export interface PollFeedsDeps {
  db?: D1Database;
  transport?: EmailTransport;
  fetchImpl?: typeof fetch;
  now?: Date;
  force?: boolean;
  feedId?: string;
}

export interface PromoteScheduledDeps {
  db?: D1Database;
  fetchImpl?: typeof fetch;
  now?: Date;
  channels?: ChannelAdapter[];
}

export interface PromoteScheduledResult {
  promoted: string[];
  refreshed: string[];
  enqueued: number;
  refetchErrors: Array<{ feedId: string; error: string }>;
}

/**
 * Fetches an RSS/Atom feed and marks all current items as `seeded` without
 * creating sends or emailing subscribers. Updates `feeds_state`.
 */
export async function seedFeed(
  feedConfig: FeedConfig,
  db: D1Database,
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<SeedFeedResult> {
  const nowIso = now.toISOString();
  let response: Response;
  try {
    response = await fetchImpl(feedConfig.url, {
      method: 'GET',
      headers: { accept: FEED_ACCEPT_HEADER },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await upsertFeedState(db, {
      feedId: feedConfig.id,
      lastPolledAt: nowIso,
      lastError: `Fetch failed: ${message}`,
    });
    throw new Error(`Failed to fetch feed "${feedConfig.id}": ${message}`);
  }

  if (!response.ok) {
    const message = `HTTP ${response.status} ${response.statusText}`.trim();
    await upsertFeedState(db, {
      feedId: feedConfig.id,
      lastPolledAt: nowIso,
      lastError: message,
    });
    throw new Error(`Failed to fetch feed "${feedConfig.id}": ${message}`);
  }

  const xml = await response.text();
  let parsed: ParsedFeed;
  try {
    parsed = parseFeed(xml);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await upsertFeedState(db, {
      feedId: feedConfig.id,
      lastPolledAt: nowIso,
      lastError: `Parse failed: ${message}`,
    });
    throw err;
  }

  let seeded = 0;
  for (const item of parsed.items) {
    const res = await insertFeedItem(
      db,
      {
        feedId: feedConfig.id,
        guid: item.guid,
        url: item.url,
        title: item.title,
        publishedAt: item.publishedAt,
        status: 'seeded',
        sendId: null,
      },
      now,
    );
    if (res.inserted) {
      seeded++;
    }
  }

  await upsertFeedState(db, {
    feedId: feedConfig.id,
    etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified'),
    seededAt: nowIso,
    lastPolledAt: nowIso,
    lastError: null,
  });

  return {
    feedId: feedConfig.id,
    seeded,
    totalItems: parsed.items.length,
  };
}

/**
 * Polls one configured RSS/Atom feed with conditional GET (`ETag`/`Last-Modified`),
 * first-poll seeding protection, category filtering, send creation (`draft` or
 * `scheduled` with grace window), and owner preview notification.
 */
export async function pollSingleFeed(
  feedConfig: FeedConfig,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: Omit<PollFeedsDeps, 'feedId'> = {},
): Promise<PollFeedResult> {
  const db = deps.db ?? env.DB;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();

  const state = await getFeedState(db, feedConfig.id);
  const pollIntervalMinutes = feedConfig.pollIntervalMinutes ?? 15;

  if (!deps.force && state?.lastPolledAt) {
    const lastPolledMs = Date.parse(state.lastPolledAt);
    if (Number.isFinite(lastPolledMs)) {
      const elapsedMs = now.getTime() - lastPolledMs;
      if (elapsedMs < pollIntervalMinutes * 60_000) {
        return {
          feedId: feedConfig.id,
          seeded: 0,
          discovered: 0,
          queued: 0,
          skipped: 0,
          throttled: true,
        };
      }
    }
  }

  const seedOnFirstPoll = feedConfig.seedOnFirstPoll ?? true;
  if (seedOnFirstPoll && !state?.seededAt && !(await hasFeedItems(db, feedConfig.id))) {
    try {
      const seedResult = await seedFeed(feedConfig, db, fetchImpl, now);
      return {
        feedId: feedConfig.id,
        seeded: seedResult.seeded,
        discovered: seedResult.totalItems,
        queued: 0,
        skipped: 0,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        feedId: feedConfig.id,
        seeded: 0,
        discovered: 0,
        queued: 0,
        skipped: 0,
        error: message,
      };
    }
  }

  const headers: Record<string, string> = {
    accept: FEED_ACCEPT_HEADER,
  };
  if (state?.etag) {
    headers['if-none-match'] = state.etag;
  }
  if (state?.lastModified) {
    headers['if-modified-since'] = state.lastModified;
  }

  let response: Response;
  try {
    response = await fetchImpl(feedConfig.url, { method: 'GET', headers });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await upsertFeedState(db, {
      feedId: feedConfig.id,
      lastPolledAt: nowIso,
      lastError: `Fetch failed: ${message}`,
    });
    return {
      feedId: feedConfig.id,
      seeded: 0,
      discovered: 0,
      queued: 0,
      skipped: 0,
      error: message,
    };
  }

  if (response.status === 304) {
    await upsertFeedState(db, {
      feedId: feedConfig.id,
      etag: response.headers.get('etag') ?? state?.etag ?? null,
      lastModified: response.headers.get('last-modified') ?? state?.lastModified ?? null,
      lastPolledAt: nowIso,
      lastError: null,
    });
    return {
      feedId: feedConfig.id,
      seeded: 0,
      discovered: 0,
      queued: 0,
      skipped: 0,
      notModified: true,
    };
  }

  if (!response.ok) {
    const message = `HTTP ${response.status} ${response.statusText}`.trim();
    await upsertFeedState(db, {
      feedId: feedConfig.id,
      lastPolledAt: nowIso,
      lastError: message,
    });
    return {
      feedId: feedConfig.id,
      seeded: 0,
      discovered: 0,
      queued: 0,
      skipped: 0,
      error: message,
    };
  }

  let parsed: ParsedFeed;
  try {
    parsed = parseFeed(await response.text());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await upsertFeedState(db, {
      feedId: feedConfig.id,
      lastPolledAt: nowIso,
      lastError: `Parse failed: ${message}`,
    });
    return {
      feedId: feedConfig.id,
      seeded: 0,
      discovered: 0,
      queued: 0,
      skipped: 0,
      error: message,
    };
  }

  let discovered = 0;
  let queued = 0;
  let skipped = 0;
  let transport: EmailTransport | undefined = deps.transport;
  const publicBaseUrl = config.publication.publicBaseUrl.replace(/\/+$/, '');
  const from = formatFromAddress(config);

  for (const item of parsed.items) {
    const existing = await findFeedItem(db, feedConfig.id, item.guid);
    if (existing) {
      continue;
    }

    discovered++;

    if (!matchesFeedCategoryFilter(item.categories, feedConfig)) {
      await insertFeedItem(
        db,
        {
          feedId: feedConfig.id,
          guid: item.guid,
          url: item.url,
          title: item.title,
          publishedAt: item.publishedAt,
          status: 'skipped',
          sendId: null,
        },
        now,
      );
      skipped++;
      continue;
    }

    const rendered = renderFeedItemContent(item, feedConfig, config.publication.siteUrl);
    const isAuto = feedConfig.mode === 'auto';
    const graceWindowMinutes = feedConfig.graceWindowMinutes ?? 30;
    const status = isAuto ? 'scheduled' : 'draft';
    const scheduledFor = isAuto
      ? new Date(now.getTime() + graceWindowMinutes * 60_000).toISOString()
      : null;

    const send = await createSend(
      db,
      {
        sourceType: 'rss',
        feedId: feedConfig.id,
        externalGuid: item.guid,
        canonicalUrl: rendered.canonicalUrl || null,
        subject: rendered.subject,
        bodyHtml: rendered.bodyHtml,
        bodyText: rendered.bodyText,
        renderMode: rendered.renderMode,
        targetTags: feedConfig.targetTags ?? [],
        status,
        scheduledFor,
      },
      now,
    );

    const feedItemInsert = await insertFeedItem(
      db,
      {
        feedId: feedConfig.id,
        guid: item.guid,
        url: rendered.canonicalUrl || item.url,
        title: item.title,
        publishedAt: item.publishedAt,
        status: 'queued',
        sendId: send.id,
      },
      now,
    );

    if (!feedItemInsert.inserted) {
      // Another concurrent poll already recorded this GUID; cancel duplicate send.
      await updateSendStatus(db, send.id, 'canceled', { now });
      continue;
    }

    queued++;

    // Send owner preview / grace-window notice email with HMAC-signed action links
    const recipients = await listActiveSubscribersForSend(db, feedConfig.targetTags);
    const approveUrl =
      send.status === 'draft'
        ? `${publicBaseUrl}/owner/sends/${encodeURIComponent(send.id)}/approve?token=${encodeURIComponent(
            await signOwnerActionToken('owner_approve', send.id, env.SIGNING_SECRET, now),
          )}`
        : undefined;
    const cancelUrl = `${publicBaseUrl}/owner/sends/${encodeURIComponent(send.id)}/cancel?token=${encodeURIComponent(
      await signOwnerActionToken('owner_cancel', send.id, env.SIGNING_SECRET, now),
    )}`;

    const preview = renderOwnerPreviewEmail({
      config,
      send,
      recipientCount: recipients.length,
      approveUrl,
      cancelUrl,
    });

    try {
      if (!transport) {
        transport = createTransport(config, env, fetchImpl);
      }

      const notifyResult = await transport.sendSingle({
        idempotencyKey: `owner-preview:${send.id}`,
        from,
        to: config.publication.ownerEmail,
        replyTo: config.publication.replyTo,
        subject: preview.subject,
        html: preview.html,
        text: preview.text,
        tags: {
          send_id: send.id,
          kind: 'owner_preview',
        },
      });

      if (notifyResult.ok) {
        await markOwnerNotified(db, send.id, now);
      }
    } catch {
      // Leave owner_notified_at null; send & feed_item remain safely recorded in D1.
    }
  }

  await upsertFeedState(db, {
    feedId: feedConfig.id,
    etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified'),
    lastPolledAt: nowIso,
    lastError: null,
  });

  return {
    feedId: feedConfig.id,
    seeded: 0,
    discovered,
    queued,
    skipped,
  };
}

/**
 * Polls all configured feeds (or one feed if `deps.feedId` is specified),
 * honoring `pollIntervalMinutes` unless `deps.force` is true.
 */
export async function pollFeeds(
  config: Syndik8Config,
  env: Syndik8Env,
  deps: PollFeedsDeps = {},
): Promise<PollFeedResult[]> {
  const feeds = config.feeds ?? [];
  const targets = deps.feedId
    ? feeds.filter((f) => f.id === deps.feedId)
    : feeds;

  if (deps.feedId && targets.length === 0) {
    throw new Error(`Feed not found: ${deps.feedId}`);
  }

  const results: PollFeedResult[] = [];
  for (const feedConfig of targets) {
    const res = await pollSingleFeed(feedConfig, config, env, deps);
    results.push(res);
  }
  return results;
}

/**
 * Promotes due `scheduled` sends (`scheduled_for <= now`): for RSS-sourced sends,
 * re-fetches the feed first to capture any last-minute edits made during the grace
 * window, updates the send's rendered content if the item is still present, then
 * publishes it into the outbox and configured channels.
 */
export async function promoteScheduledSends(
  config: Syndik8Config,
  env: Syndik8Env,
  deps: PromoteScheduledDeps = {},
): Promise<PromoteScheduledResult> {
  const db = deps.db ?? env.DB;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? new Date();

  const dueSends = await listDueScheduledSends(db, now);
  const feedCache = new Map<string, ParsedFeed | null>();
  const refetchErrors: Array<{ feedId: string; error: string }> = [];
  const promoted: string[] = [];
  const refreshed: string[] = [];
  let enqueued = 0;

  const getFreshFeed = async (feedConfig: FeedConfig): Promise<ParsedFeed | null> => {
    if (feedCache.has(feedConfig.id)) {
      return feedCache.get(feedConfig.id) ?? null;
    }
    try {
      const response = await fetchImpl(feedConfig.url, {
        method: 'GET',
        headers: { accept: FEED_ACCEPT_HEADER },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
      }
      const parsed = parseFeed(await response.text());
      feedCache.set(feedConfig.id, parsed);
      return parsed;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      refetchErrors.push({ feedId: feedConfig.id, error: message });
      feedCache.set(feedConfig.id, null);
      return null;
    }
  };

  for (const send of dueSends) {
    if (send.sourceType === 'rss' && send.feedId && send.externalGuid) {
      const feedConfig = (config.feeds ?? []).find((f) => f.id === send.feedId);
      if (feedConfig) {
        const freshFeed = await getFreshFeed(feedConfig);
        const matchingItem = freshFeed?.items.find((item) => item.guid === send.externalGuid);
        if (matchingItem) {
          const rendered = renderFeedItemContent(
            matchingItem,
            feedConfig,
            config.publication.siteUrl,
          );
          await updateSendContent(
            db,
            send.id,
            {
              subject: rendered.subject,
              bodyHtml: rendered.bodyHtml,
              bodyText: rendered.bodyText,
              canonicalUrl: rendered.canonicalUrl || null,
            },
            now,
          );
          refreshed.push(send.id);
        }
      }
    }

    const published = await publishSend(send.id, {
      db,
      config,
      now,
      channels: deps.channels,
    });
    promoted.push(published.send.id);
    enqueued += published.enqueued;
  }

  return {
    promoted,
    refreshed,
    enqueued,
    refetchErrors,
  };
}
