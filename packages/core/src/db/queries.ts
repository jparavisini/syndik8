import type { EmailProvider, WebhookEventType } from '../transports/interface.js';
import type {
  DeliveryRecord,
  DeliveryStatus,
  RenderMode,
  SendRecord,
  SendSourceType,
  SendStatus,
  Subscriber,
  SubscriberStatus,
} from '../types.js';

// ---------------------------------------------------------------------------
// Domain types specific to DB repository
// ---------------------------------------------------------------------------

export interface FeedStateRecord {
  feedId: string;
  etag: string | null;
  lastModified: string | null;
  seededAt: string | null;
  lastPolledAt: string | null;
  lastError: string | null;
}

export type FeedItemStatus = 'seeded' | 'queued' | 'skipped';

export interface FeedItemRecord {
  id: string;
  feedId: string;
  guid: string;
  url: string;
  title: string;
  publishedAt: string | null;
  status: FeedItemStatus;
  sendId: string | null;
  discoveredAt: string;
}

export interface SendStats {
  totalDeliveries: number;
  pending: number;
  sending: number;
  sent: number;
  failed: number;
  skipped: number;
  delivered: number;
  bouncedHard: number;
  bouncedSoft: number;
  complained: number;
  opened: number;
  clicked: number;
}

export interface SendWithStats extends SendRecord {
  stats: SendStats;
}

export interface UpsertPendingInput {
  email: string;
  tags?: string[];
  metadata?: Record<string, string>;
  source?: string | null;
  confirmationCooldownMinutes?: number;
  now?: Date;
}

export type UpsertPendingOutcome =
  | 'created'
  | 'updated_pending'
  | 'resubscribed_pending'
  | 'cooldown'
  | 'already_active'
  | 'suppressed';

export interface UpsertPendingResult {
  outcome: UpsertPendingOutcome;
  subscriber: Subscriber;
  shouldSendConfirmation: boolean;
}

export interface ConfirmSubscriberResult {
  status: 'confirmed' | 'already_active' | 'suppressed' | 'not_found' | 'invalid_state';
  subscriber: Subscriber | null;
}

export interface ListSubscribersFilter {
  status?: SubscriberStatus;
  tag?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListSubscribersResult {
  subscribers: Subscriber[];
  total: number;
  limit: number;
  offset: number;
}

export interface AdminUpsertSubscriberInput {
  email: string;
  status?: SubscriberStatus;
  tags?: string[];
  metadata?: Record<string, string>;
  source?: string | null;
}

export interface PatchSubscriberInput {
  status?: SubscriberStatus;
  tags?: string[];
  metadata?: Record<string, string>;
  source?: string | null;
}

export interface BulkImportRow {
  email: string;
  status?: SubscriberStatus;
  tags?: string[];
  metadata?: Record<string, string>;
  source?: string | null;
  createdAt?: string | null;
}

export interface BulkImportResult {
  inserted: number;
  updated: number;
  skipped: number;
  preservedSuppressed: number;
  errors: Array<{ index: number; email: string; reason: string }>;
}

export interface UpsertFeedStateInput {
  feedId: string;
  etag?: string | null;
  lastModified?: string | null;
  seededAt?: string | null;
  lastPolledAt?: string | null;
  lastError?: string | null;
}

export interface InsertFeedItemInput {
  id?: string;
  feedId: string;
  guid: string;
  url: string;
  title: string;
  publishedAt?: string | null;
  status: FeedItemStatus;
  sendId?: string | null;
}

export interface CreateSendInput {
  id?: string;
  sourceType: SendSourceType;
  feedId?: string | null;
  externalGuid?: string | null;
  canonicalUrl?: string | null;
  subject: string;
  bodyMarkdown?: string | null;
  bodyHtml: string;
  bodyText: string;
  renderMode?: RenderMode;
  targetTags?: string[];
  status?: SendStatus;
  scheduledFor?: string | null;
  startedAt?: string | null;
}

export interface UpdateSendStatusOptions {
  expectedStatuses?: SendStatus[];
  scheduledFor?: string | null;
  now?: Date;
}

export interface UpdateSendContentInput {
  subject?: string;
  bodyMarkdown?: string | null;
  bodyHtml?: string;
  bodyText?: string;
  canonicalUrl?: string | null;
}

export interface ListSendsOptions {
  status?: SendStatus;
  limit?: number;
  offset?: number;
}

export interface EnqueueDeliveriesOptions {
  targetTags?: string[];
  channel?: string;
  now?: Date;
}

export interface ClaimPendingOptions {
  channel?: string;
  now?: Date;
  staleSendingMinutes?: number;
}

export interface ClaimedDelivery {
  delivery: DeliveryRecord;
  subscriber: Subscriber;
}

export interface MarkRetryOptions {
  retryable: boolean;
  maxRetries?: number;
  baseBackoffMinutes?: number;
  now?: Date;
}

export interface InsertWebhookEventInput {
  id?: string;
  provider: EmailProvider;
  providerEventId: string;
  eventType: WebhookEventType;
  providerMessageId?: string | null;
  subscriberId?: string | null;
  sendId?: string | null;
  payload: unknown;
}

// ---------------------------------------------------------------------------
// Raw SQLite row shapes & mappers
// ---------------------------------------------------------------------------

interface SubscriberRow {
  id: string;
  email: string;
  status: SubscriberStatus;
  tags_json: string;
  metadata_json: string;
  source: string | null;
  soft_bounce_count: number;
  confirmation_sent_at: string | null;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
  suppressed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface FeedStateRow {
  feed_id: string;
  etag: string | null;
  last_modified: string | null;
  seeded_at: string | null;
  last_polled_at: string | null;
  last_error: string | null;
}

interface FeedItemRow {
  id: string;
  feed_id: string;
  guid: string;
  url: string;
  title: string;
  published_at: string | null;
  status: FeedItemStatus;
  send_id: string | null;
  discovered_at: string;
}

interface SendRow {
  id: string;
  source_type: SendSourceType;
  feed_id: string | null;
  external_guid: string | null;
  canonical_url: string | null;
  subject: string;
  body_markdown: string | null;
  body_html: string;
  body_text: string;
  render_mode: RenderMode;
  target_tags_json: string;
  status: SendStatus;
  scheduled_for: string | null;
  owner_notified_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface SendWithStatsRow extends SendRow {
  stat_total_deliveries: number;
  stat_pending: number;
  stat_sending: number;
  stat_sent: number;
  stat_failed: number;
  stat_skipped: number;
  stat_delivered: number;
  stat_bounced_hard: number;
  stat_bounced_soft: number;
  stat_complained: number;
  stat_opened: number;
  stat_clicked: number;
}

interface DeliveryRow {
  id: string;
  send_id: string;
  subscriber_id: string;
  channel: string;
  status: DeliveryStatus;
  provider_message_id: string | null;
  attempt_count: number;
  next_attempt_at: string;
  last_error: string | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

interface JoinedDeliverySubscriberRow extends DeliveryRow {
  sub_id: string;
  sub_email: string;
  sub_status: SubscriberStatus;
  sub_tags_json: string;
  sub_metadata_json: string;
  sub_source: string | null;
  sub_soft_bounce_count: number;
  sub_confirmation_sent_at: string | null;
  sub_confirmed_at: string | null;
  sub_unsubscribed_at: string | null;
  sub_suppressed_at: string | null;
  sub_created_at: string;
  sub_updated_at: string;
}

const VALID_SUBSCRIBER_STATUSES = new Set<SubscriberStatus>([
  'pending',
  'active',
  'unsubscribed',
  'bounced',
  'complained',
]);

const SUPPRESSED_STATUSES = new Set<SubscriberStatus>(['bounced', 'complained']);

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizeTags(tags?: string[]): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function mergeTags(existing: string[], incoming?: string[]): string[] {
  if (!incoming || incoming.length === 0) {
    return normalizeTags(existing);
  }
  return normalizeTags([...existing, ...incoming]);
}

function normalizeMetadata(metadata?: Record<string, string>): Record<string, string> {
  if (!metadata) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(metadata)) {
    const key = k.trim();
    if (!key) continue;
    out[key] = String(v);
  }
  return out;
}

function parseJsonStringArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function parseJsonMetadata(json: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') {
        out[k] = v;
      } else if (v !== null && v !== undefined) {
        out[k] = String(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function toIso(date?: Date): string {
  return (date ?? new Date()).toISOString();
}

function mapSubscriber(row: SubscriberRow): Subscriber {
  return {
    id: row.id,
    email: row.email,
    status: row.status,
    tags: parseJsonStringArray(row.tags_json),
    metadata: parseJsonMetadata(row.metadata_json),
    source: row.source,
    softBounceCount: Number(row.soft_bounce_count ?? 0),
    confirmationSentAt: row.confirmation_sent_at,
    confirmedAt: row.confirmed_at,
    unsubscribedAt: row.unsubscribed_at,
    suppressedAt: row.suppressed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapFeedState(row: FeedStateRow): FeedStateRecord {
  return {
    feedId: row.feed_id,
    etag: row.etag,
    lastModified: row.last_modified,
    seededAt: row.seeded_at,
    lastPolledAt: row.last_polled_at,
    lastError: row.last_error,
  };
}

function mapFeedItem(row: FeedItemRow): FeedItemRecord {
  return {
    id: row.id,
    feedId: row.feed_id,
    guid: row.guid,
    url: row.url,
    title: row.title,
    publishedAt: row.published_at,
    status: row.status,
    sendId: row.send_id,
    discoveredAt: row.discovered_at,
  };
}

function mapSend(row: SendRow): SendRecord {
  return {
    id: row.id,
    sourceType: row.source_type,
    feedId: row.feed_id,
    externalGuid: row.external_guid,
    canonicalUrl: row.canonical_url,
    subject: row.subject,
    bodyMarkdown: row.body_markdown,
    bodyHtml: row.body_html,
    bodyText: row.body_text,
    renderMode: row.render_mode,
    targetTags: parseJsonStringArray(row.target_tags_json),
    status: row.status,
    scheduledFor: row.scheduled_for,
    ownerNotifiedAt: row.owner_notified_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSendWithStats(row: SendWithStatsRow): SendWithStats {
  return {
    ...mapSend(row),
    stats: {
      totalDeliveries: Number(row.stat_total_deliveries ?? 0),
      pending: Number(row.stat_pending ?? 0),
      sending: Number(row.stat_sending ?? 0),
      sent: Number(row.stat_sent ?? 0),
      failed: Number(row.stat_failed ?? 0),
      skipped: Number(row.stat_skipped ?? 0),
      delivered: Number(row.stat_delivered ?? 0),
      bouncedHard: Number(row.stat_bounced_hard ?? 0),
      bouncedSoft: Number(row.stat_bounced_soft ?? 0),
      complained: Number(row.stat_complained ?? 0),
      opened: Number(row.stat_opened ?? 0),
      clicked: Number(row.stat_clicked ?? 0),
    },
  };
}

function mapDelivery(row: DeliveryRow): DeliveryRecord {
  return {
    id: row.id,
    sendId: row.send_id,
    subscriberId: row.subscriber_id,
    channel: row.channel,
    status: row.status,
    providerMessageId: row.provider_message_id,
    attemptCount: Number(row.attempt_count ?? 0),
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    sentAt: row.sent_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Subscribers repository
// ---------------------------------------------------------------------------

export async function findByEmail(db: D1Database, email: string): Promise<Subscriber | null> {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  const row = await db
    .prepare('SELECT * FROM subscribers WHERE email = ? LIMIT 1')
    .bind(normalized)
    .first<SubscriberRow>();
  return row ? mapSubscriber(row) : null;
}

export async function findById(db: D1Database, id: string): Promise<Subscriber | null> {
  if (!id) return null;
  const row = await db
    .prepare('SELECT * FROM subscribers WHERE id = ? LIMIT 1')
    .bind(id)
    .first<SubscriberRow>();
  return row ? mapSubscriber(row) : null;
}

/**
 * Public /subscribe upsert enforcing suppression rules, active immutability,
 * and optional confirmation cooldown.
 */
export async function upsertPending(
  db: D1Database,
  input: UpsertPendingInput,
): Promise<UpsertPendingResult> {
  const email = normalizeEmail(input.email);
  if (!email) {
    throw new Error('email is required');
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const incomingTags = normalizeTags(input.tags);
  const incomingMeta = normalizeMetadata(input.metadata);
  const source = input.source ?? null;

  const existing = await findByEmail(db, email);

  if (existing) {
    if (SUPPRESSED_STATUSES.has(existing.status)) {
      return {
        outcome: 'suppressed',
        subscriber: existing,
        shouldSendConfirmation: false,
      };
    }

    if (existing.status === 'active') {
      return {
        outcome: 'already_active',
        subscriber: existing,
        shouldSendConfirmation: false,
      };
    }

    if (existing.status === 'pending') {
      const cooldownMinutes = input.confirmationCooldownMinutes ?? 0;
      if (cooldownMinutes > 0 && existing.confirmationSentAt) {
        const lastSentMs = Date.parse(existing.confirmationSentAt);
        if (Number.isFinite(lastSentMs)) {
          const elapsedMs = now.getTime() - lastSentMs;
          if (elapsedMs < cooldownMinutes * 60_000) {
            return {
              outcome: 'cooldown',
              subscriber: existing,
              shouldSendConfirmation: false,
            };
          }
        }
      }

      const mergedTags = mergeTags(existing.tags, incomingTags);
      const mergedMeta = { ...existing.metadata, ...incomingMeta };
      const nextSource = source ?? existing.source;

      await db
        .prepare(
          `UPDATE subscribers
           SET tags_json = ?, metadata_json = ?, source = ?, confirmation_sent_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(
          JSON.stringify(mergedTags),
          JSON.stringify(mergedMeta),
          nextSource,
          nowIso,
          nowIso,
          existing.id,
        )
        .run();

      const updated = (await findById(db, existing.id)) ?? existing;
      return {
        outcome: 'updated_pending',
        subscriber: updated,
        shouldSendConfirmation: true,
      };
    }

    // status === 'unsubscribed': allow re-subscribing via double opt-in
    const mergedTags = mergeTags(existing.tags, incomingTags);
    const mergedMeta = { ...existing.metadata, ...incomingMeta };
    const nextSource = source ?? existing.source;

    await db
      .prepare(
        `UPDATE subscribers
         SET status = 'pending',
             tags_json = ?,
             metadata_json = ?,
             source = ?,
             confirmation_sent_at = ?,
             unsubscribed_at = NULL,
             updated_at = ?
         WHERE id = ? AND status = 'unsubscribed'`,
      )
      .bind(
        JSON.stringify(mergedTags),
        JSON.stringify(mergedMeta),
        nextSource,
        nowIso,
        nowIso,
        existing.id,
      )
      .run();

    const updated = (await findById(db, existing.id)) ?? existing;
    return {
      outcome: 'resubscribed_pending',
      subscriber: updated,
      shouldSendConfirmation: true,
    };
  }

  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO subscribers (
        id, email, status, tags_json, metadata_json, source,
        soft_bounce_count, confirmation_sent_at, confirmed_at,
        unsubscribed_at, suppressed_at, created_at, updated_at
      ) VALUES (?, ?, 'pending', ?, ?, ?, 0, ?, NULL, NULL, NULL, ?, ?)`,
    )
    .bind(
      id,
      email,
      JSON.stringify(incomingTags),
      JSON.stringify(incomingMeta),
      source,
      nowIso,
      nowIso,
      nowIso,
    )
    .run();

  const created = await findById(db, id);
  if (!created) {
    throw new Error('Failed to load newly created pending subscriber');
  }
  return {
    outcome: 'created',
    subscriber: created,
    shouldSendConfirmation: true,
  };
}

export async function confirmSubscriber(
  db: D1Database,
  id: string,
  now?: Date,
): Promise<ConfirmSubscriberResult> {
  const existing = await findById(db, id);
  if (!existing) {
    return { status: 'not_found', subscriber: null };
  }
  if (SUPPRESSED_STATUSES.has(existing.status)) {
    return { status: 'suppressed', subscriber: existing };
  }
  if (existing.status === 'active') {
    return { status: 'already_active', subscriber: existing };
  }
  if (existing.status !== 'pending') {
    return { status: 'invalid_state', subscriber: existing };
  }

  const nowIso = toIso(now);
  const res = await db
    .prepare(
      `UPDATE subscribers
       SET status = 'active', confirmed_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .bind(nowIso, nowIso, id)
    .run();

  const updated = await findById(db, id);
  if ((res.meta.changes ?? 0) === 0) {
    if (updated?.status === 'active') {
      return { status: 'already_active', subscriber: updated };
    }
    return { status: 'invalid_state', subscriber: updated };
  }
  return { status: 'confirmed', subscriber: updated };
}

export async function unsubscribeSubscriber(
  db: D1Database,
  id: string,
  now?: Date,
): Promise<Subscriber | null> {
  const existing = await findById(db, id);
  if (!existing) {
    return null;
  }

  const nowIso = toIso(now);

  // Never downgrade permanently suppressed (bounced/complained) rows to unsubscribed.
  if (!SUPPRESSED_STATUSES.has(existing.status)) {
    await db
      .prepare(
        `UPDATE subscribers
         SET status = 'unsubscribed',
             unsubscribed_at = COALESCE(unsubscribed_at, ?),
             updated_at = ?
         WHERE id = ? AND status NOT IN ('bounced', 'complained')`,
      )
      .bind(nowIso, nowIso, id)
      .run();
  }

  await cancelPendingDeliveriesForSubscriber(db, id, now);
  return findById(db, id);
}

export async function suppressSubscriber(
  db: D1Database,
  id: string,
  reason: 'bounced' | 'complained' | 'unsubscribed',
  now?: Date,
): Promise<Subscriber | null> {
  const existing = await findById(db, id);
  if (!existing) {
    return null;
  }

  const nowIso = toIso(now);

  if (reason === 'unsubscribed') {
    return unsubscribeSubscriber(db, id, now);
  }

  // Do not downgrade 'complained' to 'bounced'
  const nextStatus: 'bounced' | 'complained' =
    existing.status === 'complained' ? 'complained' : reason;

  await db
    .prepare(
      `UPDATE subscribers
       SET status = ?,
           suppressed_at = COALESCE(suppressed_at, ?),
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(nextStatus, nowIso, nowIso, id)
    .run();

  await cancelPendingDeliveriesForSubscriber(db, id, now);
  return findById(db, id);
}

export async function recordSoftBounce(
  db: D1Database,
  subscriberId: string,
  threshold = 3,
  now?: Date,
): Promise<{ subscriber: Subscriber | null; suppressed: boolean }> {
  const existing = await findById(db, subscriberId);
  if (!existing) {
    return { subscriber: null, suppressed: false };
  }

  const nowIso = toIso(now);
  const nextCount = existing.softBounceCount + 1;
  const shouldSuppress = !SUPPRESSED_STATUSES.has(existing.status) && nextCount >= threshold;

  if (shouldSuppress) {
    await db
      .prepare(
        `UPDATE subscribers
         SET soft_bounce_count = soft_bounce_count + 1,
             status = 'bounced',
             suppressed_at = COALESCE(suppressed_at, ?),
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(nowIso, nowIso, subscriberId)
      .run();

    await cancelPendingDeliveriesForSubscriber(db, subscriberId, now);
    return {
      subscriber: await findById(db, subscriberId),
      suppressed: true,
    };
  }

  await db
    .prepare(
      `UPDATE subscribers
       SET soft_bounce_count = soft_bounce_count + 1,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(nowIso, subscriberId)
    .run();

  return {
    subscriber: await findById(db, subscriberId),
    suppressed: SUPPRESSED_STATUSES.has(existing.status),
  };
}

export async function resetSoftBounce(
  db: D1Database,
  subscriberId: string,
  now?: Date,
): Promise<void> {
  const nowIso = toIso(now);
  await db
    .prepare(
      `UPDATE subscribers
       SET soft_bounce_count = 0, updated_at = ?
       WHERE id = ? AND soft_bounce_count > 0`,
    )
    .bind(nowIso, subscriberId)
    .run();
}

export async function listSubscribers(
  db: D1Database,
  filters: ListSubscribersFilter = {},
): Promise<ListSubscribersResult> {
  const limit = Math.max(1, Math.min(500, Math.floor(filters.limit ?? 50)));
  const offset = Math.max(0, Math.floor(filters.offset ?? 0));

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters.status) {
    conditions.push('status = ?');
    params.push(filters.status);
  }

  if (filters.tag && filters.tag.trim()) {
    conditions.push(
      'EXISTS (SELECT 1 FROM json_each(subscribers.tags_json) WHERE LOWER(json_each.value) = LOWER(?))',
    );
    params.push(filters.tag.trim());
  }

  if (filters.q && filters.q.trim()) {
    conditions.push("LOWER(email) LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLikePattern(filters.q.trim().toLowerCase())}%`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countRow = await db
    .prepare(`SELECT COUNT(*) AS count FROM subscribers ${whereClause}`)
    .bind(...params)
    .first<{ count: number }>();

  const listResult = await db
    .prepare(
      `SELECT * FROM subscribers ${whereClause} ORDER BY created_at DESC, id ASC LIMIT ? OFFSET ?`,
    )
    .bind(...params, limit, offset)
    .all<SubscriberRow>();

  return {
    subscribers: (listResult.results ?? []).map(mapSubscriber),
    total: Number(countRow?.count ?? 0),
    limit,
    offset,
  };
}

export async function adminUpsertSubscriber(
  db: D1Database,
  input: AdminUpsertSubscriberInput,
  now?: Date,
): Promise<{ subscriber: Subscriber; created: boolean }> {
  const email = normalizeEmail(input.email);
  if (!email) {
    throw new Error('email is required');
  }
  const nowIso = toIso(now);
  const existing = await findByEmail(db, email);

  if (!existing) {
    const id = crypto.randomUUID();
    const status: SubscriberStatus = input.status ?? 'active';
    const tags = normalizeTags(input.tags);
    const metadata = normalizeMetadata(input.metadata);
    const source = input.source ?? 'api';

    await db
      .prepare(
        `INSERT INTO subscribers (
          id, email, status, tags_json, metadata_json, source,
          soft_bounce_count, confirmation_sent_at, confirmed_at,
          unsubscribed_at, suppressed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        email,
        status,
        JSON.stringify(tags),
        JSON.stringify(metadata),
        source,
        status === 'pending' ? nowIso : null,
        status === 'active' ? nowIso : null,
        status === 'unsubscribed' ? nowIso : null,
        SUPPRESSED_STATUSES.has(status) ? nowIso : null,
        nowIso,
        nowIso,
      )
      .run();

    const created = await findById(db, id);
    if (!created) {
      throw new Error('Failed to load newly inserted subscriber');
    }
    return { subscriber: created, created: true };
  }

  const nextStatus = input.status ?? existing.status;
  const nextTags = input.tags !== undefined ? normalizeTags(input.tags) : existing.tags;
  const nextMeta =
    input.metadata !== undefined
      ? { ...existing.metadata, ...normalizeMetadata(input.metadata) }
      : existing.metadata;
  const nextSource = input.source !== undefined ? input.source : existing.source;

  const confirmedAt =
    nextStatus === 'active' ? (existing.confirmedAt ?? nowIso) : existing.confirmedAt;
  const unsubscribedAt =
    nextStatus === 'unsubscribed'
      ? (existing.unsubscribedAt ?? nowIso)
      : nextStatus === 'active' || nextStatus === 'pending'
        ? null
        : existing.unsubscribedAt;
  const suppressedAt = SUPPRESSED_STATUSES.has(nextStatus)
    ? (existing.suppressedAt ?? nowIso)
    : nextStatus === 'active' || nextStatus === 'pending'
      ? null
      : existing.suppressedAt;
  const softBounceCount = nextStatus === 'active' ? 0 : existing.softBounceCount;

  await db
    .prepare(
      `UPDATE subscribers
       SET status = ?,
           tags_json = ?,
           metadata_json = ?,
           source = ?,
           soft_bounce_count = ?,
           confirmed_at = ?,
           unsubscribed_at = ?,
           suppressed_at = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      nextStatus,
      JSON.stringify(nextTags),
      JSON.stringify(nextMeta),
      nextSource,
      softBounceCount,
      confirmedAt,
      unsubscribedAt,
      suppressedAt,
      nowIso,
      existing.id,
    )
    .run();

  if (nextStatus === 'unsubscribed' || SUPPRESSED_STATUSES.has(nextStatus)) {
    await cancelPendingDeliveriesForSubscriber(db, existing.id, now);
  }

  const updated = (await findById(db, existing.id)) ?? existing;
  return { subscriber: updated, created: false };
}

export async function patchSubscriber(
  db: D1Database,
  id: string,
  patch: PatchSubscriberInput,
  now?: Date,
): Promise<Subscriber | null> {
  const existing = await findById(db, id);
  if (!existing) {
    return null;
  }

  const nowIso = toIso(now);
  const nextStatus = patch.status ?? existing.status;
  const nextTags = patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags;
  const nextMeta =
    patch.metadata !== undefined ? normalizeMetadata(patch.metadata) : existing.metadata;
  const nextSource = patch.source !== undefined ? patch.source : existing.source;

  const confirmedAt =
    nextStatus === 'active' ? (existing.confirmedAt ?? nowIso) : existing.confirmedAt;
  const unsubscribedAt =
    nextStatus === 'unsubscribed'
      ? (existing.unsubscribedAt ?? nowIso)
      : nextStatus === 'active' || nextStatus === 'pending'
        ? null
        : existing.unsubscribedAt;
  const suppressedAt = SUPPRESSED_STATUSES.has(nextStatus)
    ? (existing.suppressedAt ?? nowIso)
    : nextStatus === 'active' || nextStatus === 'pending'
      ? null
      : existing.suppressedAt;
  const softBounceCount = nextStatus === 'active' ? 0 : existing.softBounceCount;

  await db
    .prepare(
      `UPDATE subscribers
       SET status = ?,
           tags_json = ?,
           metadata_json = ?,
           source = ?,
           soft_bounce_count = ?,
           confirmed_at = ?,
           unsubscribed_at = ?,
           suppressed_at = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      nextStatus,
      JSON.stringify(nextTags),
      JSON.stringify(nextMeta),
      nextSource,
      softBounceCount,
      confirmedAt,
      unsubscribedAt,
      suppressedAt,
      nowIso,
      id,
    )
    .run();

  if (nextStatus === 'unsubscribed' || SUPPRESSED_STATUSES.has(nextStatus)) {
    await cancelPendingDeliveriesForSubscriber(db, id, now);
  }

  return findById(db, id);
}

export async function deleteSubscriber(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM subscribers WHERE id = ?').bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

const IMPORT_STATUS_RANK: Record<SubscriberStatus, number> = {
  pending: 1,
  active: 2,
  unsubscribed: 3,
  bounced: 4,
  complained: 5,
};

/**
 * Bulk imports subscribers while preserving statuses (`active`, `unsubscribed`,
 * `bounced`, `complained`) and never unsuppressing existing `bounced` or
 * `complained` (or already `unsubscribed`) rows.
 */
export async function bulkImportSubscribers(
  db: D1Database,
  rows: BulkImportRow[],
  now?: Date,
): Promise<BulkImportResult> {
  const nowIso = toIso(now);
  const result: BulkImportResult = {
    inserted: 0,
    updated: 0,
    skipped: 0,
    preservedSuppressed: 0,
    errors: [],
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const email = normalizeEmail(row.email ?? '');
    if (!email || !email.includes('@')) {
      result.skipped++;
      result.errors.push({ index: i, email: row.email ?? '', reason: 'Invalid email address' });
      continue;
    }

    const incomingStatus: SubscriberStatus = row.status ?? 'active';
    if (!VALID_SUBSCRIBER_STATUSES.has(incomingStatus)) {
      result.skipped++;
      result.errors.push({
        index: i,
        email,
        reason: `Invalid status "${String(incomingStatus)}"`,
      });
      continue;
    }

    const incomingTags = normalizeTags(row.tags);
    const incomingMeta = normalizeMetadata(row.metadata);
    const source = row.source ?? 'csv-import';
    const createdAt = row.createdAt && row.createdAt.trim() ? row.createdAt.trim() : nowIso;

    const existing = await findByEmail(db, email);

    if (!existing) {
      const id = crypto.randomUUID();
      await db
        .prepare(
          `INSERT INTO subscribers (
            id, email, status, tags_json, metadata_json, source,
            soft_bounce_count, confirmation_sent_at, confirmed_at,
            unsubscribed_at, suppressed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          email,
          incomingStatus,
          JSON.stringify(incomingTags),
          JSON.stringify(incomingMeta),
          source,
          incomingStatus === 'pending' ? createdAt : null,
          incomingStatus === 'active' ? createdAt : null,
          incomingStatus === 'unsubscribed' ? nowIso : null,
          SUPPRESSED_STATUSES.has(incomingStatus) ? nowIso : null,
          createdAt,
          nowIso,
        )
        .run();
      result.inserted++;
      continue;
    }

    const wasSuppressed = SUPPRESSED_STATUSES.has(existing.status);
    // Preserve suppression & higher-precedence opt-out/suppression statuses
    const nextStatus =
      IMPORT_STATUS_RANK[existing.status] >= IMPORT_STATUS_RANK[incomingStatus]
        ? existing.status
        : incomingStatus;

    if (wasSuppressed && !SUPPRESSED_STATUSES.has(incomingStatus)) {
      result.preservedSuppressed++;
    }

    const mergedTags = mergeTags(existing.tags, incomingTags);
    const mergedMeta = { ...existing.metadata, ...incomingMeta };
    const nextSource = existing.source ?? source;
    const confirmedAt =
      nextStatus === 'active' ? (existing.confirmedAt ?? createdAt) : existing.confirmedAt;
    const unsubscribedAt =
      nextStatus === 'unsubscribed'
        ? (existing.unsubscribedAt ?? nowIso)
        : existing.unsubscribedAt;
    const suppressedAt = SUPPRESSED_STATUSES.has(nextStatus)
      ? (existing.suppressedAt ?? nowIso)
      : existing.suppressedAt;

    await db
      .prepare(
        `UPDATE subscribers
         SET status = ?,
             tags_json = ?,
             metadata_json = ?,
             source = ?,
             confirmed_at = ?,
             unsubscribed_at = ?,
             suppressed_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        nextStatus,
        JSON.stringify(mergedTags),
        JSON.stringify(mergedMeta),
        nextSource,
        confirmedAt,
        unsubscribedAt,
        suppressedAt,
        nowIso,
        existing.id,
      )
      .run();

    if (nextStatus === 'unsubscribed' || SUPPRESSED_STATUSES.has(nextStatus)) {
      await cancelPendingDeliveriesForSubscriber(db, existing.id, now);
    }

    result.updated++;
  }

  return result;
}

export async function exportSubscribers(
  db: D1Database,
  filters: { status?: SubscriberStatus; tag?: string } = {},
): Promise<Subscriber[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters.status) {
    conditions.push('status = ?');
    params.push(filters.status);
  }
  if (filters.tag && filters.tag.trim()) {
    conditions.push(
      'EXISTS (SELECT 1 FROM json_each(subscribers.tags_json) WHERE LOWER(json_each.value) = LOWER(?))',
    );
    params.push(filters.tag.trim());
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await db
    .prepare(`SELECT * FROM subscribers ${whereClause} ORDER BY created_at ASC, id ASC`)
    .bind(...params)
    .all<SubscriberRow>();

  return (res.results ?? []).map(mapSubscriber);
}

export async function pruneExpiredPending(
  db: D1Database,
  ttlDays: number,
  now?: Date,
): Promise<number> {
  const cutoffMs = (now ?? new Date()).getTime() - ttlDays * 24 * 60 * 60 * 1000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const res = await db
    .prepare(
      `DELETE FROM subscribers
       WHERE status = 'pending'
         AND created_at < ?
         AND (confirmation_sent_at IS NULL OR confirmation_sent_at < ?)`,
    )
    .bind(cutoffIso, cutoffIso)
    .run();
  return Number(res.meta.changes ?? 0);
}

export async function listActiveSubscribersForSend(
  db: D1Database,
  targetTags?: string[],
): Promise<Subscriber[]> {
  const normalizedTags = normalizeTags(targetTags).map((t) => t.toLowerCase());

  if (normalizedTags.length === 0) {
    const res = await db
      .prepare(`SELECT * FROM subscribers WHERE status = 'active' ORDER BY created_at ASC, id ASC`)
      .all<SubscriberRow>();
    return (res.results ?? []).map(mapSubscriber);
  }

  const placeholders = normalizedTags.map(() => '?').join(', ');
  const res = await db
    .prepare(
      `SELECT * FROM subscribers
       WHERE status = 'active'
         AND EXISTS (
           SELECT 1 FROM json_each(subscribers.tags_json)
           WHERE LOWER(json_each.value) IN (${placeholders})
         )
       ORDER BY created_at ASC, id ASC`,
    )
    .bind(...normalizedTags)
    .all<SubscriberRow>();

  return (res.results ?? []).map(mapSubscriber);
}

// ---------------------------------------------------------------------------
// Feeds state repository
// ---------------------------------------------------------------------------

export async function getFeedState(
  db: D1Database,
  feedId: string,
): Promise<FeedStateRecord | null> {
  const row = await db
    .prepare('SELECT * FROM feeds_state WHERE feed_id = ? LIMIT 1')
    .bind(feedId)
    .first<FeedStateRow>();
  return row ? mapFeedState(row) : null;
}

export async function listFeedStates(db: D1Database): Promise<FeedStateRecord[]> {
  const res = await db
    .prepare('SELECT * FROM feeds_state ORDER BY feed_id ASC')
    .all<FeedStateRow>();
  return (res.results ?? []).map(mapFeedState);
}

export async function upsertFeedState(
  db: D1Database,
  input: UpsertFeedStateInput,
): Promise<FeedStateRecord> {
  const existing = await getFeedState(db, input.feedId);
  const etag = input.etag !== undefined ? input.etag : (existing?.etag ?? null);
  const lastModified =
    input.lastModified !== undefined ? input.lastModified : (existing?.lastModified ?? null);
  const seededAt = input.seededAt !== undefined ? input.seededAt : (existing?.seededAt ?? null);
  const lastPolledAt =
    input.lastPolledAt !== undefined ? input.lastPolledAt : (existing?.lastPolledAt ?? null);
  const lastError = input.lastError !== undefined ? input.lastError : (existing?.lastError ?? null);

  await db
    .prepare(
      `INSERT INTO feeds_state (feed_id, etag, last_modified, seeded_at, last_polled_at, last_error)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(feed_id) DO UPDATE SET
         etag = excluded.etag,
         last_modified = excluded.last_modified,
         seeded_at = excluded.seeded_at,
         last_polled_at = excluded.last_polled_at,
         last_error = excluded.last_error`,
    )
    .bind(input.feedId, etag, lastModified, seededAt, lastPolledAt, lastError)
    .run();

  return {
    feedId: input.feedId,
    etag,
    lastModified,
    seededAt,
    lastPolledAt,
    lastError,
  };
}

// ---------------------------------------------------------------------------
// Feed items repository
// ---------------------------------------------------------------------------

export async function hasFeedItems(db: D1Database, feedId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS found FROM feed_items WHERE feed_id = ? LIMIT 1')
    .bind(feedId)
    .first<{ found: number }>();
  return row !== null;
}

export async function findFeedItem(
  db: D1Database,
  feedId: string,
  guid: string,
): Promise<FeedItemRecord | null> {
  const row = await db
    .prepare('SELECT * FROM feed_items WHERE feed_id = ? AND guid = ? LIMIT 1')
    .bind(feedId, guid)
    .first<FeedItemRow>();
  return row ? mapFeedItem(row) : null;
}

export async function insertFeedItem(
  db: D1Database,
  input: InsertFeedItemInput,
  now?: Date,
): Promise<{ item: FeedItemRecord; inserted: boolean }> {
  const id = input.id ?? crypto.randomUUID();
  const discoveredAt = toIso(now);

  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO feed_items (
        id, feed_id, guid, url, title, published_at, status, send_id, discovered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.feedId,
      input.guid,
      input.url,
      input.title,
      input.publishedAt ?? null,
      input.status,
      input.sendId ?? null,
      discoveredAt,
    )
    .run();

  const existing = await findFeedItem(db, input.feedId, input.guid);
  if (!existing) {
    throw new Error('Failed to load feed item after insert');
  }
  return {
    item: existing,
    inserted: (res.meta.changes ?? 0) > 0,
  };
}

// ---------------------------------------------------------------------------
// Sends repository
// ---------------------------------------------------------------------------

export async function createSend(
  db: D1Database,
  input: CreateSendInput,
  now?: Date,
): Promise<SendRecord> {
  const id = input.id ?? crypto.randomUUID();
  const nowIso = toIso(now);
  const status: SendStatus = input.status ?? 'draft';
  const renderMode: RenderMode = input.renderMode ?? 'full';
  const targetTags = normalizeTags(input.targetTags);
  const startedAt = input.startedAt ?? (status === 'sending' ? nowIso : null);

  await db
    .prepare(
      `INSERT INTO sends (
        id, source_type, feed_id, external_guid, canonical_url,
        subject, body_markdown, body_html, body_text, render_mode,
        target_tags_json, status, scheduled_for, owner_notified_at,
        started_at, completed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
    )
    .bind(
      id,
      input.sourceType,
      input.feedId ?? null,
      input.externalGuid ?? null,
      input.canonicalUrl ?? null,
      input.subject,
      input.bodyMarkdown ?? null,
      input.bodyHtml,
      input.bodyText,
      renderMode,
      JSON.stringify(targetTags),
      status,
      input.scheduledFor ?? null,
      startedAt,
      nowIso,
      nowIso,
    )
    .run();

  const created = await getSendById(db, id);
  if (!created) {
    throw new Error('Failed to load newly created send');
  }
  return created;
}

export async function getSendById(db: D1Database, id: string): Promise<SendRecord | null> {
  const row = await db
    .prepare('SELECT * FROM sends WHERE id = ? LIMIT 1')
    .bind(id)
    .first<SendRow>();
  return row ? mapSend(row) : null;
}

const SENDS_WITH_STATS_SELECT = `
  SELECT
    s.*,
    COALESCE(d.total_deliveries, 0) AS stat_total_deliveries,
    COALESCE(d.pending_count, 0) AS stat_pending,
    COALESCE(d.sending_count, 0) AS stat_sending,
    COALESCE(d.sent_count, 0) AS stat_sent,
    COALESCE(d.failed_count, 0) AS stat_failed,
    COALESCE(d.skipped_count, 0) AS stat_skipped,
    COALESCE(w.delivered_count, 0) AS stat_delivered,
    COALESCE(w.bounced_hard_count, 0) AS stat_bounced_hard,
    COALESCE(w.bounced_soft_count, 0) AS stat_bounced_soft,
    COALESCE(w.complained_count, 0) AS stat_complained,
    COALESCE(w.opened_count, 0) AS stat_opened,
    COALESCE(w.clicked_count, 0) AS stat_clicked
  FROM sends s
  LEFT JOIN (
    SELECT
      send_id,
      COUNT(*) AS total_deliveries,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_count,
      SUM(CASE WHEN status = 'sending' THEN 1 ELSE 0 END) AS sending_count,
      SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent_count,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
      SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped_count
    FROM deliveries
    GROUP BY send_id
  ) d ON d.send_id = s.id
  LEFT JOIN (
    SELECT
      send_id,
      SUM(CASE WHEN event_type = 'delivered' THEN 1 ELSE 0 END) AS delivered_count,
      SUM(CASE WHEN event_type = 'bounced_hard' THEN 1 ELSE 0 END) AS bounced_hard_count,
      SUM(CASE WHEN event_type = 'bounced_soft' THEN 1 ELSE 0 END) AS bounced_soft_count,
      SUM(CASE WHEN event_type = 'complained' THEN 1 ELSE 0 END) AS complained_count,
      SUM(CASE WHEN event_type = 'opened' THEN 1 ELSE 0 END) AS opened_count,
      SUM(CASE WHEN event_type = 'clicked' THEN 1 ELSE 0 END) AS clicked_count
    FROM webhook_events
    WHERE send_id IS NOT NULL
    GROUP BY send_id
  ) w ON w.send_id = s.id
`;

export async function getSendWithStats(db: D1Database, id: string): Promise<SendWithStats | null> {
  const row = await db
    .prepare(`${SENDS_WITH_STATS_SELECT} WHERE s.id = ? LIMIT 1`)
    .bind(id)
    .first<SendWithStatsRow>();
  return row ? mapSendWithStats(row) : null;
}

export async function listSendsWithStats(
  db: D1Database,
  options: ListSendsOptions = {},
): Promise<SendWithStats[]> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const params: unknown[] = [];
  const whereClause = options.status ? 'WHERE s.status = ?' : '';
  if (options.status) {
    params.push(options.status);
  }

  const res = await db
    .prepare(
      `${SENDS_WITH_STATS_SELECT} ${whereClause} ORDER BY s.created_at DESC, s.id ASC LIMIT ? OFFSET ?`,
    )
    .bind(...params, limit, offset)
    .all<SendWithStatsRow>();

  return (res.results ?? []).map(mapSendWithStats);
}

export async function updateSendStatus(
  db: D1Database,
  id: string,
  status: SendStatus,
  options: UpdateSendStatusOptions = {},
): Promise<SendRecord | null> {
  const nowIso = toIso(options.now);
  const setClauses = ['status = ?', 'updated_at = ?'];
  const params: unknown[] = [status, nowIso];

  if (status === 'sending') {
    setClauses.push('started_at = COALESCE(started_at, ?)');
    params.push(nowIso);
  }
  if (status === 'sent' || status === 'failed') {
    setClauses.push('completed_at = COALESCE(completed_at, ?)');
    params.push(nowIso);
  }
  if (options.scheduledFor !== undefined) {
    setClauses.push('scheduled_for = ?');
    params.push(options.scheduledFor);
  }

  let whereClause = 'id = ?';
  params.push(id);

  if (options.expectedStatuses && options.expectedStatuses.length > 0) {
    const placeholders = options.expectedStatuses.map(() => '?').join(', ');
    whereClause += ` AND status IN (${placeholders})`;
    params.push(...options.expectedStatuses);
  }

  const res = await db
    .prepare(`UPDATE sends SET ${setClauses.join(', ')} WHERE ${whereClause}`)
    .bind(...params)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return null;
  }
  return getSendById(db, id);
}

export async function updateSendContent(
  db: D1Database,
  id: string,
  content: UpdateSendContentInput,
  now?: Date,
): Promise<SendRecord | null> {
  const existing = await getSendById(db, id);
  if (!existing) {
    return null;
  }

  const nowIso = toIso(now);
  const subject = content.subject ?? existing.subject;
  const bodyMarkdown =
    content.bodyMarkdown !== undefined ? content.bodyMarkdown : existing.bodyMarkdown;
  const bodyHtml = content.bodyHtml ?? existing.bodyHtml;
  const bodyText = content.bodyText ?? existing.bodyText;
  const canonicalUrl =
    content.canonicalUrl !== undefined ? content.canonicalUrl : existing.canonicalUrl;

  await db
    .prepare(
      `UPDATE sends
       SET subject = ?,
           body_markdown = ?,
           body_html = ?,
           body_text = ?,
           canonical_url = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(subject, bodyMarkdown, bodyHtml, bodyText, canonicalUrl, nowIso, id)
    .run();

  return getSendById(db, id);
}

export async function listDueScheduledSends(db: D1Database, now?: Date): Promise<SendRecord[]> {
  const nowIso = toIso(now);
  const res = await db
    .prepare(
      `SELECT * FROM sends
       WHERE status = 'scheduled'
         AND scheduled_for IS NOT NULL
         AND scheduled_for <= ?
       ORDER BY scheduled_for ASC, created_at ASC`,
    )
    .bind(nowIso)
    .all<SendRow>();
  return (res.results ?? []).map(mapSend);
}

export async function markOwnerNotified(
  db: D1Database,
  id: string,
  now?: Date,
): Promise<boolean> {
  const nowIso = toIso(now);
  const res = await db
    .prepare('UPDATE sends SET owner_notified_at = ?, updated_at = ? WHERE id = ?')
    .bind(nowIso, nowIso, id)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Deliveries (outbox) repository
// ---------------------------------------------------------------------------

export async function enqueueDeliveriesForSend(
  db: D1Database,
  sendId: string,
  options: EnqueueDeliveriesOptions = {},
): Promise<number> {
  const send = await getSendById(db, sendId);
  if (!send) {
    throw new Error(`Send not found: ${sendId}`);
  }

  const channel = options.channel ?? 'email';
  const nowIso = toIso(options.now);
  const targetTags = options.targetTags ?? send.targetTags;
  const subscribers = await listActiveSubscribersForSend(db, targetTags);

  if (subscribers.length === 0) {
    return 0;
  }

  let inserted = 0;
  const chunkSize = 100;
  for (let i = 0; i < subscribers.length; i += chunkSize) {
    const chunk = subscribers.slice(i, i + chunkSize);
    const statements = chunk.map((sub) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO deliveries (
            id, send_id, subscriber_id, channel, status,
            provider_message_id, attempt_count, next_attempt_at,
            last_error, sent_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'pending', NULL, 0, ?, NULL, NULL, ?, ?)`,
        )
        .bind(crypto.randomUUID(), sendId, sub.id, channel, nowIso, nowIso, nowIso),
    );
    const results = await db.batch(statements);
    for (const r of results) {
      inserted += Number(r.meta.changes ?? 0);
    }
  }

  return inserted;
}

export async function claimPendingDeliveries(
  db: D1Database,
  limit: number,
  options: ClaimPendingOptions = {},
): Promise<ClaimedDelivery[]> {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const channel = options.channel ?? 'email';
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();

  // Reclaim stale 'sending' rows if requested (crash recovery)
  if (options.staleSendingMinutes && options.staleSendingMinutes > 0) {
    const staleCutoff = new Date(
      now.getTime() - options.staleSendingMinutes * 60_000,
    ).toISOString();
    await db
      .prepare(
        `UPDATE deliveries
         SET status = 'pending', updated_at = ?
         WHERE channel = ? AND status = 'sending' AND updated_at <= ?`,
      )
      .bind(nowIso, channel, staleCutoff)
      .run();
  }

  // Skip any due pending deliveries whose subscriber is no longer active
  await db
    .prepare(
      `UPDATE deliveries
       SET status = 'skipped', last_error = 'subscriber_not_active', updated_at = ?
       WHERE channel = ?
         AND status = 'pending'
         AND next_attempt_at <= ?
         AND subscriber_id IN (SELECT id FROM subscribers WHERE status != 'active')`,
    )
    .bind(nowIso, channel, nowIso)
    .run();

  // Fetch due pending deliveries for active subscribers on sending campaigns
  const candidates = await db
    .prepare(
      `SELECT
        d.*,
        sub.id AS sub_id,
        sub.email AS sub_email,
        sub.status AS sub_status,
        sub.tags_json AS sub_tags_json,
        sub.metadata_json AS sub_metadata_json,
        sub.source AS sub_source,
        sub.soft_bounce_count AS sub_soft_bounce_count,
        sub.confirmation_sent_at AS sub_confirmation_sent_at,
        sub.confirmed_at AS sub_confirmed_at,
        sub.unsubscribed_at AS sub_unsubscribed_at,
        sub.suppressed_at AS sub_suppressed_at,
        sub.created_at AS sub_created_at,
        sub.updated_at AS sub_updated_at
       FROM deliveries d
       INNER JOIN subscribers sub ON sub.id = d.subscriber_id
       INNER JOIN sends s ON s.id = d.send_id
       WHERE d.channel = ?
         AND d.status = 'pending'
         AND d.next_attempt_at <= ?
         AND sub.status = 'active'
         AND s.status = 'sending'
       ORDER BY d.next_attempt_at ASC, d.created_at ASC, d.id ASC
       LIMIT ?`,
    )
    .bind(channel, nowIso, safeLimit)
    .all<JoinedDeliverySubscriberRow>();

  const claimed: ClaimedDelivery[] = [];

  for (const row of candidates.results ?? []) {
    const claimRes = await db
      .prepare(
        `UPDATE deliveries
         SET status = 'sending', attempt_count = attempt_count + 1, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .bind(nowIso, row.id)
      .run();

    if ((claimRes.meta.changes ?? 0) !== 1) {
      continue;
    }

    const delivery: DeliveryRecord = {
      ...mapDelivery(row),
      status: 'sending',
      attemptCount: Number(row.attempt_count ?? 0) + 1,
      updatedAt: nowIso,
    };

    const subscriber: Subscriber = mapSubscriber({
      id: row.sub_id,
      email: row.sub_email,
      status: row.sub_status,
      tags_json: row.sub_tags_json,
      metadata_json: row.sub_metadata_json,
      source: row.sub_source,
      soft_bounce_count: row.sub_soft_bounce_count,
      confirmation_sent_at: row.sub_confirmation_sent_at,
      confirmed_at: row.sub_confirmed_at,
      unsubscribed_at: row.sub_unsubscribed_at,
      suppressed_at: row.sub_suppressed_at,
      created_at: row.sub_created_at,
      updated_at: row.sub_updated_at,
    });

    claimed.push({ delivery, subscriber });
  }

  return claimed;
}

export async function markDeliverySent(
  db: D1Database,
  deliveryId: string,
  providerMessageId: string | null,
  now?: Date,
): Promise<boolean> {
  const nowIso = toIso(now);
  const res = await db
    .prepare(
      `UPDATE deliveries
       SET status = 'sent',
           provider_message_id = ?,
           sent_at = ?,
           last_error = NULL,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(providerMessageId, nowIso, nowIso, deliveryId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function markDeliveryRetryOrFailed(
  db: D1Database,
  deliveryId: string,
  error: string,
  options: MarkRetryOptions,
): Promise<{ status: 'pending' | 'failed'; nextAttemptAt: string | null }> {
  const maxRetries = options.maxRetries ?? 5;
  const baseBackoffMinutes = options.baseBackoffMinutes ?? 5;
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();

  const row = await db
    .prepare('SELECT attempt_count FROM deliveries WHERE id = ? LIMIT 1')
    .bind(deliveryId)
    .first<{ attempt_count: number }>();

  if (!row) {
    return { status: 'failed', nextAttemptAt: null };
  }

  const attemptCount = Number(row.attempt_count ?? 0);

  if (options.retryable && attemptCount < maxRetries) {
    const delayMs = Math.pow(2, attemptCount) * baseBackoffMinutes * 60_000;
    const nextAttemptAt = new Date(now.getTime() + delayMs).toISOString();
    await db
      .prepare(
        `UPDATE deliveries
         SET status = 'pending',
             next_attempt_at = ?,
             last_error = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(nextAttemptAt, error, nowIso, deliveryId)
      .run();
    return { status: 'pending', nextAttemptAt };
  }

  await db
    .prepare(
      `UPDATE deliveries
       SET status = 'failed',
           last_error = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(error, nowIso, deliveryId)
    .run();

  return { status: 'failed', nextAttemptAt: null };
}

export async function cancelPendingDeliveriesForSubscriber(
  db: D1Database,
  subscriberId: string,
  now?: Date,
): Promise<number> {
  const nowIso = toIso(now);
  const res = await db
    .prepare(
      `UPDATE deliveries
       SET status = 'skipped', last_error = 'subscriber_canceled', updated_at = ?
       WHERE subscriber_id = ? AND status = 'pending'`,
    )
    .bind(nowIso, subscriberId)
    .run();
  return Number(res.meta.changes ?? 0);
}

export async function retryFailedDeliveriesForSend(
  db: D1Database,
  sendId: string,
  now?: Date,
): Promise<number> {
  const nowIso = toIso(now);
  const res = await db
    .prepare(
      `UPDATE deliveries
       SET status = 'pending',
           attempt_count = 0,
           next_attempt_at = ?,
           last_error = NULL,
           updated_at = ?
       WHERE send_id = ?
         AND status = 'failed'
         AND subscriber_id IN (SELECT id FROM subscribers WHERE status = 'active')`,
    )
    .bind(nowIso, nowIso, sendId)
    .run();

  const requeued = Number(res.meta.changes ?? 0);
  if (requeued > 0) {
    await db
      .prepare(
        `UPDATE sends
         SET status = 'sending', completed_at = NULL, updated_at = ?
         WHERE id = ? AND status IN ('sent', 'failed')`,
      )
      .bind(nowIso, sendId)
      .run();
  }
  return requeued;
}

export async function findDeliveryByProviderMessageId(
  db: D1Database,
  providerMessageId: string,
): Promise<DeliveryRecord | null> {
  if (!providerMessageId) return null;
  const row = await db
    .prepare('SELECT * FROM deliveries WHERE provider_message_id = ? LIMIT 1')
    .bind(providerMessageId)
    .first<DeliveryRow>();
  return row ? mapDelivery(row) : null;
}

export async function finalizeCompletedSends(db: D1Database, now?: Date): Promise<string[]> {
  const nowIso = toIso(now);
  const rows = await db
    .prepare(
      `SELECT
        s.id,
        COALESCE(SUM(CASE WHEN d.status = 'sent' THEN 1 ELSE 0 END), 0) AS sent_count,
        COALESCE(SUM(CASE WHEN d.status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_count
       FROM sends s
       LEFT JOIN deliveries d ON d.send_id = s.id
       WHERE s.status = 'sending'
         AND NOT EXISTS (
           SELECT 1 FROM deliveries d2
           WHERE d2.send_id = s.id AND d2.status IN ('pending', 'sending')
         )
       GROUP BY s.id`,
    )
    .all<{ id: string; sent_count: number; failed_count: number }>();

  const finalized: string[] = [];
  for (const row of rows.results ?? []) {
    const finalStatus: SendStatus =
      Number(row.sent_count) === 0 && Number(row.failed_count) > 0 ? 'failed' : 'sent';
    const res = await db
      .prepare(
        `UPDATE sends
         SET status = ?, completed_at = ?, updated_at = ?
         WHERE id = ? AND status = 'sending'`,
      )
      .bind(finalStatus, nowIso, nowIso, row.id)
      .run();
    if ((res.meta.changes ?? 0) > 0) {
      finalized.push(row.id);
    }
  }

  return finalized;
}

// ---------------------------------------------------------------------------
// Webhook events repository
// ---------------------------------------------------------------------------

export async function insertWebhookEventIdempotent(
  db: D1Database,
  input: InsertWebhookEventInput,
  now?: Date,
): Promise<{ inserted: boolean; id: string }> {
  const id = input.id ?? crypto.randomUUID();
  const receivedAt = toIso(now);
  const payloadJson = JSON.stringify(input.payload ?? {});

  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO webhook_events (
        id, provider, provider_event_id, event_type,
        provider_message_id, subscriber_id, send_id,
        payload_json, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.provider,
      input.providerEventId,
      input.eventType,
      input.providerMessageId ?? null,
      input.subscriberId ?? null,
      input.sendId ?? null,
      payloadJson,
      receivedAt,
    )
    .run();

  return {
    inserted: (res.meta.changes ?? 0) > 0,
    id,
  };
}
