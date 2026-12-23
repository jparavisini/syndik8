import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Syndik8Config, Syndik8Env } from '../src/config.js';
import {
  DEFAULT_TOKEN_TTL_SECONDS,
  signConfirmToken,
  signOwnerActionToken,
  signUnsubscribeToken,
} from '../src/crypto.js';
import {
  adminUpsertSubscriber,
  claimPendingDeliveries,
  createSend,
  enqueueDeliveriesForSend,
  findByEmail,
  findById,
  getSendById,
  getSendWithStats,
  markDeliverySent,
  updateSendStatus,
} from '../src/db/queries.js';
import {
  handleOwnerApproveGet,
  handleOwnerApprovePost,
  handleOwnerCancelGet,
  handleOwnerCancelPost,
} from '../src/handlers/owner.js';
import {
  handleConfirm,
  handleSubscribe,
  handleUnsubscribeGet,
  handleUnsubscribePost,
} from '../src/handlers/public.js';
import { handleWebhook } from '../src/handlers/webhooks.js';
import type {
  EmailProvider,
  EmailTransport,
  OutboundEmail,
  ParsedWebhookResult,
  SendResult,
} from '../src/transports/interface.js';
import { requireDefined } from './helpers/assert.js';
import { type TestD1Database, createTestD1 } from './helpers/d1.js';

const SIGNING_SECRET = 'test-signing-secret-with-at-least-32-chars!!';
const ADMIN_API_KEY = 'test-admin-api-key-secret';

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
      softBounceThreshold: 3,
    },
    subscribe: {
      requireTurnstile: true,
      honeypotField: 'website',
      confirmationCooldownMinutes: 60,
      allowedCustomFields: ['first_name'],
      maxCustomFieldLength: 20,
    },
    welcomeEmail: {
      enabled: true,
      subject: 'Welcome, {{metadata.first_name | friend}}!',
      markdown: 'Thanks for joining, {{metadata.first_name | there}}.',
    },
    ...overrides,
  };
}

class MockTransport implements EmailTransport {
  readonly provider: EmailProvider;
  readonly sent: OutboundEmail[] = [];
  nextSendResult: Partial<SendResult> = {};
  webhookResult: ParsedWebhookResult | Error = { kind: 'ignore' };

  constructor(provider: EmailProvider = 'resend') {
    this.provider = provider;
  }

  async sendSingle(email: OutboundEmail): Promise<SendResult> {
    this.sent.push(email);
    return {
      idempotencyKey: email.idempotencyKey,
      ok: true,
      providerMessageId: `mock_msg_${this.sent.length}`,
      ...this.nextSendResult,
    };
  }

  async sendBatch(emails: OutboundEmail[]): Promise<SendResult[]> {
    const results: SendResult[] = [];
    for (const email of emails) {
      results.push(await this.sendSingle(email));
    }
    return results;
  }

  async verifyAndParseWebhook(): Promise<ParsedWebhookResult> {
    if (this.webhookResult instanceof Error) {
      throw this.webhookResult;
    }
    return this.webhookResult;
  }
}

function makeTurnstileFetch(
  success: boolean,
  spy?: { remoteIp?: string; token?: string },
): typeof fetch {
  return async (_url, init) => {
    const params = new URLSearchParams(String(init?.body ?? ''));
    if (spy) {
      spy.remoteIp = params.get('remoteip') ?? undefined;
      spy.token = params.get('response') ?? undefined;
    }
    return new Response(
      JSON.stringify({
        success,
        'error-codes': success ? [] : ['invalid-input-response'],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
}

describe('handlers/public: /subscribe, /confirm, /unsubscribe', () => {
  let db: TestD1Database;
  let env: Syndik8Env;
  let transport: MockTransport;

  beforeEach(() => {
    db = createTestD1();
    env = {
      DB: db,
      ADMIN_API_KEY,
      SIGNING_SECRET,
      TURNSTILE_SECRET_KEY: 'turnstile-secret',
    };
    transport = new MockTransport('resend');
  });

  afterEach(() => {
    db.close();
  });

  it('handles form subscribe with Turnstile, custom fields filtering, tags, cooldown, and redirect', async () => {
    const t0 = new Date('2026-01-01T10:00:00.000Z');
    const config = makeConfig({
      subscribe: {
        requireTurnstile: true,
        honeypotField: 'website',
        confirmationCooldownMinutes: 60,
        allowedCustomFields: ['first_name'],
        maxCustomFieldLength: 10,
        redirects: {
          pending: 'https://joeparavisini.com/thanks',
          alreadySubscribed: 'https://joeparavisini.com/already',
          error: 'https://joeparavisini.com/error',
        },
      },
    });

    const spy: { remoteIp?: string; token?: string } = {};
    const formBody = new URLSearchParams({
      email: '  Ada@Example.com ',
      first_name: 'Ada Lovelace LongName',
      evil_field: 'should-be-dropped',
      tags: 'writing, engineering',
      source: 'writing-footer',
      website: '',
      'cf-turnstile-response': 'ts_valid_token',
    });

    const req = new Request('https://joeparavisini.com/newsletter/subscribe', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'cf-connecting-ip': '198.51.100.7',
      },
      body: formBody.toString(),
    });

    const res = await handleSubscribe(req, config, env, {
      transport,
      fetchImpl: makeTurnstileFetch(true, spy),
      now: () => t0,
    });

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('https://joeparavisini.com/thanks');
    expect(spy.remoteIp).toBe('198.51.100.7');
    expect(spy.token).toBe('ts_valid_token');

    const sub = await findByEmail(db, 'ada@example.com');
    expect(sub?.status).toBe('pending');
    expect(sub?.metadata).toEqual({ first_name: 'Ada Lovela' }); // truncated to 10 chars, evil_field dropped
    expect(sub?.tags).toEqual(['writing', 'engineering']);
    expect(sub?.source).toBe('writing-footer');

    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]?.to).toBe('ada@example.com');
    expect(transport.sent[0]?.text).toContain(
      'https://joeparavisini.com/newsletter/confirm?token=',
    );

    // Retry within 60-minute cooldown does NOT send a second email
    const tWithin = new Date('2026-01-01T10:30:00.000Z');
    const req2 = new Request('https://joeparavisini.com/newsletter/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'ada@example.com',
        turnstileToken: 'ts_valid_token',
      }),
    });
    const res2 = await handleSubscribe(req2, config, env, {
      transport,
      fetchImpl: makeTurnstileFetch(true),
      now: () => tWithin,
    });
    expect(res2.status).toBe(200);
    expect(transport.sent).toHaveLength(1);
  });

  it('silently fakes success for honeypot hits without calling Turnstile, DB, or transport', async () => {
    const config = makeConfig();
    let turnstileCalled = false;
    const req = new Request('https://joeparavisini.com/newsletter/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'bot@example.com',
        website: 'https://spam.example',
      }),
    });

    const res = await handleSubscribe(req, config, env, {
      transport,
      fetchImpl: async () => {
        turnstileCalled = true;
        return new Response('{}');
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: 'pending' });
    expect(turnstileCalled).toBe(false);
    expect(transport.sent).toHaveLength(0);
    expect(await findByEmail(db, 'bot@example.com')).toBeNull();
  });

  it('rejects missing/failing Turnstile and invalid emails, and protects active/suppressed subscribers', async () => {
    const t0 = new Date('2026-01-01T10:00:00.000Z');
    const config = makeConfig();

    // Failing Turnstile
    const badTsReq = new Request('https://joeparavisini.com/newsletter/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com', turnstileToken: 'bad' }),
    });
    const badTsRes = await handleSubscribe(badTsReq, config, env, {
      transport,
      fetchImpl: makeTurnstileFetch(false),
    });
    expect(badTsRes.status).toBe(400);

    // Invalid email
    const noTsConfig = makeConfig({ subscribe: { requireTurnstile: false } });
    const badEmailReq = new Request('https://joeparavisini.com/newsletter/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email' }),
    });
    expect((await handleSubscribe(badEmailReq, noTsConfig, env, { transport })).status).toBe(400);

    // Active subscriber is never mutated unauthenticated
    await adminUpsertSubscriber(
      db,
      {
        email: 'active@example.com',
        status: 'active',
        metadata: { first_name: 'Real' },
        tags: ['orig'],
      },
      t0,
    );
    const activeReq = new Request('https://joeparavisini.com/newsletter/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'active@example.com',
        first_name: 'Tampered',
        tags: ['injected'],
      }),
    });
    const activeRes = await handleSubscribe(activeReq, noTsConfig, env, {
      transport,
      now: () => t0,
    });
    expect(activeRes.status).toBe(200);
    expect(await activeRes.json()).toMatchObject({ ok: true, status: 'already_subscribed' });
    expect(transport.sent).toHaveLength(0);
    const stillActive = await findByEmail(db, 'active@example.com');
    expect(stillActive?.metadata).toEqual({ first_name: 'Real' });
    expect(stillActive?.tags).toEqual(['orig']);

    // Bounced/complained subscriber returns generic silent pending without emailing or unsuppressing
    await adminUpsertSubscriber(db, { email: 'bounced@example.com', status: 'bounced' }, t0);
    const bouncedReq = new Request('https://joeparavisini.com/newsletter/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'bounced@example.com' }),
    });
    const bouncedRes = await handleSubscribe(bouncedReq, noTsConfig, env, {
      transport,
      now: () => t0,
    });
    expect(bouncedRes.status).toBe(200);
    expect(await bouncedRes.json()).toMatchObject({ ok: true, status: 'pending' });
    expect(transport.sent).toHaveLength(0);
    expect((await findByEmail(db, 'bounced@example.com'))?.status).toBe('bounced');
  });

  it('confirms pending subscriber, sends welcome email with RFC 8058 headers once, and rejects invalid/expired tokens', async () => {
    const t0 = new Date('2026-01-01T10:00:00.000Z');
    const config = makeConfig({
      subscribe: {
        requireTurnstile: false,
        redirects: { confirmed: 'https://joeparavisini.com/confirmed' },
      },
    });

    const { subscriber } = await adminUpsertSubscriber(
      db,
      { email: 'new@example.com', status: 'pending', metadata: { first_name: 'Grace' } },
      t0,
    );
    const confirmToken = await signConfirmToken(subscriber.id, SIGNING_SECRET, t0);

    // Expired token -> 400
    const expiredReq = new Request(
      `https://joeparavisini.com/newsletter/confirm?token=${encodeURIComponent(confirmToken)}`,
    );
    const expiredRes = await handleConfirm(
      expiredReq,
      makeConfig({ subscribe: { requireTurnstile: false } }),
      env,
      {
        transport,
        now: () => new Date(t0.getTime() + DEFAULT_TOKEN_TTL_SECONDS * 1000 + 1000),
      },
    );
    expect(expiredRes.status).toBe(400);

    // Valid confirmation -> transitions to active + sends welcome email + 303 redirect
    const confirmReq = new Request(
      `https://joeparavisini.com/newsletter/confirm?token=${encodeURIComponent(confirmToken)}`,
    );
    const confirmRes = await handleConfirm(confirmReq, config, env, {
      transport,
      now: () => t0,
    });
    expect(confirmRes.status).toBe(303);
    expect(confirmRes.headers.get('location')).toBe('https://joeparavisini.com/confirmed');
    expect((await findById(db, subscriber.id))?.status).toBe('active');

    expect(transport.sent).toHaveLength(1);
    const welcome = requireDefined(transport.sent[0], 'welcome email');
    expect(welcome.subject).toBe('Welcome, Grace!');
    expect(welcome.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(welcome.headers?.['List-Unsubscribe']).toMatch(
      /^<https:\/\/joeparavisini\.com\/newsletter\/unsubscribe\?token=v1\..+>$/,
    );

    // Re-clicking confirmation link is idempotent and does NOT re-send welcome email
    const confirmAgain = await handleConfirm(confirmReq, config, env, {
      transport,
      now: () => t0,
    });
    expect(confirmAgain.status).toBe(303);
    expect(transport.sent).toHaveLength(1);

    // Confirm link for a bounced subscriber is rejected and never unsuppresses
    const { subscriber: bouncedSub } = await adminUpsertSubscriber(
      db,
      { email: 'bounced-confirm@example.com', status: 'bounced' },
      t0,
    );
    const bouncedToken = await signConfirmToken(bouncedSub.id, SIGNING_SECRET, t0);
    const bouncedConfirmRes = await handleConfirm(
      new Request(
        `https://joeparavisini.com/newsletter/confirm?token=${encodeURIComponent(bouncedToken)}`,
      ),
      makeConfig({ subscribe: { requireTurnstile: false } }),
      env,
      { transport, now: () => t0 },
    );
    expect(bouncedConfirmRes.status).toBe(400);
    expect((await findById(db, bouncedSub.id))?.status).toBe('bounced');
  });

  it('allows unsubscribed users to re-subscribe and clears cooldown if confirmation send fails', async () => {
    const t0 = new Date('2026-01-01T10:00:00.000Z');
    const config = makeConfig({
      subscribe: { requireTurnstile: false, confirmationCooldownMinutes: 60 },
    });

    await adminUpsertSubscriber(db, { email: 'return@example.com', status: 'unsubscribed' }, t0);

    // Simulate transient provider failure -> 502 and clears confirmation_sent_at so immediate retry works
    transport.nextSendResult = { ok: false, retryable: true, error: 'Resend 503' };
    const failRes = await handleSubscribe(
      new Request('https://joeparavisini.com/newsletter/subscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'return@example.com' }),
      }),
      config,
      env,
      { transport, now: () => t0 },
    );
    expect(failRes.status).toBe(502);
    expect((await findByEmail(db, 'return@example.com'))?.confirmationSentAt).toBeNull();

    // Immediate retry succeeds once provider recovers
    transport.nextSendResult = { ok: true };
    const retryRes = await handleSubscribe(
      new Request('https://joeparavisini.com/newsletter/subscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'return@example.com' }),
      }),
      config,
      env,
      { transport, now: () => new Date(t0.getTime() + 60_000) },
    );
    expect(retryRes.status).toBe(200);
    expect(transport.sent).toHaveLength(2);
    expect((await findByEmail(db, 'return@example.com'))?.status).toBe('pending');
  });

  it('keeps GET /unsubscribe scanner-safe read-only and executes RFC 8058 POST /unsubscribe', async () => {
    const t0 = new Date('2026-01-01T10:00:00.000Z');
    const config = makeConfig({
      subscribe: {
        requireTurnstile: false,
        redirects: { unsubscribed: 'https://joeparavisini.com/goodbye' },
      },
    });

    const { subscriber } = await adminUpsertSubscriber(
      db,
      { email: 'reader@example.com', status: 'active' },
      t0,
    );
    const send = await createSend(
      db,
      {
        sourceType: 'manual',
        subject: 'Issue 1',
        bodyHtml: '<p>Hi</p>',
        bodyText: 'Hi',
        status: 'sending',
      },
      t0,
    );
    expect(await enqueueDeliveriesForSend(db, send.id, { now: t0 })).toBe(1);

    const unsubToken = await signUnsubscribeToken(subscriber.id, SIGNING_SECRET, t0);
    const unsubUrl = `https://joeparavisini.com/newsletter/unsubscribe?token=${encodeURIComponent(unsubToken)}`;

    // 1. GET /unsubscribe must NOT unsubscribe or cancel deliveries!
    const getRes = await handleUnsubscribeGet(
      new Request(unsubUrl, { method: 'GET' }),
      config,
      env,
    );
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain('<form method="POST"');
    expect((await findById(db, subscriber.id))?.status).toBe('active');
    expect((await getSendWithStats(db, send.id))?.stats.pending).toBe(1);

    // 2. RFC 8058 One-Click POST returns 200 OK (not 303), unsubscribes, and cancels pending deliveries
    const oneClickRes = await handleUnsubscribePost(
      new Request(unsubUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      }),
      config,
      env,
      { now: () => t0 },
    );
    expect(oneClickRes.status).toBe(200);
    expect(await oneClickRes.json()).toEqual({ ok: true, status: 'unsubscribed' });
    expect((await findById(db, subscriber.id))?.status).toBe('unsubscribed');
    expect((await getSendWithStats(db, send.id))?.stats.pending).toBe(0);
    expect((await getSendWithStats(db, send.id))?.stats.skipped).toBe(1);

    // 3. Browser form POST redirects 303 when redirects.unsubscribed is configured
    const browserPost = await handleUnsubscribePost(
      new Request(unsubUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'text/html',
        },
        body: '',
      }),
      config,
      env,
      { now: () => t0 },
    );
    expect(browserPost.status).toBe(303);
    expect(browserPost.headers.get('location')).toBe('https://joeparavisini.com/goodbye');
  });
});

describe('handlers/owner: signed approve & cancel links', () => {
  let db: TestD1Database;
  let env: Syndik8Env;
  const config = makeConfig();

  beforeEach(() => {
    db = createTestD1();
    env = { DB: db, ADMIN_API_KEY, SIGNING_SECRET };
  });

  afterEach(() => {
    db.close();
  });

  it('enforces scanner-safe GET, sendId token scoping, and draft/scheduled state transitions', async () => {
    const t0 = new Date('2026-01-01T12:00:00.000Z');
    await adminUpsertSubscriber(
      db,
      { email: 'a@example.com', status: 'active', tags: ['writing'] },
      t0,
    );
    await adminUpsertSubscriber(
      db,
      { email: 'b@example.com', status: 'active', tags: ['other'] },
      t0,
    );

    const draftSend = await createSend(
      db,
      {
        sourceType: 'rss',
        subject: 'New Essay',
        bodyHtml: '<p>Hello</p>',
        bodyText: 'Hello',
        targetTags: ['writing'],
        status: 'draft',
      },
      t0,
    );
    const scheduledSend = await createSend(
      db,
      {
        sourceType: 'rss',
        subject: 'Scheduled Essay',
        bodyHtml: '<p>Soon</p>',
        bodyText: 'Soon',
        status: 'scheduled',
        scheduledFor: '2026-01-01T12:30:00.000Z',
      },
      t0,
    );

    const approveToken = await signOwnerActionToken(
      'owner_approve',
      draftSend.id,
      SIGNING_SECRET,
      t0,
    );
    const cancelToken = await signOwnerActionToken(
      'owner_cancel',
      scheduledSend.id,
      SIGNING_SECRET,
      t0,
    );

    // 1. GET /approve is read-only and shows subject + filtered recipient count (1)
    const getApprove = await handleOwnerApproveGet(
      new Request(
        `https://joeparavisini.com/newsletter/owner/sends/${draftSend.id}/approve?token=${encodeURIComponent(approveToken)}`,
      ),
      draftSend.id,
      config,
      env,
      { now: () => t0 },
    );
    expect(getApprove.status).toBe(200);
    const approveHtml = await getApprove.text();
    expect(approveHtml).toContain('New Essay');
    expect(approveHtml).toContain('<strong>Active recipients:</strong> 1');
    expect(approveHtml).toContain('<form method="POST"');
    expect((await getSendById(db, draftSend.id))?.status).toBe('draft');

    // 2. Wrong sendId scope rejected with 403
    const crossScopeRes = await handleOwnerApprovePost(
      new Request(
        `https://joeparavisini.com/newsletter/owner/sends/${scheduledSend.id}/approve?token=${encodeURIComponent(approveToken)}`,
        { method: 'POST', headers: { accept: 'application/json' } },
      ),
      scheduledSend.id,
      config,
      env,
      {
        publishSend: async () => {
          throw new Error('should not be called');
        },
        now: () => t0,
      },
    );
    expect(crossScopeRes.status).toBe(403);

    // 3. Wrong action token rejected with 403
    const wrongActionRes = await handleOwnerApprovePost(
      new Request(
        `https://joeparavisini.com/newsletter/owner/sends/${scheduledSend.id}/approve?token=${encodeURIComponent(cancelToken)}`,
        { method: 'POST', headers: { accept: 'application/json' } },
      ),
      scheduledSend.id,
      config,
      env,
      {
        publishSend: async () => {
          throw new Error('should not be called');
        },
        now: () => t0,
      },
    );
    expect(wrongActionRes.status).toBe(403);

    // 4. POST /approve invokes publishSend and returns 200
    let publishedId = '';
    const postApprove = await handleOwnerApprovePost(
      new Request(
        `https://joeparavisini.com/newsletter/owner/sends/${draftSend.id}/approve?token=${encodeURIComponent(approveToken)}`,
        { method: 'POST', headers: { accept: 'application/json' } },
      ),
      draftSend.id,
      config,
      env,
      {
        publishSend: async (id) => {
          publishedId = id;
          const updated = requireDefined(
            await updateSendStatus(db, id, 'sending', { now: t0 }),
            'updated send',
          );
          const enqueued = await enqueueDeliveriesForSend(db, id, { now: t0 });
          return { send: updated, enqueued };
        },
        now: () => t0,
      },
    );
    expect(postApprove.status).toBe(200);
    expect(publishedId).toBe(draftSend.id);
    expect(await postApprove.json()).toMatchObject({ ok: true, enqueued: 1 });

    // 5. Re-approving an already-sending send returns 409
    const dupApprove = await handleOwnerApprovePost(
      new Request(
        `https://joeparavisini.com/newsletter/owner/sends/${draftSend.id}/approve?token=${encodeURIComponent(approveToken)}`,
        { method: 'POST', headers: { accept: 'application/json' } },
      ),
      draftSend.id,
      config,
      env,
      {
        publishSend: async () => {
          throw new Error('should not be called');
        },
        now: () => t0,
      },
    );
    expect(dupApprove.status).toBe(409);

    // 6. GET /cancel is read-only, POST /cancel transitions scheduled -> canceled
    const getCancel = await handleOwnerCancelGet(
      new Request(
        `https://joeparavisini.com/newsletter/owner/sends/${scheduledSend.id}/cancel?token=${encodeURIComponent(cancelToken)}`,
      ),
      scheduledSend.id,
      config,
      env,
      { now: () => t0 },
    );
    expect(getCancel.status).toBe(200);
    expect((await getSendById(db, scheduledSend.id))?.status).toBe('scheduled');

    const postCancel = await handleOwnerCancelPost(
      new Request(
        `https://joeparavisini.com/newsletter/owner/sends/${scheduledSend.id}/cancel?token=${encodeURIComponent(cancelToken)}`,
        { method: 'POST', headers: { accept: 'application/json' } },
      ),
      scheduledSend.id,
      config,
      env,
      { now: () => t0 },
    );
    expect(postCancel.status).toBe(200);
    expect((await getSendById(db, scheduledSend.id))?.status).toBe('canceled');

    // Re-canceling returns 409
    const dupCancel = await handleOwnerCancelPost(
      new Request(
        `https://joeparavisini.com/newsletter/owner/sends/${scheduledSend.id}/cancel?token=${encodeURIComponent(cancelToken)}`,
        { method: 'POST', headers: { accept: 'application/json' } },
      ),
      scheduledSend.id,
      config,
      env,
      { now: () => t0 },
    );
    expect(dupCancel.status).toBe(409);
  });
});

describe('handlers/webhooks: Resend & SES suppression, idempotency, and SNS confirmation', () => {
  let db: TestD1Database;
  let env: Syndik8Env;

  beforeEach(() => {
    db = createTestD1();
    env = { DB: db, ADMIN_API_KEY, SIGNING_SECRET };
  });

  afterEach(() => {
    db.close();
  });

  it('rejects provider mismatch (404) and invalid signature (401)', async () => {
    const config = makeConfig({ transport: { provider: 'resend' } });
    const transport = new MockTransport('resend');
    transport.webhookResult = new Error('bad svix signature');

    const mismatch = await handleWebhook(
      new Request('https://joeparavisini.com/newsletter/webhooks/ses', { method: 'POST' }),
      'ses',
      config,
      env,
      { transport },
    );
    expect(mismatch.status).toBe(404);

    const invalidSig = await handleWebhook(
      new Request('https://joeparavisini.com/newsletter/webhooks/resend', { method: 'POST' }),
      'resend',
      config,
      env,
      { transport },
    );
    expect(invalidSig.status).toBe(401);
  });

  it('confirms valid SNS subscription URLs and blocks spoofed non-SNS URLs', async () => {
    const config = makeConfig({ transport: { provider: 'ses' } });
    const transport = new MockTransport('ses');

    // Spoofed URL rejected
    transport.webhookResult = {
      kind: 'confirm_subscription',
      subscribeUrl: 'https://evil.example.com/confirm',
    };
    const badRes = await handleWebhook(
      new Request('https://joeparavisini.com/newsletter/webhooks/ses', { method: 'POST' }),
      'ses',
      config,
      env,
      { transport },
    );
    expect(badRes.status).toBe(400);

    // Valid SNS URL fetched via GET
    let fetchedUrl = '';
    transport.webhookResult = {
      kind: 'confirm_subscription',
      subscribeUrl: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc',
    };
    const okRes = await handleWebhook(
      new Request('https://joeparavisini.com/newsletter/webhooks/ses', { method: 'POST' }),
      'ses',
      config,
      env,
      {
        transport,
        fetchImpl: async (url) => {
          fetchedUrl = String(url);
          return new Response('<ConfirmSubscriptionResponse/>', { status: 200 });
        },
      },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, confirmed: true });
    expect(fetchedUrl).toBe(
      'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=abc',
    );
  });

  it('processes hard/soft bounces, complaints, delivered reset, passive open/click, and deduplicates retries', async () => {
    const t0 = new Date('2026-01-01T12:00:00.000Z');
    const config = makeConfig({ transport: { provider: 'resend', softBounceThreshold: 2 } });
    const transport = new MockTransport('resend');

    const { subscriber: sHard } = await adminUpsertSubscriber(
      db,
      { email: 'hard@example.com', status: 'active' },
      t0,
    );
    const { subscriber: sSoft } = await adminUpsertSubscriber(
      db,
      { email: 'soft@example.com', status: 'active' },
      t0,
    );
    const { subscriber: sComplain } = await adminUpsertSubscriber(
      db,
      { email: 'complain@example.com', status: 'active' },
      t0,
    );

    const send1 = await createSend(
      db,
      {
        sourceType: 'manual',
        subject: 'Campaign 1',
        bodyHtml: '<p>One</p>',
        bodyText: 'One',
        status: 'sending',
      },
      t0,
    );
    const send2 = await createSend(
      db,
      {
        sourceType: 'manual',
        subject: 'Campaign 2',
        bodyHtml: '<p>Two</p>',
        bodyText: 'Two',
        status: 'sending',
      },
      t0,
    );

    await enqueueDeliveriesForSend(db, send1.id, { now: t0 });
    const claimed = await claimPendingDeliveries(db, 10, { now: t0 });
    const dHard = requireDefined(
      claimed.find((c) => c.subscriber.id === sHard.id),
      'hard bounce delivery',
    );
    const dSoft = requireDefined(
      claimed.find((c) => c.subscriber.id === sSoft.id),
      'soft bounce delivery',
    );
    await markDeliverySent(db, dHard.delivery.id, 'pm_hard', t0);
    await markDeliverySent(db, dSoft.delivery.id, 'pm_soft', t0);

    // Enqueue pending deliveries in send2 so we can verify suppression cancels pending rows
    await enqueueDeliveriesForSend(db, send2.id, { now: t0 });

    // 1. Soft bounce #1 + passive open + click
    transport.webhookResult = {
      kind: 'events',
      events: [
        {
          provider: 'resend',
          providerEventId: 'evt-soft-1',
          eventType: 'bounced_soft',
          providerMessageId: 'pm_soft',
          rawPayload: { type: 'email.bounced' },
        },
        {
          provider: 'resend',
          providerEventId: 'evt-open-1',
          eventType: 'opened',
          providerMessageId: 'pm_soft',
          rawPayload: { type: 'email.opened' },
        },
        {
          provider: 'resend',
          providerEventId: 'evt-click-1',
          eventType: 'clicked',
          providerMessageId: 'pm_soft',
          rawPayload: { type: 'email.clicked' },
        },
      ],
    };
    const r1 = await handleWebhook(
      new Request('https://joeparavisini.com/newsletter/webhooks/resend', { method: 'POST' }),
      'resend',
      config,
      env,
      { transport, now: () => t0 },
    );
    expect(await r1.json()).toEqual({ ok: true, processed: 3, duplicates: 0 });
    expect((await findById(db, sSoft.id))?.softBounceCount).toBe(1);
    expect((await findById(db, sSoft.id))?.status).toBe('active');

    // Duplicate retry of evt-soft-1 MUST NOT increment softBounceCount to 2!
    const r1Dup = await handleWebhook(
      new Request('https://joeparavisini.com/newsletter/webhooks/resend', { method: 'POST' }),
      'resend',
      config,
      env,
      { transport, now: () => t0 },
    );
    expect(await r1Dup.json()).toEqual({ ok: true, processed: 0, duplicates: 3 });
    expect((await findById(db, sSoft.id))?.softBounceCount).toBe(1);

    // Delivered event resets soft bounce count back to 0
    transport.webhookResult = {
      kind: 'events',
      events: [
        {
          provider: 'resend',
          providerEventId: 'evt-deliv-1',
          eventType: 'delivered',
          providerMessageId: 'pm_soft',
          rawPayload: {},
        },
      ],
    };
    await handleWebhook(
      new Request('https://joeparavisini.com/newsletter/webhooks/resend', { method: 'POST' }),
      'resend',
      config,
      env,
      { transport, now: () => t0 },
    );
    expect((await findById(db, sSoft.id))?.softBounceCount).toBe(0);

    // 2 consecutive soft bounces reach threshold=2 -> suppressed as 'bounced'
    transport.webhookResult = {
      kind: 'events',
      events: [
        {
          provider: 'resend',
          providerEventId: 'evt-soft-2',
          eventType: 'bounced_soft',
          providerMessageId: 'pm_soft',
          rawPayload: {},
        },
        {
          provider: 'resend',
          providerEventId: 'evt-soft-3',
          eventType: 'bounced_soft',
          providerMessageId: 'pm_soft',
          rawPayload: {},
        },
      ],
    };
    await handleWebhook(
      new Request('https://joeparavisini.com/newsletter/webhooks/resend', { method: 'POST' }),
      'resend',
      config,
      env,
      { transport, now: () => t0 },
    );
    expect((await findById(db, sSoft.id))?.status).toBe('bounced');

    // Hard bounce (by providerMessageId) + complaint (by fallback recipientEmail!)
    transport.webhookResult = {
      kind: 'events',
      events: [
        {
          provider: 'resend',
          providerEventId: 'evt-hard-1',
          eventType: 'bounced_hard',
          providerMessageId: 'pm_hard',
          rawPayload: {},
        },
        {
          provider: 'resend',
          providerEventId: 'evt-complain-1',
          eventType: 'complained',
          recipientEmail: 'complain@example.com',
          rawPayload: {},
        },
      ],
    };
    await handleWebhook(
      new Request('https://joeparavisini.com/newsletter/webhooks/resend', { method: 'POST' }),
      'resend',
      config,
      env,
      { transport, now: () => t0 },
    );

    expect((await findById(db, sHard.id))?.status).toBe('bounced');
    expect((await findById(db, sComplain.id))?.status).toBe('complained');

    // All 3 pending deliveries in send2 were canceled/skipped due to suppression
    const send2Stats = await getSendWithStats(db, send2.id);
    expect(send2Stats?.stats.pending).toBe(0);
    expect(send2Stats?.stats.skipped).toBe(3);

    // Send 1 aggregate webhook stats include delivered, bouncedHard, bouncedSoft, opened, clicked
    const send1Stats = await getSendWithStats(db, send1.id);
    expect(send1Stats?.stats.delivered).toBe(1);
    expect(send1Stats?.stats.bouncedHard).toBe(1);
    expect(send1Stats?.stats.bouncedSoft).toBe(3);
    expect(send1Stats?.stats.opened).toBe(1);
    expect(send1Stats?.stats.clicked).toBe(1);
  });
});
