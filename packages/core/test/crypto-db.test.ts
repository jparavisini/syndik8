import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_TOKEN_TTL_SECONDS,
  TURNSTILE_SITEVERIFY_URL,
  base64UrlDecode,
  base64UrlEncode,
  signConfirmToken,
  signOwnerActionToken,
  signToken,
  signUnsubscribeToken,
  timingSafeEqual,
  verifyAdminBearer,
  verifyToken,
  verifyTurnstile,
} from '../src/crypto.js';
import {
  adminUpsertSubscriber,
  bulkImportSubscribers,
  cancelPendingDeliveriesForSubscriber,
  claimPendingDeliveries,
  confirmSubscriber,
  createSend,
  deleteSubscriber,
  enqueueDeliveriesForSend,
  exportSubscribers,
  finalizeCompletedSends,
  findByEmail,
  findById,
  findDeliveryByProviderMessageId,
  findFeedItem,
  getFeedState,
  getSendById,
  getSendWithStats,
  hasFeedItems,
  insertFeedItem,
  insertWebhookEventIdempotent,
  listActiveSubscribersForSend,
  listDueScheduledSends,
  listSendsWithStats,
  listSubscribers,
  markDeliveryRetryOrFailed,
  markDeliverySent,
  markOwnerNotified,
  patchSubscriber,
  pruneExpiredPending,
  recordSoftBounce,
  resetSoftBounce,
  retryFailedDeliveriesForSend,
  suppressSubscriber,
  unsubscribeSubscriber,
  updateSendContent,
  updateSendStatus,
  upsertFeedState,
  upsertPending,
} from '../src/db/queries.js';
import { requireDefined } from './helpers/assert.js';
import { type TestD1Database, createTestD1 } from './helpers/d1.js';

const SECRET = 'super-secret-signing-key-at-least-32-bytes-long!!';
const ALT_SECRET = 'a-completely-different-signing-secret-32-bytes!!';

// ---------------------------------------------------------------------------
// Crypto tests
// ---------------------------------------------------------------------------

describe('crypto: timingSafeEqual', () => {
  it('compares identical and differing strings & byte arrays accurately', () => {
    expect(timingSafeEqual('hello-world', 'hello-world')).toBe(true);
    expect(timingSafeEqual('hello-world', 'hello-worlD')).toBe(false);
    expect(timingSafeEqual('short', 'much-longer-string')).toBe(false);
    expect(timingSafeEqual('', '')).toBe(true);
    expect(timingSafeEqual('a', '')).toBe(false);

    const bytesA = new Uint8Array([1, 2, 3, 4]);
    const bytesB = new Uint8Array([1, 2, 3, 4]);
    const bytesC = new Uint8Array([1, 2, 3, 5]);
    const bytesD = new Uint8Array([1, 2, 3]);
    expect(timingSafeEqual(bytesA, bytesB)).toBe(true);
    expect(timingSafeEqual(bytesA, bytesC)).toBe(false);
    expect(timingSafeEqual(bytesA, bytesD)).toBe(false);
  });
});

describe('crypto: HMAC-SHA256 signed tokens', () => {
  const baseTime = new Date('2026-01-01T00:00:00.000Z');

  it('signs and verifies confirm token with 7d TTL', async () => {
    const token = await signConfirmToken('sub-123', SECRET, baseTime);
    expect(token.startsWith('v1.')).toBe(true);
    expect(token.split('.')).toHaveLength(3);

    // Valid right before 7d expiry
    const almostExpired = new Date(baseTime.getTime() + (DEFAULT_TOKEN_TTL_SECONDS - 1) * 1000);
    const ok = await verifyToken(token, SECRET, {
      expectedAction: 'confirm',
      expectedSubscriberId: 'sub-123',
      now: almostExpired,
    });
    expect(ok).toEqual({
      ok: true,
      payload: {
        action: 'confirm',
        subscriberId: 'sub-123',
        iat: Math.floor(baseTime.getTime() / 1000),
        exp: Math.floor(baseTime.getTime() / 1000) + DEFAULT_TOKEN_TTL_SECONDS,
      },
    });

    // Expired at exactly 7d
    const atExpiry = new Date(baseTime.getTime() + DEFAULT_TOKEN_TTL_SECONDS * 1000);
    const expired = await verifyToken(token, SECRET, {
      expectedAction: 'confirm',
      now: atExpiry,
    });
    expect(expired).toEqual({ ok: false, reason: 'expired' });
  });

  it('signs and verifies unsubscribe token with no expiry', async () => {
    const token = await signUnsubscribeToken('sub-456', SECRET, baseTime);
    const tenYearsLater = new Date('2036-01-01T00:00:00.000Z');
    const result = await verifyToken(token, SECRET, {
      expectedAction: 'unsubscribe',
      now: tenYearsLater,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload.action).toBe('unsubscribe');
      if (result.payload.action === 'unsubscribe') {
        expect(result.payload.subscriberId).toBe('sub-456');
        expect(result.payload.exp).toBeUndefined();
      }
    }
  });

  it('signs and verifies owner_approve and owner_cancel tokens scoped to sendId', async () => {
    const approve = await signOwnerActionToken('owner_approve', 'send-abc', SECRET, baseTime);
    const cancel = await signOwnerActionToken('owner_cancel', 'send-abc', SECRET, baseTime);

    const okApprove = await verifyToken(approve, SECRET, {
      expectedAction: 'owner_approve',
      expectedSendId: 'send-abc',
      now: baseTime,
    });
    expect(okApprove.ok).toBe(true);

    // Wrong sendId scope
    const wrongScope = await verifyToken(approve, SECRET, {
      expectedAction: 'owner_approve',
      expectedSendId: 'send-other',
      now: baseTime,
    });
    expect(wrongScope).toEqual({ ok: false, reason: 'scope_mismatch' });

    // Wrong action
    const wrongAction = await verifyToken(cancel, SECRET, {
      expectedAction: 'owner_approve',
      expectedSendId: 'send-abc',
      now: baseTime,
    });
    expect(wrongAction).toEqual({ ok: false, reason: 'action_mismatch' });

    // Expired after 7d
    const expired = await verifyToken(cancel, SECRET, {
      expectedAction: 'owner_cancel',
      expectedSendId: 'send-abc',
      now: new Date(baseTime.getTime() + DEFAULT_TOKEN_TTL_SECONDS * 1000 + 1000),
    });
    expect(expired).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects tampered payload, tampered signature, wrong secret, and malformed tokens', async () => {
    const token = await signToken(
      { action: 'confirm', subscriberId: 'sub-1', now: baseTime },
      SECRET,
    );
    const [ver, payloadB64, sigB64] = token.split('.');

    // Tamper payload
    const fakePayload = base64UrlEncode(
      new TextEncoder().encode(
        JSON.stringify({ a: 'confirm', sub: 'sub-2', iat: 1, exp: 9999999999 }),
      ),
    );
    expect(await verifyToken(`${ver}.${fakePayload}.${sigB64}`, SECRET, { now: baseTime })).toEqual(
      {
        ok: false,
        reason: 'invalid_signature',
      },
    );

    // Tamper signature byte
    const sigBytes = requireDefined(base64UrlDecode(requireDefined(sigB64, 'sigB64')), 'sigBytes');
    sigBytes[0] = (requireDefined(sigBytes[0], 'sigBytes[0]') ^ 0xff) & 0xff;
    const tamperedSig = base64UrlEncode(sigBytes);
    expect(
      await verifyToken(`${ver}.${payloadB64}.${tamperedSig}`, SECRET, { now: baseTime }),
    ).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });

    // Wrong secret
    expect(await verifyToken(token, ALT_SECRET, { now: baseTime })).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });

    // Malformed
    expect(await verifyToken('', SECRET)).toEqual({ ok: false, reason: 'malformed' });
    expect(await verifyToken('v2.abc.def', SECRET)).toEqual({ ok: false, reason: 'malformed' });
    expect(await verifyToken('only.two', SECRET)).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('crypto: verifyAdminBearer', () => {
  it('validates Bearer token using constant-time compare', () => {
    const reqValid = new Request('https://example.com/api/subscribers', {
      headers: { Authorization: 'Bearer my-secret-admin-key' },
    });
    expect(verifyAdminBearer(reqValid, 'my-secret-admin-key')).toBe(true);
    expect(verifyAdminBearer(reqValid, 'my-secret-admin-keY')).toBe(false);
    expect(verifyAdminBearer(reqValid, '')).toBe(false);

    const reqLower = new Request('https://example.com/api/subscribers', {
      headers: { authorization: 'bearer my-secret-admin-key' },
    });
    expect(verifyAdminBearer(reqLower, 'my-secret-admin-key')).toBe(true);

    const reqMissing = new Request('https://example.com/api/subscribers');
    expect(verifyAdminBearer(reqMissing, 'my-secret-admin-key')).toBe(false);

    const reqBasic = new Request('https://example.com/api/subscribers', {
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(verifyAdminBearer(reqBasic, 'my-secret-admin-key')).toBe(false);
  });
});

describe('crypto: verifyTurnstile', () => {
  it('posts form-encoded parameters to Cloudflare Turnstile siteverify', async () => {
    let capturedUrl = '';
    let capturedBody = '';
    let capturedContentType = '';

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? '');
      capturedContentType = new Headers(init?.headers).get('content-type') ?? '';
      return new Response(
        JSON.stringify({
          success: true,
          'error-codes': [],
          hostname: 'joeparavisini.com',
          action: 'subscribe',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await verifyTurnstile('tok_123', 'sec_456', '203.0.113.10', mockFetch);
    expect(capturedUrl).toBe(TURNSTILE_SITEVERIFY_URL);
    expect(capturedContentType).toContain('application/x-www-form-urlencoded');
    const parsed = new URLSearchParams(capturedBody);
    expect(parsed.get('secret')).toBe('sec_456');
    expect(parsed.get('response')).toBe('tok_123');
    expect(parsed.get('remoteip')).toBe('203.0.113.10');
    expect(res).toEqual({
      ok: true,
      errorCodes: [],
      hostname: 'joeparavisini.com',
      action: 'subscribe',
      cdata: undefined,
    });
  });

  it('handles missing token, failed verification, HTTP errors, and network errors', async () => {
    expect(await verifyTurnstile('', 'sec')).toEqual({
      ok: false,
      errorCodes: ['missing-input-response'],
    });
    expect(await verifyTurnstile('tok', '')).toEqual({
      ok: false,
      errorCodes: ['missing-input-secret'],
    });

    const failFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), {
        status: 200,
      });
    expect(await verifyTurnstile('bad', 'sec', undefined, failFetch)).toEqual({
      ok: false,
      errorCodes: ['invalid-input-response'],
      hostname: undefined,
      action: undefined,
      cdata: undefined,
    });

    const httpErrFetch: typeof fetch = async () => new Response('upstream err', { status: 502 });
    expect(await verifyTurnstile('tok', 'sec', undefined, httpErrFetch)).toEqual({
      ok: false,
      errorCodes: ['siteverify-http-502'],
    });

    const netErrFetch: typeof fetch = async () => {
      throw new Error('network down');
    };
    expect(await verifyTurnstile('tok', 'sec', undefined, netErrFetch)).toEqual({
      ok: false,
      errorCodes: ['siteverify-network-error'],
    });
  });
});

// ---------------------------------------------------------------------------
// D1 Repository tests (backed by real SQLite + 0001_initial.sql)
// ---------------------------------------------------------------------------

describe('db/queries: subscribers lifecycle, suppression & import', () => {
  let db: TestD1Database;

  beforeEach(() => {
    db = createTestD1();
  });

  afterEach(() => {
    db.close();
  });

  it('handles double opt-in, cooldown, active immutability, unsubscribe, and re-subscribe', async () => {
    const t0 = new Date('2026-01-01T10:00:00.000Z');
    const created = await upsertPending(db, {
      email: '  Ada@Example.COM ',
      tags: ['Writing', 'writing', 'Engineering'],
      metadata: { first_name: 'Ada' },
      source: 'writing-footer',
      confirmationCooldownMinutes: 60,
      now: t0,
    });

    expect(created.outcome).toBe('created');
    expect(created.shouldSendConfirmation).toBe(true);
    expect(created.subscriber.email).toBe('ada@example.com');
    expect(created.subscriber.status).toBe('pending');
    expect(created.subscriber.tags).toEqual(['Writing', 'Engineering']);
    expect(created.subscriber.metadata).toEqual({ first_name: 'Ada' });

    // Within cooldown window
    const t1 = new Date('2026-01-01T10:30:00.000Z');
    const cooled = await upsertPending(db, {
      email: 'ada@example.com',
      confirmationCooldownMinutes: 60,
      now: t1,
    });
    expect(cooled.outcome).toBe('cooldown');
    expect(cooled.shouldSendConfirmation).toBe(false);

    // After cooldown window
    const t2 = new Date('2026-01-01T11:05:00.000Z');
    const resent = await upsertPending(db, {
      email: 'ada@example.com',
      tags: ['AI'],
      confirmationCooldownMinutes: 60,
      now: t2,
    });
    expect(resent.outcome).toBe('updated_pending');
    expect(resent.shouldSendConfirmation).toBe(true);
    expect(resent.subscriber.tags).toEqual(['Writing', 'Engineering', 'AI']);

    // Confirm transitions pending -> active (idempotent)
    const t3 = new Date('2026-01-01T11:10:00.000Z');
    const confirmed = await confirmSubscriber(db, created.subscriber.id, t3);
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.subscriber?.status).toBe('active');
    expect(confirmed.subscriber?.confirmedAt).toBe(t3.toISOString());

    const confirmedAgain = await confirmSubscriber(db, created.subscriber.id, t3);
    expect(confirmedAgain.status).toBe('already_active');

    // Public upsert on active subscriber must NOT mutate it
    const activeAttempt = await upsertPending(db, {
      email: 'ada@example.com',
      tags: ['injected-tag'],
      metadata: { first_name: 'Hacker' },
      now: t3,
    });
    expect(activeAttempt.outcome).toBe('already_active');
    expect(activeAttempt.shouldSendConfirmation).toBe(false);
    expect(activeAttempt.subscriber.metadata.first_name).toBe('Ada');
    expect(activeAttempt.subscriber.tags).not.toContain('injected-tag');

    // Unsubscribe and allow re-subscribe via double opt-in
    const t4 = new Date('2026-01-02T00:00:00.000Z');
    const unsub = await unsubscribeSubscriber(db, created.subscriber.id, t4);
    expect(unsub?.status).toBe('unsubscribed');
    expect(unsub?.unsubscribedAt).toBe(t4.toISOString());

    const t5 = new Date('2026-01-03T00:00:00.000Z');
    const resub = await upsertPending(db, { email: 'ada@example.com', now: t5 });
    expect(resub.outcome).toBe('resubscribed_pending');
    expect(resub.shouldSendConfirmation).toBe(true);
    expect(resub.subscriber.status).toBe('pending');
  });

  it('enforces bounce/complaint suppression and soft-bounce threshold + reset', async () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const { subscriber: sub } = await adminUpsertSubscriber(
      db,
      { email: 'soft@example.com', status: 'active' },
      t0,
    );

    const b1 = await recordSoftBounce(db, sub.id, 3, t0);
    expect(b1.suppressed).toBe(false);
    expect(b1.subscriber?.softBounceCount).toBe(1);
    expect(b1.subscriber?.status).toBe('active');

    const b2 = await recordSoftBounce(db, sub.id, 3, t0);
    expect(b2.suppressed).toBe(false);
    expect(b2.subscriber?.softBounceCount).toBe(2);

    // Delivered event resets soft bounce count
    await resetSoftBounce(db, sub.id, t0);
    expect((await findById(db, sub.id))?.softBounceCount).toBe(0);

    // 3 consecutive soft bounces suppress as 'bounced'
    await recordSoftBounce(db, sub.id, 3, t0);
    await recordSoftBounce(db, sub.id, 3, t0);
    const b3 = await recordSoftBounce(db, sub.id, 3, t0);
    expect(b3.suppressed).toBe(true);
    expect(b3.subscriber?.status).toBe('bounced');
    expect(b3.subscriber?.suppressedAt).toBe(t0.toISOString());

    // Public subscribe and confirm MUST NOT unsuppress a bounced subscriber
    const retrySub = await upsertPending(db, { email: 'soft@example.com', now: t0 });
    expect(retrySub.outcome).toBe('suppressed');
    expect(retrySub.shouldSendConfirmation).toBe(false);

    const confirmSuppressed = await confirmSubscriber(db, sub.id, t0);
    expect(confirmSuppressed.status).toBe('suppressed');

    // Unsubscribe must not downgrade 'bounced' to 'unsubscribed'
    const unsubSuppressed = await unsubscribeSubscriber(db, sub.id, t0);
    expect(unsubSuppressed?.status).toBe('bounced');

    // Hard suppression to 'complained' is not downgraded to 'bounced'
    await suppressSubscriber(db, sub.id, 'complained', t0);
    expect((await findById(db, sub.id))?.status).toBe('complained');
    await suppressSubscriber(db, sub.id, 'bounced', t0);
    expect((await findById(db, sub.id))?.status).toBe('complained');
  });

  it('supports listSubscribers filters, patch, delete, export, and pruneExpiredPending', async () => {
    const tOld = new Date('2026-01-01T00:00:00.000Z');
    const tRecent = new Date('2026-01-10T00:00:00.000Z');
    const tNow = new Date('2026-01-12T00:00:00.000Z');

    const a = await adminUpsertSubscriber(
      db,
      { email: 'alice@example.com', status: 'active', tags: ['engineering', 'writing'] },
      tOld,
    );
    const b = await adminUpsertSubscriber(
      db,
      { email: 'bob_dev@example.com', status: 'active', tags: ['writing'] },
      tRecent,
    );
    await adminUpsertSubscriber(db, { email: 'old-pending@example.com', status: 'pending' }, tOld);
    await adminUpsertSubscriber(
      db,
      { email: 'fresh-pending@example.com', status: 'pending' },
      tRecent,
    );

    // Filter by tag (case-insensitive)
    const engList = await listSubscribers(db, { tag: 'ENGINEERING' });
    expect(engList.total).toBe(1);
    expect(engList.subscribers[0]?.email).toBe('alice@example.com');

    // Filter by q with LIKE wildcard character '_' escaped properly
    const qList = await listSubscribers(db, { q: 'bob_' });
    expect(qList.total).toBe(1);
    expect(qList.subscribers[0]?.email).toBe('bob_dev@example.com');

    // Pagination
    const paged = await listSubscribers(db, { status: 'active', limit: 1, offset: 1 });
    expect(paged.total).toBe(2);
    expect(paged.subscribers).toHaveLength(1);

    // Patch subscriber (suppress then manual unsuppress)
    const patchedSuppressed = await patchSubscriber(
      db,
      a.subscriber.id,
      { status: 'bounced', metadata: { first_name: 'Alice' } },
      tNow,
    );
    expect(patchedSuppressed?.status).toBe('bounced');
    expect(patchedSuppressed?.metadata).toEqual({ first_name: 'Alice' });

    const patchedActive = await patchSubscriber(db, a.subscriber.id, { status: 'active' }, tNow);
    expect(patchedActive?.status).toBe('active');
    expect(patchedActive?.suppressedAt).toBeNull();

    // Prune expired pending (7d TTL -> deletes old-pending, keeps fresh-pending)
    const pruned = await pruneExpiredPending(db, 7, tNow);
    expect(pruned).toBe(1);
    expect(await findByEmail(db, 'old-pending@example.com')).toBeNull();
    expect(await findByEmail(db, 'fresh-pending@example.com')).not.toBeNull();

    // Export & delete
    const exported = await exportSubscribers(db, { status: 'active' });
    expect(exported.map((s) => s.email)).toEqual(['alice@example.com', 'bob_dev@example.com']);

    expect(await deleteSubscriber(db, b.subscriber.id)).toBe(true);
    expect(await deleteSubscriber(db, b.subscriber.id)).toBe(false);
    expect(await findById(db, b.subscriber.id)).toBeNull();
  });

  it('pruneExpiredPending preserves returning unsubscribed and recently-refreshed pending subscribers', async () => {
    const tMonthsAgo = new Date('2025-10-01T00:00:00.000Z');
    const tDay0 = new Date('2026-01-01T00:00:00.000Z');
    const tDay6 = new Date('2026-01-07T00:00:00.000Z');
    const tDay8 = new Date('2026-01-09T00:00:00.000Z');
    const tDay15 = new Date('2026-01-16T00:00:00.000Z');

    // Old unsubscribed user who re-subscribes on day 8
    await adminUpsertSubscriber(
      db,
      { email: 'returning@example.com', status: 'unsubscribed' },
      tMonthsAgo,
    );
    const resub = await upsertPending(db, { email: 'returning@example.com', now: tDay8 });
    expect(resub.outcome).toBe('resubscribed_pending');

    // Pending user created on day 0 who refreshes confirmation on day 6
    await upsertPending(db, { email: 'refreshed@example.com', now: tDay0 });
    const refreshed = await upsertPending(db, {
      email: 'refreshed@example.com',
      confirmationCooldownMinutes: 60,
      now: tDay6,
    });
    expect(refreshed.outcome).toBe('updated_pending');

    // Truly stale pending user created on day 0 and never refreshed
    await upsertPending(db, { email: 'stale@example.com', now: tDay0 });

    // On day 8 (7d TTL): only stale@example.com is pruned; returning & refreshed survive
    expect(await pruneExpiredPending(db, 7, tDay8)).toBe(1);
    expect(await findByEmail(db, 'stale@example.com')).toBeNull();
    expect(await findByEmail(db, 'returning@example.com')).not.toBeNull();
    expect(await findByEmail(db, 'refreshed@example.com')).not.toBeNull();

    // On day 15 (7d TTL): refreshed (sent day 6) is now expired, returning (sent day 8 -> exactly 7d, not < cutoff) survives until past cutoff
    expect(await pruneExpiredPending(db, 7, tDay15)).toBe(1);
    expect(await findByEmail(db, 'refreshed@example.com')).toBeNull();
    expect(await findByEmail(db, 'returning@example.com')).not.toBeNull();

    // 1 second later returning is also pruned
    expect(await pruneExpiredPending(db, 7, new Date(tDay15.getTime() + 1000))).toBe(1);
    expect(await findByEmail(db, 'returning@example.com')).toBeNull();
  });

  it('bulkImportSubscribers preserves statuses and never unsuppresses bounced/complained rows', async () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const t1 = new Date('2026-01-05T00:00:00.000Z');

    await adminUpsertSubscriber(db, { email: 'bounced@example.com', status: 'bounced' }, t0);
    await adminUpsertSubscriber(db, { email: 'complained@example.com', status: 'complained' }, t0);
    await adminUpsertSubscriber(db, { email: 'unsub@example.com', status: 'unsubscribed' }, t0);
    await adminUpsertSubscriber(
      db,
      { email: 'active@example.com', status: 'active', tags: ['orig'], metadata: { a: '1' } },
      t0,
    );

    const res = await bulkImportSubscribers(
      db,
      [
        { email: 'bounced@example.com', status: 'active', tags: ['imported'] },
        { email: 'complained@example.com', status: 'active' },
        { email: 'unsub@example.com', status: 'active' },
        { email: 'active@example.com', status: 'active', tags: ['new'], metadata: { b: '2' } },
        {
          email: 'fresh-bounced@example.com',
          status: 'bounced',
          createdAt: '2025-05-01T00:00:00.000Z',
        },
        { email: 'fresh-unsub@example.com', status: 'unsubscribed' },
        { email: 'fresh-active@example.com', status: 'active', tags: ['vip'] },
        { email: 'not-an-email', status: 'active' },
      ],
      t1,
    );

    expect(res.inserted).toBe(3);
    expect(res.updated).toBe(4);
    expect(res.skipped).toBe(1);
    expect(res.preservedSuppressed).toBe(2);
    expect(res.errors).toHaveLength(1);

    expect((await findByEmail(db, 'bounced@example.com'))?.status).toBe('bounced');
    expect((await findByEmail(db, 'complained@example.com'))?.status).toBe('complained');
    expect((await findByEmail(db, 'unsub@example.com'))?.status).toBe('unsubscribed');

    const mergedActive = await findByEmail(db, 'active@example.com');
    expect(mergedActive?.status).toBe('active');
    expect(mergedActive?.tags).toEqual(['orig', 'new']);
    expect(mergedActive?.metadata).toEqual({ a: '1', b: '2' });

    const freshBounced = await findByEmail(db, 'fresh-bounced@example.com');
    expect(freshBounced?.status).toBe('bounced');
    expect(freshBounced?.createdAt).toBe('2025-05-01T00:00:00.000Z');
    expect((await findByEmail(db, 'fresh-unsub@example.com'))?.status).toBe('unsubscribed');
    expect((await findByEmail(db, 'fresh-active@example.com'))?.status).toBe('active');
  });
});

describe('db/queries: feeds, sends, outbox deliveries & webhook events', () => {
  let db: TestD1Database;

  beforeEach(() => {
    db = createTestD1();
  });

  afterEach(() => {
    db.close();
  });

  it('tracks feed state and idempotent feed items', async () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    expect(await getFeedState(db, 'writing')).toBeNull();
    expect(await hasFeedItems(db, 'writing')).toBe(false);

    await upsertFeedState(db, {
      feedId: 'writing',
      etag: '"etag-1"',
      seededAt: t0.toISOString(),
      lastPolledAt: t0.toISOString(),
    });
    // Partial update preserves etag & seededAt
    const updatedState = await upsertFeedState(db, {
      feedId: 'writing',
      lastError: null,
      lastModified: 'Thu, 01 Jan 2026 00:00:00 GMT',
    });
    expect(updatedState.etag).toBe('"etag-1"');
    expect(updatedState.seededAt).toBe(t0.toISOString());
    expect(updatedState.lastModified).toBe('Thu, 01 Jan 2026 00:00:00 GMT');

    const first = await insertFeedItem(
      db,
      {
        feedId: 'writing',
        guid: 'post-1',
        url: 'https://example.com/post-1',
        title: 'Post 1',
        status: 'seeded',
      },
      t0,
    );
    expect(first.inserted).toBe(true);
    expect(await hasFeedItems(db, 'writing')).toBe(true);

    // Duplicate (feed_id, guid) is ignored idempotently
    const dup = await insertFeedItem(
      db,
      {
        feedId: 'writing',
        guid: 'post-1',
        url: 'https://example.com/post-1',
        title: 'Post 1 Duplicate',
        status: 'queued',
      },
      t0,
    );
    expect(dup.inserted).toBe(false);
    expect(dup.item.status).toBe('seeded');
    expect((await findFeedItem(db, 'writing', 'post-1'))?.id).toBe(first.item.id);
  });

  it('runs full send lifecycle: scheduled -> sending -> outbox claim -> retry -> sent -> webhook stats', async () => {
    const t0 = new Date('2026-01-01T12:00:00.000Z');
    const tDue = new Date('2026-01-01T12:30:00.000Z');

    const { subscriber: s1 } = await adminUpsertSubscriber(
      db,
      { email: 'eng@example.com', status: 'active', tags: ['engineering'] },
      t0,
    );
    const { subscriber: s2 } = await adminUpsertSubscriber(
      db,
      { email: 'both@example.com', status: 'active', tags: ['engineering', 'writing'] },
      t0,
    );
    await adminUpsertSubscriber(
      db,
      { email: 'other@example.com', status: 'active', tags: ['other'] },
      t0,
    );
    await adminUpsertSubscriber(
      db,
      { email: 'suppressed@example.com', status: 'bounced', tags: ['engineering'] },
      t0,
    );

    // Target tags filter only active matching subscribers
    const targets = await listActiveSubscribersForSend(db, ['ENGINEERING']);
    expect(targets.map((s) => s.email).sort()).toEqual(['both@example.com', 'eng@example.com']);

    // Create scheduled send
    const send = await createSend(
      db,
      {
        sourceType: 'rss',
        feedId: 'writing',
        externalGuid: 'guid-1',
        canonicalUrl: 'https://example.com/post',
        subject: 'Original Subject',
        bodyHtml: '<p>Original</p>',
        bodyText: 'Original',
        targetTags: ['engineering'],
        status: 'scheduled',
        scheduledFor: tDue.toISOString(),
      },
      t0,
    );

    expect(await listDueScheduledSends(db, t0)).toHaveLength(0);
    expect(await listDueScheduledSends(db, tDue)).toHaveLength(1);

    // Update content during grace-window re-fetch & mark owner notified
    const updatedSend = await updateSendContent(
      db,
      send.id,
      { subject: 'Edited Subject', bodyHtml: '<p>Edited</p>', bodyText: 'Edited' },
      tDue,
    );
    expect(updatedSend?.subject).toBe('Edited Subject');
    expect(await markOwnerNotified(db, send.id, tDue)).toBe(true);

    // Guarded status transition rejects wrong expected status, accepts 'scheduled'
    expect(
      await updateSendStatus(db, send.id, 'sending', { expectedStatuses: ['draft'], now: tDue }),
    ).toBeNull();
    const sending = await updateSendStatus(db, send.id, 'sending', {
      expectedStatuses: ['scheduled'],
      now: tDue,
    });
    expect(sending?.status).toBe('sending');
    expect(sending?.startedAt).toBe(tDue.toISOString());

    // Enqueue deliveries (idempotent on re-run)
    const count1 = await enqueueDeliveriesForSend(db, send.id, { now: tDue });
    const count2 = await enqueueDeliveriesForSend(db, send.id, { now: tDue });
    expect(count1).toBe(2);
    expect(count2).toBe(0);

    // Claim batch
    const claimed = await claimPendingDeliveries(db, 10, { now: tDue });
    expect(claimed).toHaveLength(2);
    expect(claimed[0]?.delivery.status).toBe('sending');
    expect(claimed[0]?.delivery.attemptCount).toBe(1);

    // Re-claiming immediately returns 0 (no double-send!)
    expect(await claimPendingDeliveries(db, 10, { now: tDue })).toHaveLength(0);

    // Mark first delivery sent
    const d1 = requireDefined(
      claimed.find((c) => c.subscriber.id === s1.id),
      'delivery d1',
    );
    const d2 = requireDefined(
      claimed.find((c) => c.subscriber.id === s2.id),
      'delivery d2',
    );
    expect(await markDeliverySent(db, d1.delivery.id, 'msg_111', tDue)).toBe(true);
    const foundByMsg = await findDeliveryByProviderMessageId(db, 'msg_111');
    expect(foundByMsg?.id).toBe(d1.delivery.id);

    // Mark second delivery retryable failure -> exponential backoff 2^1 * 5 = 10 min
    const retryRes = await markDeliveryRetryOrFailed(db, d2.delivery.id, '429 rate limited', {
      retryable: true,
      maxRetries: 3,
      now: tDue,
    });
    expect(retryRes.status).toBe('pending');
    expect(retryRes.nextAttemptAt).toBe(new Date(tDue.getTime() + 10 * 60_000).toISOString());

    // Not finalized yet while d2 is still pending
    expect(await finalizeCompletedSends(db, tDue)).toEqual([]);

    // Claim before backoff time returns 0; claim at backoff time returns d2
    const beforeBackoff = new Date(tDue.getTime() + 9 * 60_000);
    expect(await claimPendingDeliveries(db, 10, { now: beforeBackoff })).toHaveLength(0);

    const atBackoff = new Date(tDue.getTime() + 10 * 60_000);
    const claimedRetry = await claimPendingDeliveries(db, 10, { now: atBackoff });
    expect(claimedRetry).toHaveLength(1);
    expect(claimedRetry[0]?.delivery.attemptCount).toBe(2);

    // Mark permanent failure -> failed
    const permFail = await markDeliveryRetryOrFailed(db, d2.delivery.id, '422 invalid recipient', {
      retryable: false,
      maxRetries: 3,
      now: atBackoff,
    });
    expect(permFail).toEqual({ status: 'failed', nextAttemptAt: null });

    // Finalize send (1 sent, 1 failed -> 'sent')
    expect(await finalizeCompletedSends(db, atBackoff)).toEqual([send.id]);
    expect((await getSendById(db, send.id))?.status).toBe('sent');

    // Re-queue failed deliveries brings send back to 'sending'
    const requeued = await retryFailedDeliveriesForSend(db, send.id, atBackoff);
    expect(requeued).toBe(1);
    expect((await getSendById(db, send.id))?.status).toBe('sending');

    // Cancel pending deliveries if subscriber unsubscribes mid-flight
    const canceled = await cancelPendingDeliveriesForSubscriber(db, s2.id, atBackoff);
    expect(canceled).toBe(1);
    expect(await finalizeCompletedSends(db, atBackoff)).toEqual([send.id]);

    // Insert idempotent webhook events and check aggregate stats
    const w1 = await insertWebhookEventIdempotent(
      db,
      {
        provider: 'resend',
        providerEventId: 'evt-1',
        eventType: 'delivered',
        providerMessageId: 'msg_111',
        subscriberId: s1.id,
        sendId: send.id,
        payload: { ok: true },
      },
      atBackoff,
    );
    const w1Dup = await insertWebhookEventIdempotent(
      db,
      {
        provider: 'resend',
        providerEventId: 'evt-1',
        eventType: 'delivered',
        providerMessageId: 'msg_111',
        subscriberId: s1.id,
        sendId: send.id,
        payload: { ok: true },
      },
      atBackoff,
    );
    expect(w1.inserted).toBe(true);
    expect(w1Dup.inserted).toBe(false);

    await insertWebhookEventIdempotent(
      db,
      {
        provider: 'resend',
        providerEventId: 'evt-2',
        eventType: 'opened',
        providerMessageId: 'msg_111',
        subscriberId: s1.id,
        sendId: send.id,
        payload: {},
      },
      atBackoff,
    );

    const list = await listSendsWithStats(db);
    expect(list).toHaveLength(1);
    expect(list[0]?.stats).toEqual({
      totalDeliveries: 2,
      pending: 0,
      sending: 0,
      sent: 1,
      failed: 0,
      skipped: 1,
      delivered: 1,
      bouncedHard: 0,
      bouncedSoft: 0,
      complained: 0,
      opened: 1,
      clicked: 0,
    });

    const singleWithStats = await getSendWithStats(db, send.id);
    expect(singleWithStats?.stats.delivered).toBe(1);
    expect(singleWithStats?.stats.opened).toBe(1);
  });

  it('skips pending deliveries at claim time if subscriber became non-active mid-campaign', async () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const { subscriber: sub } = await adminUpsertSubscriber(
      db,
      { email: 'race@example.com', status: 'active' },
      t0,
    );
    const send = await createSend(
      db,
      {
        sourceType: 'manual',
        subject: 'Race test',
        bodyHtml: '<p>Hi</p>',
        bodyText: 'Hi',
        status: 'sending',
      },
      t0,
    );
    expect(await enqueueDeliveriesForSend(db, send.id, { now: t0 })).toBe(1);

    // Simulate out-of-band status change directly in DB without canceling deliveries
    await db.prepare(`UPDATE subscribers SET status = 'bounced' WHERE id = ?`).bind(sub.id).run();

    const claimed = await claimPendingDeliveries(db, 10, { now: t0 });
    expect(claimed).toHaveLength(0);

    const withStats = await getSendWithStats(db, send.id);
    expect(withStats?.stats.skipped).toBe(1);
    expect(withStats?.stats.pending).toBe(0);
  });

  it('marks delivery failed after maxRetries, finalizes all-failed send as failed, and reclaims stale sending rows', async () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    await adminUpsertSubscriber(db, { email: 'only@example.com', status: 'active' }, t0);
    const send = await createSend(
      db,
      {
        sourceType: 'manual',
        subject: 'Failure test',
        bodyHtml: '<p>Hi</p>',
        bodyText: 'Hi',
        status: 'sending',
      },
      t0,
    );
    expect(await enqueueDeliveriesForSend(db, send.id, { now: t0 })).toBe(1);

    // Claim attempt 1 and simulate crash (never marked sent or failed)
    const firstClaim = await claimPendingDeliveries(db, 10, { now: t0 });
    expect(firstClaim).toHaveLength(1);
    expect(firstClaim[0]?.delivery.attemptCount).toBe(1);

    // Reclaim after 20 min stale window -> attempt 2
    const tLater = new Date(t0.getTime() + 20 * 60_000);
    const reclaimed = await claimPendingDeliveries(db, 10, {
      now: tLater,
      staleSendingMinutes: 15,
    });
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]?.delivery.attemptCount).toBe(2);

    // Exceed maxRetries=2 -> transitions to failed even when retryable: true
    const reclaimedFirst = requireDefined(reclaimed[0], 'reclaimed[0]');
    const exhausted = await markDeliveryRetryOrFailed(db, reclaimedFirst.delivery.id, '503 down', {
      retryable: true,
      maxRetries: 2,
      now: tLater,
    });
    expect(exhausted).toEqual({ status: 'failed', nextAttemptAt: null });

    // Send with 0 sent and >0 failed finalizes to 'failed'
    expect(await finalizeCompletedSends(db, tLater)).toEqual([send.id]);
    expect((await getSendById(db, send.id))?.status).toBe('failed');

    // D1 helper rejects undefined bind parameters like real D1
    expect(() => db.prepare('SELECT ?').bind(undefined)).toThrow(/D1_TYPE_ERROR/);
  });
});
