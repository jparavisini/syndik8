import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChannelAdapter, SyndicationItem } from '../src/channels/interface.js';
import type { Syndik8Config, Syndik8Env } from '../src/config.js';
import { verifyToken } from '../src/crypto.js';
import {
  adminUpsertSubscriber,
  createSend,
  findByEmail,
  findFeedItem,
  getFeedState,
  getSendById,
  getSendWithStats,
  listSendsWithStats,
  unsubscribeSubscriber,
  upsertPending,
} from '../src/db/queries.js';
import { runCronTick } from '../src/jobs/cron.js';
import { drainOutbox } from '../src/jobs/drain-outbox.js';
import {
  pollFeeds,
  pollSingleFeed,
  promoteScheduledSends,
  seedFeed,
} from '../src/jobs/poll-feeds.js';
import { prunePendingSubscribers } from '../src/jobs/prune.js';
import { publishSend } from '../src/jobs/publish.js';
import type { EmailTransport, OutboundEmail, SendResult } from '../src/transports/interface.js';
import { requireDefined } from './helpers/assert.js';
import { type TestD1Database, createTestD1 } from './helpers/d1.js';

const SIGNING_SECRET = 'test-signing-secret-at-least-32-bytes-long!!';

function makeConfig(overrides: Partial<Syndik8Config> = {}): Syndik8Config {
  return {
    publication: {
      name: 'Joe Paravisini',
      siteUrl: 'https://joeparavisini.com',
      publicBaseUrl: 'https://joeparavisini.com/newsletter',
      basePath: '/newsletter',
      fromName: 'Joe Paravisini',
      fromEmail: 'newsletter@joeparavisini.com',
      replyTo: 'joe@joeparavisini.com',
      ownerEmail: 'joe@joeparavisini.com',
    },
    transport: {
      provider: 'resend',
      batchSize: 50,
      maxRetries: 3,
      softBounceThreshold: 3,
    },
    subscribe: {
      requireTurnstile: false,
      unconfirmedTtlDays: 7,
    },
    feeds: [],
    ...overrides,
  };
}

function makeEnv(db: D1Database): Syndik8Env {
  return {
    DB: db,
    ADMIN_API_KEY: 'admin-secret',
    SIGNING_SECRET,
    RESEND_API_KEY: 're_test_key',
    RESEND_WEBHOOK_SECRET: 'whsec_dGVzdA==',
  };
}

function makeRss(
  items: Array<{
    guid: string;
    title: string;
    link: string;
    content?: string;
    description?: string;
    categories?: string[];
  }>,
): string {
  const xmlItems = items
    .map((item) => {
      const cats = (item.categories ?? []).map((c) => `<category>${c}</category>`).join('');
      const content = item.content
        ? `<content:encoded><![CDATA[${item.content}]]></content:encoded>`
        : '';
      const desc = item.description
        ? `<description><![CDATA[${item.description}]]></description>`
        : '';
      return `<item><guid>${item.guid}</guid><title>${item.title}</title><link>${item.link}</link>${desc}${content}${cats}</item>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Joe Paravisini</title>
    <link>https://joeparavisini.com/writing</link>
    ${xmlItems}
  </channel>
</rss>`;
}

class MockTransport implements EmailTransport {
  readonly provider = 'resend' as const;
  readonly singleCalls: OutboundEmail[] = [];
  readonly batchCalls: OutboundEmail[][] = [];
  singleHandler?: (email: OutboundEmail) => SendResult;
  batchHandler?: (emails: OutboundEmail[]) => SendResult[];

  async sendSingle(email: OutboundEmail): Promise<SendResult> {
    this.singleCalls.push(email);
    if (this.singleHandler) {
      return this.singleHandler(email);
    }
    return {
      idempotencyKey: email.idempotencyKey,
      ok: true,
      providerMessageId: `msg_single_${this.singleCalls.length}`,
    };
  }

  async sendBatch(emails: OutboundEmail[]): Promise<SendResult[]> {
    this.batchCalls.push(emails);
    if (this.batchHandler) {
      return this.batchHandler(emails);
    }
    return emails.map((e, i) => ({
      idempotencyKey: e.idempotencyKey,
      ok: true,
      providerMessageId: `msg_batch_${this.batchCalls.length}_${i + 1}`,
    }));
  }

  async verifyAndParseWebhook(): Promise<{ kind: 'ignore' }> {
    return { kind: 'ignore' };
  }
}

describe('channels & background jobs', () => {
  let db: TestD1Database;
  let env: Syndik8Env;
  let transport: MockTransport;

  beforeEach(() => {
    db = createTestD1();
    env = makeEnv(db);
    transport = new MockTransport();
  });

  afterEach(() => {
    db.close();
  });

  it('seeds feed on first poll without creating sends or emailing historical posts, and honors ETag/304 & pollInterval', async () => {
    const feedConfig = {
      id: 'writing',
      url: 'https://joeparavisini.com/writing/rss.xml',
      mode: 'draft' as const,
      pollIntervalMinutes: 15,
      seedOnFirstPoll: true,
    };
    const config = makeConfig({ feeds: [feedConfig] });

    const rssV1 = makeRss([
      {
        guid: 'old-1',
        title: 'Old Post 1',
        link: 'https://joeparavisini.com/writing/old-1',
        content: '<p>Historical post 1</p>',
      },
      {
        guid: 'old-2',
        title: 'Old Post 2',
        link: 'https://joeparavisini.com/writing/old-2',
        content: '<p>Historical post 2</p>',
      },
    ]);

    const seenHeaders: Headers[] = [];
    let fetchCount = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      fetchCount++;
      seenHeaders.push(new Headers(init?.headers));
      if (fetchCount === 1) {
        return new Response(rssV1, {
          status: 200,
          headers: {
            etag: '"etag-v1"',
            'last-modified': 'Tue, 10 Mar 2026 10:00:00 GMT',
          },
        });
      }
      return new Response(null, { status: 304 });
    };

    const t0 = new Date('2026-03-10T12:00:00.000Z');
    const first = await pollSingleFeed(feedConfig, config, env, {
      db,
      transport,
      fetchImpl,
      now: t0,
    });

    expect(first).toMatchObject({
      feedId: 'writing',
      seeded: 2,
      discovered: 2,
      queued: 0,
      skipped: 0,
    });
    expect(transport.singleCalls).toHaveLength(0);
    expect(await listSendsWithStats(db)).toHaveLength(0);

    const stateAfterSeed = await getFeedState(db, 'writing');
    expect(stateAfterSeed?.seededAt).toBe(t0.toISOString());
    expect(stateAfterSeed?.etag).toBe('"etag-v1"');

    // Within pollIntervalMinutes (5 min later): throttled without fetching
    const t5 = new Date('2026-03-10T12:05:00.000Z');
    const throttled = await pollSingleFeed(feedConfig, config, env, {
      db,
      transport,
      fetchImpl,
      now: t5,
    });
    expect(throttled.throttled).toBe(true);
    expect(fetchCount).toBe(1);

    // After pollIntervalMinutes (20 min later): sends conditional headers and handles 304
    const t20 = new Date('2026-03-10T12:20:00.000Z');
    const notMod = await pollSingleFeed(feedConfig, config, env, {
      db,
      transport,
      fetchImpl,
      now: t20,
    });
    expect(notMod.notModified).toBe(true);
    expect(fetchCount).toBe(2);
    expect(seenHeaders[1]?.get('if-none-match')).toBe('"etag-v1"');
    expect(seenHeaders[1]?.get('if-modified-since')).toBe('Tue, 10 Mar 2026 10:00:00 GMT');
  });

  it('applies category include/exclude filters and sends owner preview with signed approve/cancel URLs in draft mode', async () => {
    const feedConfig = {
      id: 'writing',
      url: 'https://joeparavisini.com/writing/rss.xml',
      mode: 'draft' as const,
      includeCategories: ['engineering', 'essays'],
      excludeCategories: ['linklog'],
      targetTags: ['engineering'],
    };
    const config = makeConfig({ feeds: [feedConfig] });

    await adminUpsertSubscriber(db, {
      email: 'ada@example.com',
      status: 'active',
      tags: ['engineering'],
    });

    const t0 = new Date('2026-03-10T12:00:00.000Z');
    await seedFeed(feedConfig, db, async () => new Response(makeRss([]), { status: 200 }), t0);

    const rssV2 = makeRss([
      {
        guid: 'skip-no-match',
        title: 'Personal Photo',
        link: 'https://joeparavisini.com/writing/photo',
        content: '<p>Photo</p>',
        categories: ['photography'],
      },
      {
        guid: 'skip-excluded',
        title: 'Quick Link',
        link: 'https://joeparavisini.com/writing/link',
        content: '<p>Link</p>',
        categories: ['Engineering', 'Linklog'],
      },
      {
        guid: 'match-post',
        title: 'Deep Engineering Post',
        link: 'https://joeparavisini.com/writing/deep',
        content: '<p>Hello <a href="/about">world</a></p>',
        categories: ['Engineering'],
      },
    ]);

    const t1 = new Date('2026-03-10T12:30:00.000Z');
    const [pollRes] = await pollFeeds(config, env, {
      db,
      transport,
      fetchImpl: async () => new Response(rssV2, { status: 200 }),
      now: t1,
      force: true,
    });

    expect(pollRes).toMatchObject({
      feedId: 'writing',
      discovered: 3,
      queued: 1,
      skipped: 2,
    });

    expect((await findFeedItem(db, 'writing', 'skip-no-match'))?.status).toBe('skipped');
    expect((await findFeedItem(db, 'writing', 'skip-excluded'))?.status).toBe('skipped');

    const queuedItem = requireDefined(
      await findFeedItem(db, 'writing', 'match-post'),
      'queuedItem',
    );
    expect(queuedItem.status).toBe('queued');
    const queuedSendId = requireDefined(queuedItem.sendId, 'queuedItem.sendId');

    const send = requireDefined(await getSendById(db, queuedSendId), 'send');
    expect(send.status).toBe('draft');
    expect(send.ownerNotifiedAt).toBe(t1.toISOString());
    expect(send.bodyHtml).toContain('https://joeparavisini.com/about');

    // Verify owner preview email received valid HMAC-signed approve & cancel tokens
    expect(transport.singleCalls).toHaveLength(1);
    const previewEmail = requireDefined(transport.singleCalls[0], 'previewEmail');
    expect(previewEmail.to).toBe('joe@joeparavisini.com');
    expect(previewEmail.subject).toBe('[Preview] Deep Engineering Post');

    const approveMatch = /\/owner\/sends\/([^/]+)\/approve\?token=([^"&\s]+)/.exec(
      previewEmail.text,
    );
    const cancelMatch = /\/owner\/sends\/([^/]+)\/cancel\?token=([^"&\s]+)/.exec(previewEmail.text);
    const approveTokenRaw = requireDefined(approveMatch?.[2], 'approveMatch[2]');
    const cancelTokenRaw = requireDefined(cancelMatch?.[2], 'cancelMatch[2]');

    const approveVerify = await verifyToken(decodeURIComponent(approveTokenRaw), SIGNING_SECRET, {
      expectedAction: 'owner_approve',
      expectedSendId: send.id,
      now: t1,
    });
    expect(approveVerify.ok).toBe(true);

    const cancelVerify = await verifyToken(decodeURIComponent(cancelTokenRaw), SIGNING_SECRET, {
      expectedAction: 'owner_cancel',
      expectedSendId: send.id,
      now: t1,
    });
    expect(cancelVerify.ok).toBe(true);
  });

  it('handles auto mode grace window and re-fetches feed to capture last-minute edits before publishing', async () => {
    const feedConfig = {
      id: 'writing',
      url: 'https://joeparavisini.com/writing/rss.xml',
      mode: 'auto' as const,
      graceWindowMinutes: 30,
    };
    const config = makeConfig({ feeds: [feedConfig] });

    await adminUpsertSubscriber(db, {
      email: 'reader@example.com',
      status: 'active',
    });

    const t0 = new Date('2026-03-10T12:00:00.000Z');
    await seedFeed(feedConfig, db, async () => new Response(makeRss([]), { status: 200 }), t0);

    let feedXml = makeRss([
      {
        guid: 'post-auto',
        title: 'Original Title (Typo)',
        link: 'https://joeparavisini.com/writing/post-auto',
        content: '<p>Draft body with a typo.</p>',
      },
    ]);

    const t1 = new Date('2026-03-10T12:20:00.000Z');
    await pollFeeds(config, env, {
      db,
      transport,
      fetchImpl: async () => new Response(feedXml, { status: 200 }),
      now: t1,
      force: true,
    });

    const item = requireDefined(await findFeedItem(db, 'writing', 'post-auto'), 'item');
    const sendBefore = requireDefined(
      await getSendById(db, requireDefined(item.sendId, 'item.sendId')),
      'sendBefore',
    );
    expect(sendBefore.status).toBe('scheduled');
    expect(sendBefore.scheduledFor).toBe('2026-03-10T12:50:00.000Z');
    expect(transport.singleCalls[0]?.subject).toBe('[Scheduled] Original Title (Typo)');

    // 10 minutes before grace window ends: not yet due
    const early = await promoteScheduledSends(config, env, {
      db,
      fetchImpl: async () => new Response(feedXml, { status: 200 }),
      now: new Date('2026-03-10T12:40:00.000Z'),
    });
    expect(early.promoted).toHaveLength(0);

    // Author fixes typo during the grace window
    feedXml = makeRss([
      {
        guid: 'post-auto',
        title: 'Corrected Final Title',
        link: 'https://joeparavisini.com/writing/post-auto',
        content: '<p>Polished body after edit.</p>',
      },
    ]);

    // After grace window elapses: re-fetches, updates send content, and enqueues delivery
    const tDue = new Date('2026-03-10T12:51:00.000Z');
    const promoted = await promoteScheduledSends(config, env, {
      db,
      fetchImpl: async () => new Response(feedXml, { status: 200 }),
      now: tDue,
    });

    expect(promoted.refreshed).toEqual([sendBefore.id]);
    expect(promoted.promoted).toEqual([sendBefore.id]);
    expect(promoted.enqueued).toBe(1);

    const updatedSend = await getSendById(db, sendBefore.id);
    expect(updatedSend?.status).toBe('sending');
    expect(updatedSend?.subject).toBe('Corrected Final Title');
    expect(updatedSend?.bodyHtml).toContain('Polished body after edit.');
  });

  it('publishes sends via EmailChannel + custom ChannelAdapter and guards against republishing', async () => {
    const publishedItems: SyndicationItem[] = [];
    const customChannel: ChannelAdapter = {
      id: 'bluesky',
      async publish(item) {
        publishedItems.push(item);
      },
    };
    const failingChannel: ChannelAdapter = {
      id: 'mastodon',
      async publish() {
        throw new Error('Mastodon timeout');
      },
    };

    const config = makeConfig({ channels: [customChannel, failingChannel] });

    await adminUpsertSubscriber(db, {
      email: 'eng@example.com',
      status: 'active',
      tags: ['engineering'],
    });
    await adminUpsertSubscriber(db, {
      email: 'other@example.com',
      status: 'active',
      tags: ['design'],
    });

    const send = await createSend(db, {
      sourceType: 'manual',
      subject: 'Engineering Update',
      canonicalUrl: 'https://joeparavisini.com/writing/eng',
      bodyHtml: '<p>Hello engineering readers!</p>',
      bodyText: 'Hello engineering readers!',
      targetTags: ['engineering'],
      status: 'draft',
    });

    const result = await publishSend(send.id, { db, config });
    expect(result.send.status).toBe('sending');
    expect(result.send.startedAt).toBeTruthy();
    expect(result.enqueued).toBe(1);
    expect(publishedItems).toHaveLength(1);
    expect(publishedItems[0]?.title).toBe('Engineering Update');
    expect(publishedItems[0]?.tags).toEqual(['engineering']);
    expect(result.channelErrors).toEqual([{ channelId: 'mastodon', error: 'Mastodon timeout' }]);

    // Guard: cannot republish a send that is already 'sending'
    await expect(publishSend(send.id, { db, config })).rejects.toThrow(/Cannot publish send/);
  });

  it('drains outbox in batches, skips mid-send unsubscribed users, handles backoff/permanent failure, and finalizes sends', async () => {
    const config = makeConfig({
      transport: {
        provider: 'resend',
        batchSize: 2,
        maxRetries: 2,
      },
    });

    const s1 = (
      await adminUpsertSubscriber(db, {
        email: 'a@example.com',
        status: 'active',
        metadata: { first_name: 'Alice' },
      })
    ).subscriber;
    const s2 = (
      await adminUpsertSubscriber(db, {
        email: 'b@example.com',
        status: 'active',
        metadata: { first_name: 'Bob' },
      })
    ).subscriber;
    const s3 = (
      await adminUpsertSubscriber(db, {
        email: 'c@example.com',
        status: 'active',
      })
    ).subscriber;

    const send = await createSend(db, {
      sourceType: 'manual',
      subject: 'Issue #1 for {{metadata.first_name | there}}',
      bodyHtml: '<p>Hi {{metadata.first_name | there}}!</p>',
      bodyText: 'Hi {{metadata.first_name | there}}!',
      status: 'draft',
    });

    const t0 = new Date('2026-03-10T14:00:00.000Z');
    await publishSend(send.id, { db, config, now: t0 });

    // s2 unsubscribes mid-campaign before drainOutbox runs
    await unsubscribeSubscriber(db, s2.id, t0);

    // Tick 1 (batchSize 2): s1 succeeds, s3 gets retryable 429 error
    transport.batchHandler = (emails) =>
      emails.map((email) => {
        if (email.to === s1.email) {
          return { idempotencyKey: email.idempotencyKey, ok: true, providerMessageId: 'msg-s1' };
        }
        return {
          idempotencyKey: email.idempotencyKey,
          ok: false,
          retryable: true,
          error: 'HTTP 429 rate limited',
        };
      });

    const tick1 = await drainOutbox(config, env, { db, transport, now: t0 });
    expect(tick1.claimed).toBe(2);
    expect(tick1.sent).toBe(1);
    expect(tick1.retried).toBe(1);
    expect(tick1.failed).toBe(0);
    expect(tick1.finalizedSendIds).toEqual([]);

    // Verify s1 received personalized content & valid RFC 8058 headers, and s2 was NEVER emailed
    const sentEmails = requireDefined(transport.batchCalls[0], 'sentEmails');
    expect(sentEmails.map((e) => e.to).sort()).toEqual([s1.email, s3.email]);
    const aliceEmail = requireDefined(
      sentEmails.find((e) => e.to === s1.email),
      'aliceEmail',
    );
    expect(aliceEmail.subject).toBe('Issue #1 for Alice');
    expect(aliceEmail.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(aliceEmail.headers?.Precedence).toBe('bulk');
    expect(aliceEmail.headers?.['List-Unsubscribe']).toMatch(
      /^<https:\/\/joeparavisini\.com\/newsletter\/unsubscribe\?token=v1\.[^.>]+\.[^.>]+>$/,
    );

    // 5 minutes later: still in exponential backoff (2^1 * 5 min = 10 min)
    const tickEarly = await drainOutbox(config, env, {
      db,
      transport,
      now: new Date('2026-03-10T14:05:00.000Z'),
    });
    expect(tickEarly.claimed).toBe(0);

    // 11 minutes later: s3 retries (attempt 2 == maxRetries 2) and permanently fails -> send finalized
    const tick2 = await drainOutbox(config, env, {
      db,
      transport,
      now: new Date('2026-03-10T14:11:00.000Z'),
    });
    expect(tick2.claimed).toBe(1);
    expect(tick2.failed).toBe(1);
    expect(tick2.finalizedSendIds).toEqual([send.id]);

    const stats = await getSendWithStats(db, send.id);
    expect(stats?.status).toBe('sent');
    expect(stats?.stats.sent).toBe(1);
    expect(stats?.stats.skipped).toBe(1);
    expect(stats?.stats.failed).toBe(1);
  });

  it('respects batchSize across multiple ticks and marks send failed on non-retryable total failure', async () => {
    const config = makeConfig({
      transport: {
        provider: 'resend',
        batchSize: 2,
        maxRetries: 5,
      },
    });
    const t0 = new Date('2026-03-10T15:00:00.000Z');

    await adminUpsertSubscriber(db, { email: 'u1@example.com', status: 'active' }, t0);
    await adminUpsertSubscriber(db, { email: 'u2@example.com', status: 'active' }, t0);
    await adminUpsertSubscriber(db, { email: 'u3@example.com', status: 'active' }, t0);

    const send = await createSend(
      db,
      {
        sourceType: 'manual',
        subject: 'Chunked Send',
        bodyHtml: '<p>Hello</p>',
        bodyText: 'Hello',
        status: 'draft',
      },
      t0,
    );
    await publishSend(send.id, { db, config, now: t0 });

    const firstBatch = await drainOutbox(config, env, { db, transport, now: t0 });
    expect(firstBatch.claimed).toBe(2);
    expect(firstBatch.sent).toBe(2);
    expect(firstBatch.finalizedSendIds).toEqual([]);

    const secondBatch = await drainOutbox(config, env, { db, transport, now: t0 });
    expect(secondBatch.claimed).toBe(1);
    expect(secondBatch.sent).toBe(1);
    expect(secondBatch.finalizedSendIds).toEqual([send.id]);

    // Non-retryable error marks delivery failed immediately and finalizes send as 'failed'
    const failSend = await createSend(
      db,
      {
        sourceType: 'manual',
        subject: 'Bad Payload',
        bodyHtml: '<p>Oops</p>',
        bodyText: 'Oops',
        status: 'draft',
      },
      t0,
    );
    await publishSend(failSend.id, {
      db,
      config: makeConfig({ transport: { provider: 'resend', batchSize: 10 } }),
      now: t0,
    });

    transport.batchHandler = (emails) =>
      emails.map((e) => ({
        idempotencyKey: e.idempotencyKey,
        ok: false,
        retryable: false,
        error: 'HTTP 400 validation_error',
      }));

    const failTick = await drainOutbox(
      makeConfig({ transport: { provider: 'resend', batchSize: 10 } }),
      env,
      { db, transport, now: t0 },
    );
    expect(failTick.failed).toBe(3);
    expect(failTick.retried).toBe(0);
    expect(failTick.finalizedSendIds).toEqual([failSend.id]);
    expect((await getSendById(db, failSend.id))?.status).toBe('failed');
  });

  it('prunes expired pending subscribers and orchestrates full runCronTick', async () => {
    const feedConfig = {
      id: 'writing',
      url: 'https://joeparavisini.com/writing/rss.xml',
      mode: 'auto' as const,
      graceWindowMinutes: 0,
      seedOnFirstPoll: false,
    };
    const config = makeConfig({ feeds: [feedConfig] });

    const oldDate = new Date('2026-03-01T00:00:00.000Z');
    const now = new Date('2026-03-10T12:00:00.000Z');

    await upsertPending(db, { email: 'stale@example.com', now: oldDate });
    await upsertPending(db, {
      email: 'fresh@example.com',
      now: new Date('2026-03-08T00:00:00.000Z'),
    });
    await adminUpsertSubscriber(db, { email: 'active@example.com', status: 'active' }, oldDate);

    // Direct prune check
    const rss = makeRss([
      {
        guid: 'cron-post',
        title: 'Cron Post',
        link: 'https://joeparavisini.com/writing/cron-post',
        content: '<p>Delivered in a single cron tick!</p>',
      },
    ]);

    const tick = await runCronTick(config, env, {
      db,
      transport,
      fetchImpl: async () => new Response(rss, { status: 200 }),
      now,
      forcePoll: true,
    });

    expect(tick.feeds).toHaveLength(1);
    expect(tick.feeds[0]?.queued).toBe(1);
    expect(tick.promoted.promoted).toHaveLength(1);
    expect(tick.outbox.sent).toBe(1);
    expect(tick.outbox.finalizedSendIds).toHaveLength(1);
    expect(tick.pruned.deleted).toBe(1);

    expect(await findByEmail(db, 'stale@example.com')).toBeNull();
    expect(await findByEmail(db, 'fresh@example.com')).not.toBeNull();
    expect(await findByEmail(db, 'active@example.com')).not.toBeNull();

    // Direct prunePendingSubscribers returns 0 now that stale row is gone
    const secondPrune = await prunePendingSubscribers(config, db, now);
    expect(secondPrune).toEqual({ deleted: 0, ttlDays: 7 });
  });
});
