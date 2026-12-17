import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Syndik8Config, Syndik8Env } from '../src/config.js';
import { verifyToken } from '../src/crypto.js';
import {
  claimPendingDeliveries,
  enqueueDeliveriesForSend,
  findByEmail,
  insertWebhookEventIdempotent,
  markDeliveryRetryOrFailed,
  markDeliverySent,
  updateSendStatus,
  upsertFeedState,
} from '../src/db/queries.js';
import { type AdminHandlerDeps, registerAdminRoutes } from '../src/handlers/admin.js';
import { Router } from '../src/router.js';
import type { EmailTransport, OutboundEmail, SendResult } from '../src/transports/interface.js';
import { requireDefined } from './helpers/assert.js';
import { type TestD1Database, createTestD1 } from './helpers/d1.js';

const ADMIN_KEY = 'super-secret-admin-api-key-12345';
const SIGNING_SECRET = 'signing-secret-must-be-at-least-32-bytes-long!';
const FIXED_NOW = new Date('2026-06-01T12:00:00.000Z');
const DUMMY_CTX = {} as ExecutionContext;

function makeConfig(overrides: Partial<Syndik8Config> = {}): Syndik8Config {
  return {
    publication: {
      name: 'Joe Paravisini',
      siteUrl: 'https://joeparavisini.com',
      publicBaseUrl: 'https://joeparavisini.com/newsletter',
      basePath: '',
      fromName: 'Joe Paravisini',
      fromEmail: 'newsletter@joeparavisini.com',
      replyTo: 'joe@joeparavisini.com',
      ownerEmail: 'joe@joeparavisini.com',
    },
    transport: {
      provider: 'resend',
    },
    feeds: [
      {
        id: 'writing',
        url: 'https://joeparavisini.com/writing/rss.xml',
        mode: 'draft',
        renderMode: 'full',
      },
      {
        id: 'notes',
        url: 'https://joeparavisini.com/notes/atom.xml',
        mode: 'auto',
        graceWindowMinutes: 45,
        renderMode: 'excerpt',
      },
    ],
    ...overrides,
  };
}

interface TestHarness {
  db: TestD1Database;
  env: Syndik8Env;
  config: Syndik8Config;
  router: Router<Syndik8Env>;
  sentEmails: OutboundEmail[];
  transport: EmailTransport;
  deps: AdminHandlerDeps;
  req: (
    method: string,
    path: string,
    options?: {
      body?: unknown;
      rawBody?: string;
      headers?: Record<string, string>;
      auth?: string | null;
    },
  ) => Promise<Response>;
}

const openDbs: TestD1Database[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
});

function createHarness(configOverrides: Partial<Syndik8Config> = {}): TestHarness {
  const db = createTestD1();
  openDbs.push(db);

  const config = makeConfig(configOverrides);
  const env: Syndik8Env = {
    DB: db,
    ADMIN_API_KEY: ADMIN_KEY,
    SIGNING_SECRET,
    RESEND_API_KEY: 're_test',
    RESEND_WEBHOOK_SECRET: 'whsec_dGVzdA==',
  };

  const sentEmails: OutboundEmail[] = [];
  const transport: EmailTransport = {
    provider: 'resend',
    sendSingle: vi.fn(async (email: OutboundEmail): Promise<SendResult> => {
      sentEmails.push(email);
      return {
        idempotencyKey: email.idempotencyKey,
        ok: true,
        providerMessageId: `msg_${sentEmails.length}`,
      };
    }),
    sendBatch: vi.fn(async (emails: OutboundEmail[]): Promise<SendResult[]> => {
      return emails.map((email) => {
        sentEmails.push(email);
        return {
          idempotencyKey: email.idempotencyKey,
          ok: true,
          providerMessageId: `msg_${sentEmails.length}`,
        };
      });
    }),
    verifyAndParseWebhook: vi.fn(async () => ({ kind: 'ignore' as const })),
  };

  const deps: AdminHandlerDeps = {
    transport,
    now: () => FIXED_NOW,
    publishSend: vi.fn(async (sendId: string) => {
      const updated = await updateSendStatus(db, sendId, 'sending', {
        expectedStatuses: ['draft', 'scheduled'],
        now: FIXED_NOW,
      });
      if (!updated) {
        throw new Error(`Cannot publish send ${sendId}`);
      }
      const enqueued = await enqueueDeliveriesForSend(db, sendId, { now: FIXED_NOW });
      return { send: updated, enqueued };
    }),
    pollFeeds: vi.fn(async (feedId?: string) => {
      const targetFeeds = feedId
        ? (config.feeds ?? []).filter((f) => f.id === feedId)
        : (config.feeds ?? []);
      return targetFeeds.map((f) => ({
        feedId: f.id,
        discovered: 2,
        queued: 1,
        skipped: 1,
        seeded: 0,
      }));
    }),
    seedFeed: vi.fn(async (feedId: string) => ({
      feedId,
      seeded: 12,
    })),
  };

  const router = new Router<Syndik8Env>(config.publication.basePath);
  registerAdminRoutes(router, config, deps);

  const req: TestHarness['req'] = async (method, path, options = {}) => {
    const headers = new Headers(options.headers);
    if (options.auth === undefined) {
      headers.set('authorization', `Bearer ${ADMIN_KEY}`);
    } else if (options.auth !== null) {
      headers.set('authorization', options.auth);
    }

    let body: string | undefined;
    if (options.rawBody !== undefined) {
      body = options.rawBody;
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json');
      }
    }

    const request = new Request(`https://joeparavisini.com${path}`, {
      method,
      headers,
      body,
    });
    return router.handle(request, env, DUMMY_CTX);
  };

  return { db, env, config, router, sentEmails, transport, deps, req };
}

describe('Admin API authentication', () => {
  it('rejects missing, malformed, and invalid Bearer tokens with 401 across all admin endpoints', async () => {
    const h = createHarness();

    const endpoints: Array<[string, string]> = [
      ['GET', '/api/subscribers'],
      ['POST', '/api/subscribers'],
      ['POST', '/api/subscribers/import'],
      ['GET', '/api/subscribers/export'],
      ['GET', '/api/sends'],
      ['POST', '/api/sends'],
      ['GET', '/api/feeds'],
      ['POST', '/api/feeds/poll'],
      ['POST', '/api/feeds/writing/seed'],
    ];

    for (const [method, path] of endpoints) {
      const noAuth = await h.req(method, path, { auth: null });
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers.get('www-authenticate')).toBe('Bearer');

      const badAuth = await h.req(method, path, { auth: 'Bearer wrong-key' });
      expect(badAuth.status).toBe(401);

      const basicAuth = await h.req(method, path, { auth: `Basic ${ADMIN_KEY}` });
      expect(basicAuth.status).toBe(401);
    }
  });
});

describe('Admin API — Subscribers', () => {
  it('supports POST, GET (filters + pagination), PATCH, and DELETE lifecycle', async () => {
    const h = createHarness();

    // Create active subscriber directly (bypasses Turnstile)
    const addRes = await h.req('POST', '/api/subscribers', {
      body: {
        email: 'Ada@Example.COM',
        tags: ['engineering', 'writing'],
        metadata: { first_name: 'Ada' },
        source: 'cli',
      },
    });
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as {
      subscriber: {
        id: string;
        email: string;
        status: string;
        tags: string[];
        metadata: Record<string, string>;
      };
      confirmationSent: boolean;
    };
    expect(added.subscriber.email).toBe('ada@example.com');
    expect(added.subscriber.status).toBe('active');
    expect(added.subscriber.tags).toEqual(['engineering', 'writing']);
    expect(added.subscriber.metadata).toEqual({ first_name: 'Ada' });
    expect(added.confirmationSent).toBe(false);
    expect(h.sentEmails).toHaveLength(0);

    // Create pending subscriber with sendConfirmation: true
    const pendingRes = await h.req('POST', '/api/subscribers', {
      body: {
        email: 'grace@example.com',
        status: 'pending',
        metadata: { first_name: 'Grace' },
        sendConfirmation: true,
      },
    });
    expect(pendingRes.status).toBe(201);
    const pendingBody = (await pendingRes.json()) as {
      subscriber: { id: string; status: string };
      confirmationSent: boolean;
    };
    expect(pendingBody.subscriber.status).toBe('pending');
    expect(pendingBody.confirmationSent).toBe(true);
    expect(h.sentEmails).toHaveLength(1);
    const confirmEmail = requireDefined(h.sentEmails[0], 'confirmEmail');
    expect(confirmEmail.to).toBe('grace@example.com');

    // Verify signed confirmation token in email link
    const tokenMatch = /\/confirm\?token=([^"&<\s]+)/.exec(confirmEmail.text);
    const rawConfirmToken = requireDefined(tokenMatch?.[1], 'confirm token match');
    const verified = await verifyToken(decodeURIComponent(rawConfirmToken), SIGNING_SECRET, {
      expectedAction: 'confirm',
      now: FIXED_NOW,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok && verified.payload.action === 'confirm') {
      expect(verified.payload.subscriberId).toBe(pendingBody.subscriber.id);
    }

    // List with filters: status, tag, q, limit, offset
    const listActive = await h.req(
      'GET',
      '/api/subscribers?status=active&tag=engineering&q=ada&limit=10&offset=0',
    );
    expect(listActive.status).toBe(200);
    const listBody = (await listActive.json()) as {
      subscribers: Array<{ id: string; email: string }>;
      total: number;
      limit: number;
      offset: number;
    };
    expect(listBody.total).toBe(1);
    expect(listBody.subscribers).toHaveLength(1);
    expect(requireDefined(listBody.subscribers[0], 'listBody.subscribers[0]').email).toBe(
      'ada@example.com',
    );

    // Patch subscriber tags, metadata, and status (manual suppress)
    const patchRes = await h.req('PATCH', `/api/subscribers/${added.subscriber.id}`, {
      body: {
        tags: ['vip'],
        metadata: { first_name: 'Ada', role: 'founder' },
        status: 'complained',
      },
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      subscriber: {
        status: string;
        tags: string[];
        metadata: Record<string, string>;
        suppressedAt: string | null;
      };
    };
    expect(patched.subscriber.status).toBe('complained');
    expect(patched.subscriber.tags).toEqual(['vip']);
    expect(patched.subscriber.metadata).toEqual({ first_name: 'Ada', role: 'founder' });
    expect(patched.subscriber.suppressedAt).toBeTruthy();

    // Delete subscriber (GDPR hard delete)
    const delRes = await h.req('DELETE', `/api/subscribers/${added.subscriber.id}`);
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({
      ok: true,
      deleted: true,
      id: added.subscriber.id,
    });

    // Deleting again returns 404
    const delAgain = await h.req('DELETE', `/api/subscribers/${added.subscriber.id}`);
    expect(delAgain.status).toBe(404);
  });

  it('imports JSON and CSV preserving suppression states and exports RFC 4180 CSV & JSON', async () => {
    const h = createHarness();

    // Seed an already bounced subscriber first
    await h.req('POST', '/api/subscribers', {
      body: { email: 'bounced@example.com', status: 'bounced' },
    });

    // JSON import matching CLI client payload: { subscribers: [...] }
    const importJsonRes = await h.req('POST', '/api/subscribers/import', {
      body: {
        subscribers: [
          {
            email: 'bounced@example.com',
            status: 'active', // Must NOT unsuppress existing bounced row!
            tags: ['imported'],
            metadata: { first_name: 'Bounce' },
          },
          {
            email: 'active1@example.com',
            status: 'active',
            tags: ['writing', 'eng'],
            metadata: { first_name: 'Alice', note: 'hello, "world"' },
            source: 'csv-import',
            createdAt: '2025-01-15T00:00:00.000Z',
          },
          {
            email: 'unsub1@example.com',
            status: 'unsubscribed',
            tags: [],
            metadata: {},
          },
          {
            email: 'not-an-email',
            status: 'active',
            tags: [],
            metadata: {},
          },
        ],
      },
    });
    expect(importJsonRes.status).toBe(200);
    const importJson = (await importJsonRes.json()) as {
      imported: number;
      updated: number;
      skipped: number;
      preservedSuppressed: number;
      errors: Array<{ email: string; error: string }>;
    };
    expect(importJson.imported).toBe(2);
    expect(importJson.updated).toBe(1);
    expect(importJson.skipped).toBe(1);
    expect(importJson.preservedSuppressed).toBe(1);
    expect(importJson.errors).toHaveLength(1);
    expect(requireDefined(importJson.errors[0], 'importJson.errors[0]').email).toBe('not-an-email');

    // Verify bounced subscriber remained bounced
    const bouncedRow = await findByEmail(h.db, 'bounced@example.com');
    expect(bouncedRow?.status).toBe('bounced');

    // Raw text/csv import with quoted fields and extra metadata column
    const csvPayload = [
      'email,status,tags,metadata,source,created_at,first_name',
      'csvuser@example.com,active,"writing,design","{""company"":""Acme, Inc.""}",csv,2025-02-01T00:00:00.000Z,Linus',
      'complained@example.com,complained,,,,2025-02-02T00:00:00.000Z,Carl',
    ].join('\r\n');

    const importCsvRes = await h.req('POST', '/api/subscribers/import', {
      rawBody: csvPayload,
      headers: { 'content-type': 'text/csv' },
    });
    expect(importCsvRes.status).toBe(200);
    const importCsv = (await importCsvRes.json()) as { imported: number; skipped: number };
    expect(importCsv.imported).toBe(2);
    expect(importCsv.skipped).toBe(0);

    const csvUser = await findByEmail(h.db, 'csvuser@example.com');
    expect(csvUser?.tags).toEqual(['writing', 'design']);
    expect(csvUser?.metadata).toEqual({ company: 'Acme, Inc.', first_name: 'Linus' });

    // Export as CSV
    const exportCsvRes = await h.req('GET', '/api/subscribers/export?format=csv');
    expect(exportCsvRes.status).toBe(200);
    expect(exportCsvRes.headers.get('content-type')).toContain('text/csv');
    const exportedCsv = await exportCsvRes.text();
    expect(exportedCsv).toContain('email,status,tags,metadata,source,created_at');
    expect(exportedCsv).toContain('active1@example.com,active,"writing,eng"');
    expect(exportedCsv).toContain('complained@example.com,complained');

    // Export as JSON
    const exportJsonRes = await h.req('GET', '/api/subscribers/export?format=json');
    expect(exportJsonRes.status).toBe(200);
    const exportedJson = (await exportJsonRes.json()) as { subscribers: Array<{ email: string }> };
    expect(exportedJson.subscribers).toHaveLength(5);
  });
});

describe('Admin API — Sends', () => {
  it('creates draft/scheduled/immediate sends from Markdown + frontmatter or HTML and returns counts matching CLI', async () => {
    const h = createHarness();

    // Add 2 active subscribers
    const sub1Res = await h.req('POST', '/api/subscribers', {
      body: { email: 'reader1@example.com', tags: ['writing'], metadata: { first_name: 'Reader' } },
    });
    const sub1 = ((await sub1Res.json()) as { subscriber: { id: string } }).subscriber;
    await h.req('POST', '/api/subscribers', {
      body: { email: 'reader2@example.com', tags: ['writing'] },
    });

    // 1. Create draft from Markdown with frontmatter fallback + XSS sanitization + relative URL resolution
    const markdown = [
      '---',
      'title: Deep Dive on Workers',
      'url: https://joeparavisini.com/writing/workers',
      'tags: [writing]',
      '---',
      '',
      'Hello {{metadata.first_name | friend}}! Read [more](/writing/more).',
      '',
      '<script>alert("xss")</script>',
    ].join('\n');

    const draftRes = await h.req('POST', '/api/sends', {
      body: {
        markdown,
        mode: 'draft',
      },
    });
    expect(draftRes.status).toBe(201);
    const draftBody = (await draftRes.json()) as {
      send: {
        id: string;
        subject: string;
        canonicalUrl: string;
        targetTags: string[];
        status: string;
        bodyHtml: string;
        bodyText: string;
      };
    };
    expect(draftBody.send.subject).toBe('Deep Dive on Workers');
    expect(draftBody.send.canonicalUrl).toBe('https://joeparavisini.com/writing/workers');
    expect(draftBody.send.targetTags).toEqual(['writing']);
    expect(draftBody.send.status).toBe('draft');
    expect(draftBody.send.bodyHtml).not.toContain('<script>');
    expect(draftBody.send.bodyHtml).toContain('https://joeparavisini.com/writing/more');

    // 2. Test send (defaults to ownerEmail when body is empty)
    const testRes = await h.req('POST', `/api/sends/${draftBody.send.id}/test`);
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toEqual({
      ok: true,
      to: 'joe@joeparavisini.com',
      providerMessageId: 'msg_1',
    });
    const testEmail = requireDefined(h.sentEmails[0], 'testEmail');
    expect(testEmail.subject).toBe('[Test] Deep Dive on Workers');
    expect(testEmail.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

    // 3. Approve draft -> calls deps.publishSend and enqueues deliveries
    const approveRes = await h.req('POST', `/api/sends/${draftBody.send.id}/approve`);
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as {
      ok: boolean;
      send: { status: string };
      enqueued: number;
    };
    expect(approveBody.ok).toBe(true);
    expect(approveBody.send.status).toBe('sending');
    expect(approveBody.enqueued).toBe(2);

    // Approving again -> 409 Conflict
    const approveAgain = await h.req('POST', `/api/sends/${draftBody.send.id}/approve`);
    expect(approveAgain.status).toBe(409);

    // Simulate 1 sent + 1 failed delivery and webhook events to verify counts breakdown
    const claimed = await claimPendingDeliveries(h.db, 10, { now: FIXED_NOW });
    expect(claimed).toHaveLength(2);
    const claimedFirst = requireDefined(claimed[0], 'claimed[0]');
    const claimedSecond = requireDefined(claimed[1], 'claimed[1]');
    await markDeliverySent(h.db, claimedFirst.delivery.id, 're_ok_1', FIXED_NOW);
    await markDeliveryRetryOrFailed(h.db, claimedSecond.delivery.id, '422 invalid', {
      retryable: false,
      now: FIXED_NOW,
    });
    await insertWebhookEventIdempotent(
      h.db,
      {
        provider: 'resend',
        providerEventId: 'evt_deliv_1',
        eventType: 'delivered',
        providerMessageId: 're_ok_1',
        subscriberId: sub1.id,
        sendId: draftBody.send.id,
        payload: {},
      },
      FIXED_NOW,
    );
    await insertWebhookEventIdempotent(
      h.db,
      {
        provider: 'resend',
        providerEventId: 'evt_open_1',
        eventType: 'opened',
        providerMessageId: 're_ok_1',
        subscriberId: sub1.id,
        sendId: draftBody.send.id,
        payload: {},
      },
      FIXED_NOW,
    );

    // GET /api/sends/:id -> { send, counts }
    const detailRes = await h.req('GET', `/api/sends/${draftBody.send.id}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      send: { id: string };
      counts: Record<string, number>;
    };
    expect(detail.counts).toEqual({
      pending: 0,
      sending: 0,
      sent: 1,
      failed: 1,
      skipped: 0,
      delivered: 1,
      bounced: 0,
      complained: 0,
      opened: 1,
      clicked: 0,
    });

    // POST /api/sends/:id/retry -> re-queues the failed delivery
    const retryRes = await h.req('POST', `/api/sends/${draftBody.send.id}/retry`);
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as {
      ok: boolean;
      retried: number;
      send: { status: string };
    };
    expect(retryBody.ok).toBe(true);
    expect(retryBody.retried).toBe(1);
    expect(retryBody.send.status).toBe('sending');

    // 4. Scheduled send + cancel
    const schedRes = await h.req('POST', '/api/sends', {
      body: {
        subject: 'Scheduled Issue',
        html: '<p>Full content for excerpt mode</p>',
        canonicalUrl: 'https://joeparavisini.com/writing/sched',
        renderMode: 'excerpt',
        mode: 'schedule',
        scheduledFor: '2026-06-02T15:00:00.000Z',
      },
    });
    expect(schedRes.status).toBe(201);
    const sched = (await schedRes.json()) as {
      send: { id: string; status: string; scheduledFor: string; bodyHtml: string };
    };
    expect(sched.send.status).toBe('scheduled');
    expect(sched.send.scheduledFor).toBe('2026-06-02T15:00:00.000Z');
    expect(sched.send.bodyHtml).toContain('Read on site');

    const cancelRes = await h.req('POST', `/api/sends/${sched.send.id}/cancel`);
    expect(cancelRes.status).toBe(200);
    expect(
      ((await cancelRes.json()) as { ok: boolean; send: { status: string } }).send.status,
    ).toBe('canceled');

    // Canceling a sending send -> 409 Conflict
    const cancelSending = await h.req('POST', `/api/sends/${draftBody.send.id}/cancel`);
    expect(cancelSending.status).toBe(409);

    // 5. Immediate mode: 'send' calls publishSend immediately
    const immediateRes = await h.req('POST', '/api/sends', {
      body: {
        subject: 'Immediate Broadcast',
        markdown: 'Hello immediate world!',
        mode: 'send',
      },
    });
    expect(immediateRes.status).toBe(201);
    const immediate = (await immediateRes.json()) as {
      send: { status: string };
      enqueued: number;
    };
    expect(immediate.send.status).toBe('sending');
    expect(immediate.enqueued).toBe(2);

    // GET /api/sends lists all 3 sends with counts
    const listRes = await h.req('GET', '/api/sends');
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as {
      sends: Array<{ id: string; counts: Record<string, number> }>;
    };
    expect(list.sends).toHaveLength(3);
    expect(list.sends.every((s) => typeof s.counts.sent === 'number')).toBe(true);
  });

  it('rejects invalid send inputs (unsafe canonicalUrl, missing content, missing scheduledFor)', async () => {
    const h = createHarness();

    const unsafeUrl = await h.req('POST', '/api/sends', {
      body: {
        subject: 'Bad URL',
        markdown: 'Hello',
        canonicalUrl: 'javascript:alert(1)',
        mode: 'draft',
      },
    });
    expect(unsafeUrl.status).toBe(400);

    const noBody = await h.req('POST', '/api/sends', {
      body: { subject: 'Empty', mode: 'draft' },
    });
    expect(noBody.status).toBe(400);

    const noScheduleTime = await h.req('POST', '/api/sends', {
      body: { subject: 'No time', markdown: 'Hi', mode: 'schedule' },
    });
    expect(noScheduleTime.status).toBe(400);
  });
});

describe('Admin API — Feeds & basePath support', () => {
  it('lists feeds merged with D1 state, polls feeds, and seeds a feed (with basePath)', async () => {
    const h = createHarness({
      publication: {
        name: 'Joe Paravisini',
        siteUrl: 'https://joeparavisini.com',
        publicBaseUrl: 'https://joeparavisini.com/newsletter',
        basePath: '/newsletter',
        fromName: 'Joe Paravisini',
        fromEmail: 'newsletter@joeparavisini.com',
        ownerEmail: 'joe@joeparavisini.com',
      },
    });

    await upsertFeedState(h.db, {
      feedId: 'writing',
      etag: '"etag-123"',
      lastModified: 'Mon, 01 Jun 2026 10:00:00 GMT',
      seededAt: '2026-05-01T00:00:00.000Z',
      lastPolledAt: '2026-06-01T11:45:00.000Z',
      lastError: null,
    });

    const listRes = await h.req('GET', '/newsletter/api/feeds');
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      feeds: Array<{
        id: string;
        mode: string;
        etag: string | null;
        seededAt: string | null;
        lastPolledAt: string | null;
      }>;
    };
    expect(listBody.feeds).toHaveLength(2);
    expect(listBody.feeds[0]).toMatchObject({
      id: 'writing',
      mode: 'draft',
      etag: '"etag-123"',
      seededAt: '2026-05-01T00:00:00.000Z',
      lastPolledAt: '2026-06-01T11:45:00.000Z',
    });
    expect(listBody.feeds[1]).toMatchObject({
      id: 'notes',
      mode: 'auto',
      etag: null,
      seededAt: null,
    });

    // Poll all feeds (empty body)
    const pollAllRes = await h.req('POST', '/newsletter/api/feeds/poll');
    expect(pollAllRes.status).toBe(200);
    const pollAll = (await pollAllRes.json()) as {
      ok: boolean;
      results: Array<{ feedId: string; discovered: number }>;
    };
    expect(pollAll.ok).toBe(true);
    expect(pollAll.results.map((r) => r.feedId)).toEqual(['writing', 'notes']);

    // Poll single feed
    const pollOneRes = await h.req('POST', '/newsletter/api/feeds/poll', {
      body: { feedId: 'writing' },
    });
    expect(pollOneRes.status).toBe(200);
    const pollOne = (await pollOneRes.json()) as {
      ok: boolean;
      results: Array<{ feedId: string }>;
    };
    expect(pollOne.results.map((r) => r.feedId)).toEqual(['writing']);

    // Poll unknown feed -> 404
    const pollUnknown = await h.req('POST', '/newsletter/api/feeds/poll', {
      body: { feedId: 'nonexistent' },
    });
    expect(pollUnknown.status).toBe(404);

    // Seed feed
    const seedRes = await h.req('POST', '/newsletter/api/feeds/writing/seed');
    expect(seedRes.status).toBe(200);
    expect(await seedRes.json()).toEqual({
      ok: true,
      feedId: 'writing',
      seeded: 12,
    });

    // Seed unknown feed -> 404
    const seedUnknown = await h.req('POST', '/newsletter/api/feeds/unknown/seed');
    expect(seedUnknown.status).toBe(404);
  });

  it('handles sendConfirmation defaults, test-send personalization/failure, and invalid import/export inputs', async () => {
    const h = createHarness();

    // sendConfirmation: true with omitted status defaults to pending and sends confirmation
    const defaultPending = await h.req('POST', '/api/subscribers', {
      body: { email: 'optin@example.com', sendConfirmation: true },
    });
    expect(defaultPending.status).toBe(201);
    const defaultPendingBody = (await defaultPending.json()) as {
      subscriber: { status: string };
      confirmationSent: boolean;
    };
    expect(defaultPendingBody.subscriber.status).toBe('pending');
    expect(defaultPendingBody.confirmationSent).toBe(true);

    // sendConfirmation: true with explicit status: 'active' does NOT send confirmation
    const explicitActive = await h.req('POST', '/api/subscribers', {
      body: {
        email: 'vip@example.com',
        status: 'active',
        metadata: { first_name: 'Ada' },
        sendConfirmation: true,
      },
    });
    expect(explicitActive.status).toBe(201);
    const explicitActiveBody = (await explicitActive.json()) as {
      subscriber: { status: string };
      confirmationSent: boolean;
    };
    expect(explicitActiveBody.subscriber.status).toBe('active');
    expect(explicitActiveBody.confirmationSent).toBe(false);

    // Create draft and test-send to existing subscriber (interpolates metadata & signs unsubscribe token)
    const created = await h.req('POST', '/api/sends', {
      body: {
        subject: 'Hi {{metadata.first_name | there}}',
        markdown: 'Welcome **{{metadata.first_name | friend}}**!',
        mode: 'draft',
      },
    });
    const sendId = ((await created.json()) as { send: { id: string } }).send.id;

    const testVip = await h.req('POST', `/api/sends/${sendId}/test`, {
      body: { to: 'vip@example.com' },
    });
    expect(testVip.status).toBe(200);
    const lastEmail = requireDefined(h.sentEmails[h.sentEmails.length - 1], 'lastEmail');
    expect(lastEmail.subject).toBe('[Test] Hi Ada');
    expect(lastEmail.html).toContain('Welcome <strong>Ada</strong>!');
    const unsubMatch = /\/unsubscribe\?token=([^"&<\s>]+)/.exec(
      lastEmail.headers?.['List-Unsubscribe'] ?? '',
    );
    const rawUnsubToken = requireDefined(unsubMatch?.[1], 'unsubscribe token match');
    const unsubVerified = await verifyToken(decodeURIComponent(rawUnsubToken), SIGNING_SECRET, {
      expectedAction: 'unsubscribe',
      now: FIXED_NOW,
    });
    expect(unsubVerified.ok).toBe(true);

    // Transport failure on test send returns 502
    vi.mocked(h.transport.sendSingle).mockResolvedValueOnce({
      idempotencyKey: 'x',
      ok: false,
      retryable: true,
      error: 'Resend 503',
    });
    const failedTest = await h.req('POST', `/api/sends/${sendId}/test`);
    expect(failedTest.status).toBe(502);

    // Invalid CSV import (missing email column) -> 400
    const badCsv = await h.req('POST', '/api/subscribers/import', {
      rawBody: 'name,status\nAda,active',
      headers: { 'content-type': 'text/csv' },
    });
    expect(badCsv.status).toBe(400);

    // Invalid export format -> 400
    const badExport = await h.req('GET', '/api/subscribers/export?format=xml');
    expect(badExport.status).toBe(400);
  });
});
