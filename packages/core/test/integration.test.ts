import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChannelAdapter, SyndicationItem } from '../src/channels/interface.js';
import { type Syndik8Config, type Syndik8Env, defineConfig } from '../src/config.js';
import { TURNSTILE_SITEVERIFY_URL } from '../src/crypto.js';
import { findByEmail } from '../src/db/queries.js';
import type {
  EmailProvider,
  EmailTransport,
  OutboundEmail,
  ParsedWebhookResult,
  SendResult,
} from '../src/transports/interface.js';
import { ResendTransport } from '../src/transports/resend.js';
import { createWorker } from '../src/worker.js';
import { requireDefined } from './helpers/assert.js';
import { type TestD1Database, createTestD1 } from './helpers/d1.js';

const BASE_URL = 'https://joeparavisini.com/newsletter';
const ADMIN_API_KEY = 'e2e-admin-secret-key-999';
const SIGNING_SECRET = 'e2e-signing-secret-with-at-least-32-bytes!!';
const TURNSTILE_SECRET = 'e2e-turnstile-secret';
const RESEND_WEBHOOK_SECRET = `whsec_${btoa('0123456789abcdef0123456789abcdef')}`;

const MOCK_CTX = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

function makeScheduledController(date: Date): ScheduledController {
  return {
    scheduledTime: date.getTime(),
    cron: '*/5 * * * *',
    noRetry() {},
  };
}

class RecordingTransport implements EmailTransport {
  readonly provider: EmailProvider = 'resend';
  readonly sent: OutboundEmail[] = [];
  private readonly verifier: ResendTransport;

  constructor(webhookSecret = RESEND_WEBHOOK_SECRET) {
    this.verifier = new ResendTransport({
      apiKey: 're_unused_in_recording_transport',
      webhookSecret,
    });
  }

  async sendSingle(email: OutboundEmail): Promise<SendResult> {
    this.sent.push(email);
    return {
      idempotencyKey: email.idempotencyKey,
      ok: true,
      providerMessageId: `msg_${this.sent.length}`,
    };
  }

  async sendBatch(emails: OutboundEmail[]): Promise<SendResult[]> {
    const out: SendResult[] = [];
    for (const email of emails) {
      out.push(await this.sendSingle(email));
    }
    return out;
  }

  async verifyAndParseWebhook(request: Request): Promise<ParsedWebhookResult> {
    return this.verifier.verifyAndParseWebhook(request);
  }
}

async function signSvixHeaders(
  secret: string,
  svixId: string,
  timestampSec: number,
  body: string,
): Promise<Record<string, string>> {
  const rawSecret = atob(secret.replace(/^whsec_/, ''));
  const keyBytes = Uint8Array.from(rawSecret, (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signedPayload = `${svixId}.${timestampSec}.${body}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signedPayload)),
  );
  let bin = '';
  for (const b of sig) bin += String.fromCharCode(b);
  return {
    'svix-id': svixId,
    'svix-timestamp': String(timestampSec),
    'svix-signature': `v1,${btoa(bin)}`,
    'content-type': 'application/json',
  };
}

function makeRssXml(
  items: Array<{ guid: string; title: string; link: string; html: string; category?: string }>,
): string {
  const rendered = items
    .map(
      (item) => `
    <item>
      <guid>${item.guid}</guid>
      <title>${item.title}</title>
      <link>${item.link}</link>
      <pubDate>Thu, 01 Jan 2026 12:00:00 GMT</pubDate>
      ${item.category ? `<category>${item.category}</category>` : ''}
      <content:encoded><![CDATA[${item.html}]]></content:encoded>
    </item>`,
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Joe Paravisini</title>
    <link>https://joeparavisini.com</link>
    <description>Writing</description>
    ${rendered}
  </channel>
</rss>`;
}

describe('syndik8 end-to-end worker integration (basePath: /newsletter)', () => {
  let db: TestD1Database;
  let env: Syndik8Env;
  let transport: RecordingTransport;
  let currentNow: Date;
  let rssBody: string;
  let possePublished: SyndicationItem[];
  let config: Syndik8Config;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === TURNSTILE_SITEVERIFY_URL) {
      return new Response(JSON.stringify({ success: true, 'error-codes': [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === 'https://joeparavisini.com/writing/rss.xml') {
      return new Response(rssBody, {
        status: 200,
        headers: { 'content-type': 'application/rss+xml' },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  beforeEach(() => {
    db = createTestD1();
    env = {
      DB: db,
      ADMIN_API_KEY,
      SIGNING_SECRET,
      TURNSTILE_SECRET_KEY: TURNSTILE_SECRET,
      RESEND_WEBHOOK_SECRET,
    };
    transport = new RecordingTransport(RESEND_WEBHOOK_SECRET);
    currentNow = new Date('2026-01-01T12:00:00.000Z');
    rssBody = makeRssXml([
      {
        guid: 'old-post',
        title: 'Old Historical Post',
        link: 'https://joeparavisini.com/writing/old-post',
        html: '<p>Historical content</p>',
        category: 'writing',
      },
    ]);
    possePublished = [];

    const blueskyAdapter: ChannelAdapter = {
      id: 'bluesky',
      async publish(item) {
        possePublished.push(item);
      },
    };

    config = defineConfig({
      publication: {
        name: 'Joe Paravisini',
        siteUrl: 'https://joeparavisini.com',
        publicBaseUrl: BASE_URL,
        basePath: '/newsletter',
        fromName: 'Joe Paravisini',
        fromEmail: 'newsletter@joeparavisini.com',
        replyTo: 'joe@joeparavisini.com',
        ownerEmail: 'joe@joeparavisini.com',
      },
      transport: {
        provider: 'resend',
        batchSize: 50,
        maxRetries: 5,
        softBounceThreshold: 2,
      },
      subscribe: {
        requireTurnstile: true,
        honeypotField: 'website',
        confirmationCooldownMinutes: 60,
        allowedCustomFields: ['first_name'],
        maxCustomFieldLength: 200,
      },
      welcomeEmail: {
        enabled: true,
        subject: 'Welcome, {{metadata.first_name | there}}!',
        markdown: 'Glad you are here, {{metadata.first_name | friend}}.',
      },
      feeds: [
        {
          id: 'writing',
          url: 'https://joeparavisini.com/writing/rss.xml',
          mode: 'draft',
          pollIntervalMinutes: 15,
          seedOnFirstPoll: true,
          targetTags: ['writing'],
        },
      ],
      channels: [blueskyAdapter],
    });
  });

  afterEach(() => {
    db.close();
  });

  function createTestWorker() {
    const worker = createWorker(config, {
      transport,
      fetchImpl: mockFetch,
      now: () => currentNow,
    });
    return {
      fetch: requireDefined(worker.fetch, 'worker.fetch').bind(worker),
      scheduled: requireDefined(worker.scheduled, 'worker.scheduled').bind(worker),
    };
  }

  it('serves /health under basePath, 404s outside basePath, and masks unexpected 500 errors', async () => {
    const worker = createTestWorker();

    const health = await worker.fetch(new Request(`${BASE_URL}/health`), env, MOCK_CTX);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: 'syndik8' });

    const outside = await worker.fetch(
      new Request('https://joeparavisini.com/health'),
      env,
      MOCK_CTX,
    );
    expect(outside.status).toBe(404);

    // Unexpected DB error returns sanitized 500 without leaking secrets or stack
    const brokenEnv = { ...env, DB: null as unknown as D1Database };
    const crashRes = await worker.fetch(
      new Request(`${BASE_URL}/api/subscribers`, {
        headers: { authorization: `Bearer ${ADMIN_API_KEY}` },
      }),
      brokenEnv,
      MOCK_CTX,
    );
    expect(crashRes.status).toBe(500);
    expect(await crashRes.json()).toEqual({ ok: false, error: 'Internal server error' });
  });

  it('runs full flow: subscribe -> confirm -> welcome -> RSS seed & draft -> owner approve -> POSSE + outbox -> RFC 8058 unsubscribe', async () => {
    const worker = createTestWorker();

    // 1. Public form subscribe with Turnstile + first_name + writing tag
    const subForm = new URLSearchParams({
      email: 'ada@example.com',
      first_name: 'Ada',
      tags: 'writing',
      source: 'writing-footer',
      website: '',
      'cf-turnstile-response': 'valid-turnstile-token',
    });
    const subRes = await worker.fetch(
      new Request(`${BASE_URL}/subscribe`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'cf-connecting-ip': '203.0.113.5',
        },
        body: subForm.toString(),
      }),
      env,
      MOCK_CTX,
    );
    expect(subRes.status).toBe(200);
    expect(transport.sent).toHaveLength(1);
    const confirmEmail = requireDefined(transport.sent[0], 'confirmEmail');
    const confirmUrlMatch = requireDefined(
      /https:\/\/joeparavisini\.com\/newsletter\/confirm\?token=[^\s<>"]+/.exec(confirmEmail.text),
      'confirmUrlMatch',
    );

    // 2. Confirm -> activates subscriber and sends welcome email with RFC 8058 headers
    const confirmRes = await worker.fetch(
      new Request(confirmUrlMatch[0], { method: 'GET' }),
      env,
      MOCK_CTX,
    );
    expect(confirmRes.status).toBe(200);
    expect((await findByEmail(db, 'ada@example.com'))?.status).toBe('active');
    expect(transport.sent).toHaveLength(2);
    const welcomeEmail = requireDefined(transport.sent[1], 'welcomeEmail');
    expect(welcomeEmail.subject).toBe('Welcome, Ada!');
    expect(welcomeEmail.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

    // 3. First scheduled Cron tick seeds historical RSS post without creating sends or emailing
    await worker.scheduled(makeScheduledController(currentNow), env, MOCK_CTX);
    expect(transport.sent).toHaveLength(2); // No owner preview or subscriber emails

    // 4. Advance clock past pollIntervalMinutes (20 min) & publish new RSS post
    currentNow = new Date('2026-01-01T12:20:00.000Z');
    rssBody = makeRssXml([
      {
        guid: 'new-post',
        title: 'Zero-Framework Workers',
        link: 'https://joeparavisini.com/writing/zero-framework',
        html: '<p>Hi {{metadata.first_name | there}}, read <a href="/writing/zero-framework">this</a>.</p>',
        category: 'writing',
      },
      {
        guid: 'old-post',
        title: 'Old Historical Post',
        link: 'https://joeparavisini.com/writing/old-post',
        html: '<p>Historical content</p>',
        category: 'writing',
      },
    ]);

    await worker.scheduled(makeScheduledController(currentNow), env, MOCK_CTX);
    expect(transport.sent).toHaveLength(3);
    const previewEmail = requireDefined(transport.sent[2], 'previewEmail');
    expect(previewEmail.to).toBe('joe@joeparavisini.com');
    expect(previewEmail.subject).toContain('Zero-Framework Workers');

    const approveUrlMatch = requireDefined(
      /https:\/\/joeparavisini\.com\/newsletter\/owner\/sends\/[^/\s]+\/approve\?token=[^\s<>"]+/.exec(
        previewEmail.text,
      ),
      'approveUrlMatch',
    );
    const approveUrl = approveUrlMatch[0];

    // 5. GET approve link is strictly READ-ONLY (scanner-safe)
    const approveGetRes = await worker.fetch(
      new Request(approveUrl, { method: 'GET' }),
      env,
      MOCK_CTX,
    );
    expect(approveGetRes.status).toBe(200);
    const approveGetHtml = await approveGetRes.text();
    expect(approveGetHtml).toContain('Zero-Framework Workers');
    expect(approveGetHtml).toContain('<strong>Active recipients:</strong> 1');
    expect(possePublished).toHaveLength(0);

    // 6. POST approve link transitions draft -> sending, enqueues email, and fires Bluesky POSSE adapter
    const approvePostRes = await worker.fetch(
      new Request(approveUrl, {
        method: 'POST',
        headers: { accept: 'application/json' },
      }),
      env,
      MOCK_CTX,
    );
    expect(approvePostRes.status).toBe(200);
    const approveJson = (await approvePostRes.json()) as {
      ok: boolean;
      enqueued: number;
      send: { id: string; status: string };
    };
    expect(approveJson.ok).toBe(true);
    expect(approveJson.enqueued).toBe(1);
    expect(approveJson.send.status).toBe('sending');
    expect(possePublished).toHaveLength(1);
    expect(possePublished[0]?.title).toBe('Zero-Framework Workers');

    // 7. Next Cron tick drains outbox -> personalized email + RFC 8058 headers + marks send 'sent'
    currentNow = new Date('2026-01-01T12:25:00.000Z');
    await worker.scheduled(makeScheduledController(currentNow), env, MOCK_CTX);
    expect(transport.sent).toHaveLength(4);
    const campaignEmail = requireDefined(transport.sent[3], 'campaignEmail');
    expect(campaignEmail.to).toBe('ada@example.com');
    expect(campaignEmail.html).toContain('Hi Ada');
    expect(campaignEmail.html).toContain('https://joeparavisini.com/writing/zero-framework');
    expect(campaignEmail.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(campaignEmail.headers?.Precedence).toBe('bulk');

    const unsubHeader = campaignEmail.headers?.['List-Unsubscribe'] ?? '';
    const unsubUrl = unsubHeader.replace(/^<|>$/g, '');
    expect(unsubUrl).toMatch(/^https:\/\/joeparavisini\.com\/newsletter\/unsubscribe\?token=v1\./);

    // Verify send finalized as 'sent' via Admin API
    const sendDetailRes = await worker.fetch(
      new Request(`${BASE_URL}/api/sends/${approveJson.send.id}`, {
        headers: { authorization: `Bearer ${ADMIN_API_KEY}` },
      }),
      env,
      MOCK_CTX,
    );
    expect(sendDetailRes.status).toBe(200);
    const sendDetail = (await sendDetailRes.json()) as {
      send: { status: string };
      counts: { sent: number };
    };
    expect(sendDetail.send.status).toBe('sent');
    expect(sendDetail.counts.sent).toBe(1);

    // 8. RFC 8058 One-Click Unsubscribe -> 200 OK & subscriber skipped on subsequent send
    const unsubPostRes = await worker.fetch(
      new Request(unsubUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      }),
      env,
      MOCK_CTX,
    );
    expect(unsubPostRes.status).toBe(200);
    expect((await findByEmail(db, 'ada@example.com'))?.status).toBe('unsubscribed');

    // Subsequent manual send enqueues 0 deliveries for unsubscribed Ada
    const nextSendRes = await worker.fetch(
      new Request(`${BASE_URL}/api/sends`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          subject: 'Follow-up Issue',
          markdown: 'Hello again!',
          mode: 'send',
        }),
      }),
      env,
      MOCK_CTX,
    );
    expect(nextSendRes.status).toBe(201);
    const nextSendJson = (await nextSendRes.json()) as { enqueued: number };
    expect(nextSendJson.enqueued).toBe(0);
  });

  it('supports Admin import/send/test lifecycle and real Svix-signed Resend webhooks updating suppression & stats', async () => {
    const worker = createTestWorker();

    // Unauthorized Admin API -> 401
    const unauthRes = await worker.fetch(new Request(`${BASE_URL}/api/subscribers`), env, MOCK_CTX);
    expect(unauthRes.status).toBe(401);

    // 1. Bulk import preserving active, bounced, and complained statuses
    const import1 = await worker.fetch(
      new Request(`${BASE_URL}/api/subscribers/import`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          subscribers: [
            { email: 'active1@example.com', status: 'active', metadata: { first_name: 'Alice' } },
            { email: 'active2@example.com', status: 'active', metadata: { first_name: 'Bob' } },
            { email: 'already-bounced@example.com', status: 'bounced' },
          ],
        }),
      }),
      env,
      MOCK_CTX,
    );
    expect(import1.status).toBe(200);
    expect(await import1.json()).toMatchObject({ imported: 3, updated: 0 });

    // Re-importing already-bounced as active MUST NOT unsuppress it
    const import2 = await worker.fetch(
      new Request(`${BASE_URL}/api/subscribers/import`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          subscribers: [{ email: 'already-bounced@example.com', status: 'active' }],
        }),
      }),
      env,
      MOCK_CTX,
    );
    expect(await import2.json()).toMatchObject({ preservedSuppressed: 1 });
    expect((await findByEmail(db, 'already-bounced@example.com'))?.status).toBe('bounced');

    // 2. Create manual Markdown draft, send test preview, approve, and drain outbox
    const createRes = await worker.fetch(
      new Request(`${BASE_URL}/api/sends`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          markdown:
            '---\ntitle: Manual Dispatch\nurl: https://joeparavisini.com/manual\n---\nHello **{{metadata.first_name | reader}}**!',
          mode: 'draft',
        }),
      }),
      env,
      MOCK_CTX,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { send: { id: string; subject: string } };
    expect(created.send.subject).toBe('Manual Dispatch');

    // Test send to owner
    const testRes = await worker.fetch(
      new Request(`${BASE_URL}/api/sends/${created.send.id}/test`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN_API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
      env,
      MOCK_CTX,
    );
    expect(testRes.status).toBe(200);
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]?.to).toBe('joe@joeparavisini.com');

    // Approve via Admin API -> enqueues 2 active subscribers (not already-bounced) + fires POSSE adapter
    const approveRes = await worker.fetch(
      new Request(`${BASE_URL}/api/sends/${created.send.id}/approve`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_API_KEY}` },
      }),
      env,
      MOCK_CTX,
    );
    expect(approveRes.status).toBe(200);
    expect(await approveRes.json()).toMatchObject({ ok: true, enqueued: 2 });
    expect(possePublished).toHaveLength(1);

    // Drain outbox via Cron
    await worker.scheduled(makeScheduledController(currentNow), env, MOCK_CTX);
    expect(transport.sent).toHaveLength(3); // 1 test + 2 campaign emails

    const aliceIdx = transport.sent.findIndex((e) => e.to === 'active1@example.com');
    const bobIdx = transport.sent.findIndex((e) => e.to === 'active2@example.com');
    const aliceMsgId = `msg_${aliceIdx + 1}`;
    const bobMsgId = `msg_${bobIdx + 1}`;

    // 3. Deliver real Svix-signed Resend webhooks (open + click for Alice, hard bounce for Bob)
    const nowSec = Math.floor(Date.now() / 1000);
    const webhookPayloads = [
      {
        svixId: 'svix_evt_open',
        body: JSON.stringify({
          type: 'email.opened',
          data: { email_id: aliceMsgId, to: ['active1@example.com'] },
        }),
      },
      {
        svixId: 'svix_evt_click',
        body: JSON.stringify({
          type: 'email.clicked',
          data: { email_id: aliceMsgId, to: ['active1@example.com'] },
        }),
      },
      {
        svixId: 'svix_evt_bounce',
        body: JSON.stringify({
          type: 'email.bounced',
          data: {
            email_id: bobMsgId,
            to: ['active2@example.com'],
            bounce: { type: 'Permanent' },
          },
        }),
      },
    ];

    for (const wh of webhookPayloads) {
      const headers = await signSvixHeaders(RESEND_WEBHOOK_SECRET, wh.svixId, nowSec, wh.body);
      const whRes = await worker.fetch(
        new Request(`${BASE_URL}/webhooks/resend`, {
          method: 'POST',
          headers,
          body: wh.body,
        }),
        env,
        MOCK_CTX,
      );
      expect(whRes.status).toBe(200);
    }

    // Bob is now suppressed as 'bounced'; Alice remains 'active'
    expect((await findByEmail(db, 'active2@example.com'))?.status).toBe('bounced');
    expect((await findByEmail(db, 'active1@example.com'))?.status).toBe('active');

    // GET /api/sends/:id reflects passive open/click and bounce counts
    const statsRes = await worker.fetch(
      new Request(`${BASE_URL}/api/sends/${created.send.id}`, {
        headers: { authorization: `Bearer ${ADMIN_API_KEY}` },
      }),
      env,
      MOCK_CTX,
    );
    expect(statsRes.status).toBe(200);
    const statsJson = (await statsRes.json()) as {
      send: { status: string };
      counts: { sent: number; bounced: number; opened: number; clicked: number };
    };
    expect(statsJson.send.status).toBe('sent');
    expect(statsJson.counts.sent).toBe(2);
    expect(statsJson.counts.bounced).toBe(1);
    expect(statsJson.counts.opened).toBe(1);
    expect(statsJson.counts.clicked).toBe(1);
  });
});
