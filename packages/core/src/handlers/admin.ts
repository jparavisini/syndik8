import type { Syndik8Config, Syndik8Env } from '../config.js';
import {
  escapeHtml,
  markdownToHtml,
  parseFrontmatter,
  sanitizeEmailHtml,
} from '../content/markdown.js';
import {
  extractExcerpt,
  htmlToPlainText,
  renderCampaignEmailForSubscriber,
  renderConfirmationEmail,
  resolveRelativeUrls,
} from '../content/render.js';
import { signConfirmToken, signUnsubscribeToken, verifyAdminBearer } from '../crypto.js';
import {
  type BulkImportRow,
  type FeedStateRecord,
  type SendStats,
  adminUpsertSubscriber,
  bulkImportSubscribers,
  createSend,
  deleteSubscriber,
  exportSubscribers,
  findByEmail,
  getSendById,
  getSendWithStats,
  listFeedStates,
  listSendsWithStats,
  listSubscribers,
  patchSubscriber,
  retryFailedDeliveriesForSend,
  updateSendStatus,
} from '../db/queries.js';
import { type RouteParams, type Router, jsonError, jsonResponse } from '../router.js';
import type { EmailTransport } from '../transports/interface.js';
import type { RenderMode, SendRecord, SendStatus, Subscriber, SubscriberStatus } from '../types.js';

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const VALID_SUBSCRIBER_STATUSES = new Set<SubscriberStatus>([
  'pending',
  'active',
  'unsubscribed',
  'bounced',
  'complained',
]);

const VALID_SEND_STATUSES = new Set<SendStatus>([
  'draft',
  'scheduled',
  'sending',
  'sent',
  'canceled',
  'failed',
]);

const VALID_SEND_MODES = new Set(['draft', 'send', 'schedule']);
const VALID_RENDER_MODES = new Set<RenderMode>(['full', 'excerpt']);

const CSV_RESERVED_COLUMNS = new Set([
  'email',
  'status',
  'tags',
  'metadata',
  'source',
  'created_at',
  'createdat',
]);

export interface AdminPollFeedResult {
  feedId: string;
  seeded?: number;
  discovered?: number;
  queued?: number;
  skipped?: number;
  notModified?: boolean;
  error?: string;
}

export interface AdminSendCounts {
  pending: number;
  sending: number;
  sent: number;
  failed: number;
  skipped: number;
  delivered: number;
  bounced: number;
  complained: number;
  opened: number;
  clicked: number;
}

export interface AdminHandlerDeps {
  transport: EmailTransport;
  publishSend: (sendId: string) => Promise<{ send: SendRecord; enqueued: number }>;
  pollFeeds: (feedId?: string) => Promise<AdminPollFeedResult[]>;
  seedFeed: (feedId: string) => Promise<{ feedId: string; seeded: number }>;
  now?: () => Date;
}

export type AdminDepsProvider =
  | AdminHandlerDeps
  | ((env: Syndik8Env, request: Request) => AdminHandlerDeps);

function resolveDeps(
  depsProvider: AdminDepsProvider,
  env: Syndik8Env,
  request: Request,
): AdminHandlerDeps {
  return typeof depsProvider === 'function' ? depsProvider(env, request) : depsProvider;
}

export function requireAdminAuth(request: Request, env: Syndik8Env): Response | null {
  if (!verifyAdminBearer(request, env.ADMIN_API_KEY)) {
    return jsonResponse({ ok: false, error: 'Unauthorized' }, 401, {
      'www-authenticate': 'Bearer',
    });
  }
  return null;
}

function formatFromAddress(config: Syndik8Config): string {
  const name = config.publication.fromName.trim();
  const email = config.publication.fromEmail.trim();
  return name ? `${name} <${email}>` : email;
}

function toSendCounts(stats: SendStats): AdminSendCounts {
  return {
    pending: stats.pending,
    sending: stats.sending,
    sent: stats.sent,
    failed: stats.failed,
    skipped: stats.skipped,
    delivered: stats.delivered,
    bounced: stats.bouncedHard + stats.bouncedSoft,
    complained: stats.complained,
    opened: stats.opened,
    clicked: stats.clicked,
  };
}

function parseOptionalIntParam(
  raw: string | null,
  name: string,
  min: number,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === null || raw.trim() === '') {
    return { ok: true, value: undefined };
  }
  if (!/^\d+$/.test(raw.trim())) {
    return { ok: false, error: `Query parameter "${name}" must be an integer >= ${min}` };
  }
  const num = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(num) || num < min) {
    return { ok: false, error: `Query parameter "${name}" must be an integer >= ${min}` };
  }
  return { ok: true, value: num };
}

async function readJsonObject(
  request: Request,
  options: { allowEmpty?: boolean } = {},
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const raw = await request.text();
  if (!raw.trim()) {
    if (options.allowEmpty) {
      return { ok: true, value: {} };
    }
    return { ok: false, response: jsonError(400, 'Request body is required') };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: jsonError(400, 'Invalid JSON request body') };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, response: jsonError(400, 'Request body must be a JSON object') };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function parseTagsValue(
  raw: unknown,
): { ok: true; value: string[] | undefined } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') {
        return { ok: false, error: 'tags must be an array of strings' };
      }
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    }
    return { ok: true, value: out };
  }
  if (typeof raw === 'string') {
    const out = raw
      .split(/[,;]/g)
      .map((part) => part.trim())
      .filter(Boolean);
    return { ok: true, value: out };
  }
  return { ok: false, error: 'tags must be an array of strings or comma-separated string' };
}

function parseMetadataValue(
  raw: unknown,
): { ok: true; value: Record<string, string> | undefined } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'metadata must be a JSON object' };
  }
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (!cleanKey || val === null || val === undefined) continue;
    if (typeof val === 'object') {
      return { ok: false, error: `metadata.${cleanKey} must be a primitive value` };
    }
    out[cleanKey] = String(val);
  }
  return { ok: true, value: out };
}

function extractFirstHeading(markdown: string): string | undefined {
  for (const line of markdown.split('\n')) {
    const match = /^#\s+(.+?)\s*#*\s*$/.exec(line.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Zero-dependency RFC 4180 CSV helpers for /api/subscribers/import & /export
// ---------------------------------------------------------------------------

function parseCsvText(input: string): string[][] {
  const source = input.startsWith('\uFEFF') ? input.slice(1) : input;
  if (source.length === 0) {
    return [];
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let i = 0;

  while (i < source.length) {
    const ch = source.charAt(i);

    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
          const after = source[i];
          if (after !== undefined && after !== ',' && after !== '\n' && after !== '\r') {
            throw new Error(`Unexpected character "${after}" after closing quote in CSV`);
          }
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      i += 1;
      continue;
    }

    if (ch === ',') {
      row.push(field);
      field = '';
      fieldStarted = false;
      i += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStarted = false;
      i += ch === '\r' && source[i + 1] === '\n' ? 2 : 1;
      continue;
    }

    field += ch;
    fieldStarted = true;
    i += 1;
  }

  if (inQuotes) {
    throw new Error('Unterminated quoted field in CSV');
  }

  if (fieldStarted || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function escapeCsvField(value: string | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (value.includes('"') || value.includes(',') || value.includes('\n') || value.includes('\r')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function serializeSubscribersToCsv(subscribers: ReadonlyArray<Subscriber>): string {
  const lines: string[] = ['email,status,tags,metadata,source,created_at'];
  for (const sub of subscribers) {
    const tags = sub.tags.length > 0 ? sub.tags.join(',') : '';
    const metadata = Object.keys(sub.metadata).length > 0 ? JSON.stringify(sub.metadata) : '';
    const row = [sub.email, sub.status, tags, metadata, sub.source ?? '', sub.createdAt];
    lines.push(row.map(escapeCsvField).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

function parseSubscriberCsvPayload(csvText: string): {
  rows: BulkImportRow[];
  errors: Array<{ index: number; email: string; error: string; reason: string }>;
} {
  const grid = parseCsvText(csvText);
  const headerRow = grid[0];
  if (!headerRow) {
    throw new Error('CSV payload is empty');
  }

  const rawHeaders = headerRow.map((h) => h.trim());
  const lowerHeaders = rawHeaders.map((h) => h.toLowerCase());
  const emailIdx = lowerHeaders.indexOf('email');
  if (emailIdx === -1) {
    throw new Error('CSV header must include an "email" column');
  }

  const statusIdx = lowerHeaders.indexOf('status');
  const tagsIdx = lowerHeaders.indexOf('tags');
  const metadataIdx = lowerHeaders.indexOf('metadata');
  const sourceIdx = lowerHeaders.indexOf('source');
  const createdAtIdx =
    lowerHeaders.indexOf('created_at') !== -1
      ? lowerHeaders.indexOf('created_at')
      : lowerHeaders.indexOf('createdat');

  const extraColumns: Array<{ index: number; key: string }> = [];
  for (let c = 0; c < lowerHeaders.length; c += 1) {
    const lower = lowerHeaders[c];
    const raw = rawHeaders[c];
    if (raw && lower !== undefined && !CSV_RESERVED_COLUMNS.has(lower)) {
      extraColumns.push({ index: c, key: raw });
    }
  }

  const rows: BulkImportRow[] = [];
  const errors: Array<{ index: number; email: string; error: string; reason: string }> = [];

  for (let r = 1; r < grid.length; r += 1) {
    const cells = grid[r];
    if (!cells || cells.every((cell) => cell.trim() === '')) {
      continue;
    }

    const email = (cells[emailIdx] ?? '').trim().toLowerCase();
    if (!email || !BASIC_EMAIL_RE.test(email)) {
      const msg = `Invalid email address "${cells[emailIdx] ?? ''}"`;
      errors.push({ index: r - 1, email, error: msg, reason: msg });
      continue;
    }

    const rawStatus = statusIdx >= 0 ? (cells[statusIdx] ?? '').trim().toLowerCase() : '';
    const status = (rawStatus || 'active') as SubscriberStatus;
    if (!VALID_SUBSCRIBER_STATUSES.has(status)) {
      const msg = `Invalid status "${rawStatus}"`;
      errors.push({ index: r - 1, email, error: msg, reason: msg });
      continue;
    }

    let tags: string[] = [];
    if (tagsIdx >= 0) {
      const rawTags = (cells[tagsIdx] ?? '').trim();
      if (rawTags) {
        if (rawTags.startsWith('[')) {
          try {
            const parsed: unknown = JSON.parse(rawTags);
            if (!Array.isArray(parsed)) {
              throw new Error('Expected JSON array in tags column');
            }
            tags = parsed.map((v) => String(v).trim()).filter(Boolean);
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Invalid JSON in tags column';
            errors.push({ index: r - 1, email, error: msg, reason: msg });
            continue;
          }
        } else {
          tags = rawTags
            .split(/[,;]/g)
            .map((part) => part.trim())
            .filter(Boolean);
        }
      }
    }

    let metadata: Record<string, string> = {};
    if (metadataIdx >= 0) {
      const rawMeta = (cells[metadataIdx] ?? '').trim();
      if (rawMeta) {
        try {
          const parsed: unknown = JSON.parse(rawMeta);
          const validated = parseMetadataValue(parsed);
          if (!validated.ok) {
            throw new Error(validated.error);
          }
          metadata = validated.value ?? {};
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Invalid JSON in metadata column';
          errors.push({ index: r - 1, email, error: msg, reason: msg });
          continue;
        }
      }
    }

    for (const extra of extraColumns) {
      const val = (cells[extra.index] ?? '').trim();
      if (val !== '') {
        metadata[extra.key] = val;
      }
    }

    const source = sourceIdx >= 0 ? (cells[sourceIdx] ?? '').trim() || undefined : undefined;
    const createdAt =
      createdAtIdx >= 0 ? (cells[createdAtIdx] ?? '').trim() || undefined : undefined;

    rows.push({
      email,
      status,
      tags,
      metadata,
      source: source ?? 'csv-import',
      createdAt,
    });
  }

  return { rows, errors };
}

// ---------------------------------------------------------------------------
// Subscribers Admin Handlers
// ---------------------------------------------------------------------------

export async function handleAdminListSubscribers(
  request: Request,
  env: Syndik8Env,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const url = new URL(request.url);
  const rawStatus = url.searchParams.get('status')?.trim().toLowerCase();
  let status: SubscriberStatus | undefined;
  if (rawStatus) {
    if (!VALID_SUBSCRIBER_STATUSES.has(rawStatus as SubscriberStatus)) {
      return jsonError(400, `Invalid status filter "${rawStatus}"`);
    }
    status = rawStatus as SubscriberStatus;
  }

  const limitRes = parseOptionalIntParam(url.searchParams.get('limit'), 'limit', 1);
  if (!limitRes.ok) return jsonError(400, limitRes.error);

  const offsetRes = parseOptionalIntParam(url.searchParams.get('offset'), 'offset', 0);
  if (!offsetRes.ok) return jsonError(400, offsetRes.error);

  const tag = url.searchParams.get('tag')?.trim() || undefined;
  const q = url.searchParams.get('q')?.trim() || undefined;

  const result = await listSubscribers(env.DB, {
    status,
    tag,
    q,
    limit: limitRes.value,
    offset: offsetRes.value,
  });

  return jsonResponse({
    subscribers: result.subscribers,
    total: result.total,
    limit: result.limit,
    offset: result.offset,
  });
}

export async function handleAdminAddSubscriber(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: AdminHandlerDeps,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const parsed = await readJsonObject(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const rawEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!rawEmail || !BASIC_EMAIL_RE.test(rawEmail)) {
    return jsonError(400, 'A valid email address is required');
  }

  const sendConfirmation = body.sendConfirmation === true;

  let status: SubscriberStatus | undefined;
  if (body.status !== undefined) {
    if (typeof body.status !== 'string') {
      return jsonError(400, 'status must be a string');
    }
    const normalizedStatus = body.status.trim().toLowerCase() as SubscriberStatus;
    if (!VALID_SUBSCRIBER_STATUSES.has(normalizedStatus)) {
      return jsonError(400, `Invalid status "${body.status}"`);
    }
    status = normalizedStatus;
  } else if (sendConfirmation) {
    status = 'pending';
  }

  const tagsRes = parseTagsValue(body.tags);
  if (!tagsRes.ok) return jsonError(400, tagsRes.error);

  const metaRes = parseMetadataValue(body.metadata);
  if (!metaRes.ok) return jsonError(400, metaRes.error);

  if (body.source !== undefined && body.source !== null && typeof body.source !== 'string') {
    return jsonError(400, 'source must be a string');
  }

  const now = deps.now ? deps.now() : new Date();
  const { subscriber, created } = await adminUpsertSubscriber(
    env.DB,
    {
      email: rawEmail,
      status,
      tags: tagsRes.value,
      metadata: metaRes.value,
      source: body.source === undefined ? undefined : (body.source as string | null),
    },
    now,
  );

  let confirmationSent = false;
  let confirmationError: string | undefined;

  if (sendConfirmation && subscriber.status === 'pending') {
    const token = await signConfirmToken(subscriber.id, env.SIGNING_SECRET, now);
    const baseUrl = config.publication.publicBaseUrl.replace(/\/+$/, '');
    const confirmUrl = `${baseUrl}/confirm?token=${encodeURIComponent(token)}`;
    const rendered = renderConfirmationEmail({
      config,
      confirmUrl,
      metadata: subscriber.metadata,
    });

    const sendRes = await deps.transport.sendSingle({
      idempotencyKey: `confirm:${subscriber.id}:${now.getTime()}`,
      from: formatFromAddress(config),
      to: subscriber.email,
      replyTo: config.publication.replyTo,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      tags: {
        type: 'confirmation',
        subscriber_id: subscriber.id,
      },
    });
    confirmationSent = sendRes.ok;
    if (!sendRes.ok) {
      confirmationError = sendRes.error ?? 'Failed to send confirmation email';
    }
  }

  return jsonResponse(
    {
      subscriber,
      confirmationSent,
      ...(confirmationError ? { confirmationError } : {}),
    },
    created ? 201 : 200,
  );
}

export async function handleAdminPatchSubscriber(
  request: Request,
  env: Syndik8Env,
  params: RouteParams,
  deps: Pick<AdminHandlerDeps, 'now'> = {},
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const id = params.id?.trim();
  if (!id) {
    return jsonError(400, 'Subscriber id is required');
  }

  const parsed = await readJsonObject(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  let status: SubscriberStatus | undefined;
  if (body.status !== undefined) {
    if (typeof body.status !== 'string') {
      return jsonError(400, 'status must be a string');
    }
    const normalizedStatus = body.status.trim().toLowerCase() as SubscriberStatus;
    if (!VALID_SUBSCRIBER_STATUSES.has(normalizedStatus)) {
      return jsonError(400, `Invalid status "${body.status}"`);
    }
    status = normalizedStatus;
  }

  const tagsRes = parseTagsValue(body.tags);
  if (!tagsRes.ok) return jsonError(400, tagsRes.error);

  const metaRes = parseMetadataValue(body.metadata);
  if (!metaRes.ok) return jsonError(400, metaRes.error);

  if (body.source !== undefined && body.source !== null && typeof body.source !== 'string') {
    return jsonError(400, 'source must be a string');
  }

  const now = deps.now ? deps.now() : new Date();
  const updated = await patchSubscriber(
    env.DB,
    id,
    {
      status,
      tags: tagsRes.value,
      metadata: metaRes.value,
      source: body.source === undefined ? undefined : (body.source as string | null),
    },
    now,
  );

  if (!updated) {
    return jsonError(404, 'Subscriber not found');
  }

  return jsonResponse({ subscriber: updated });
}

export async function handleAdminDeleteSubscriber(
  request: Request,
  env: Syndik8Env,
  params: RouteParams,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const id = params.id?.trim();
  if (!id) {
    return jsonError(400, 'Subscriber id is required');
  }

  const deleted = await deleteSubscriber(env.DB, id);
  if (!deleted) {
    return jsonError(404, 'Subscriber not found');
  }

  return jsonResponse({ ok: true, deleted: true, id });
}

export async function handleAdminImportSubscribers(
  request: Request,
  env: Syndik8Env,
  deps: Pick<AdminHandlerDeps, 'now'> = {},
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  const rawBody = await request.text();
  if (!rawBody.trim()) {
    return jsonError(400, 'Import payload is required');
  }

  let rows: BulkImportRow[] = [];
  const parseErrors: Array<{ index: number; email: string; error: string; reason: string }> = [];

  if (contentType.includes('text/csv') || contentType.includes('text/plain')) {
    try {
      const parsedCsv = parseSubscriberCsvPayload(rawBody);
      rows = parsedCsv.rows;
      parseErrors.push(...parsedCsv.errors);
    } catch (err) {
      return jsonError(400, err instanceof Error ? err.message : 'Invalid CSV payload');
    }
  } else {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return jsonError(400, 'Invalid JSON import payload');
    }

    if (
      parsedJson &&
      typeof parsedJson === 'object' &&
      !Array.isArray(parsedJson) &&
      typeof (parsedJson as Record<string, unknown>).csv === 'string'
    ) {
      try {
        const parsedCsv = parseSubscriberCsvPayload(
          (parsedJson as Record<string, unknown>).csv as string,
        );
        rows = parsedCsv.rows;
        parseErrors.push(...parsedCsv.errors);
      } catch (err) {
        return jsonError(400, err instanceof Error ? err.message : 'Invalid CSV payload');
      }
    } else {
      const rawList = Array.isArray(parsedJson)
        ? parsedJson
        : parsedJson &&
            typeof parsedJson === 'object' &&
            Array.isArray((parsedJson as Record<string, unknown>).subscribers)
          ? ((parsedJson as Record<string, unknown>).subscribers as unknown[])
          : null;

      if (!rawList) {
        return jsonError(400, 'Expected JSON body with "subscribers" array or text/csv payload');
      }

      for (let i = 0; i < rawList.length; i += 1) {
        const entry = rawList[i];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          const msg = 'Subscriber entry must be an object';
          parseErrors.push({ index: i, email: '', error: msg, reason: msg });
          continue;
        }
        const rec = entry as Record<string, unknown>;
        const email = typeof rec.email === 'string' ? rec.email.trim() : '';
        if (!email || !BASIC_EMAIL_RE.test(email)) {
          const msg = `Invalid email address "${email}"`;
          parseErrors.push({ index: i, email, error: msg, reason: msg });
          continue;
        }

        const tagsRes = parseTagsValue(rec.tags);
        if (!tagsRes.ok) {
          parseErrors.push({ index: i, email, error: tagsRes.error, reason: tagsRes.error });
          continue;
        }

        const metaRes = parseMetadataValue(rec.metadata);
        if (!metaRes.ok) {
          parseErrors.push({ index: i, email, error: metaRes.error, reason: metaRes.error });
          continue;
        }

        const createdAtRaw =
          typeof rec.createdAt === 'string'
            ? rec.createdAt
            : typeof rec.created_at === 'string'
              ? rec.created_at
              : undefined;

        rows.push({
          email,
          status:
            typeof rec.status === 'string'
              ? (rec.status.trim().toLowerCase() as SubscriberStatus)
              : undefined,
          tags: tagsRes.value,
          metadata: metaRes.value,
          source: typeof rec.source === 'string' ? rec.source : undefined,
          createdAt: createdAtRaw,
        });
      }
    }
  }

  const now = deps.now ? deps.now() : new Date();
  const dbResult = await bulkImportSubscribers(env.DB, rows, now);

  const errors = [
    ...parseErrors,
    ...dbResult.errors.map((e) => ({
      index: e.index,
      email: e.email,
      error: e.reason,
      reason: e.reason,
    })),
  ];

  return jsonResponse({
    imported: dbResult.inserted,
    updated: dbResult.updated,
    skipped: dbResult.skipped + parseErrors.length,
    preservedSuppressed: dbResult.preservedSuppressed,
    total: rows.length + parseErrors.length,
    errors,
  });
}

export async function handleAdminExportSubscribers(
  request: Request,
  env: Syndik8Env,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const url = new URL(request.url);
  const rawFormat = url.searchParams.get('format')?.trim().toLowerCase();
  let format: 'csv' | 'json';
  if (!rawFormat) {
    const accept = (request.headers.get('accept') ?? '').toLowerCase();
    format = accept.includes('application/json') && !accept.includes('text/csv') ? 'json' : 'csv';
  } else if (rawFormat === 'csv' || rawFormat === 'json') {
    format = rawFormat;
  } else {
    return jsonError(400, `Invalid export format "${rawFormat}" (expected "csv" or "json")`);
  }

  const rawStatus = url.searchParams.get('status')?.trim().toLowerCase();
  let status: SubscriberStatus | undefined;
  if (rawStatus) {
    if (!VALID_SUBSCRIBER_STATUSES.has(rawStatus as SubscriberStatus)) {
      return jsonError(400, `Invalid status filter "${rawStatus}"`);
    }
    status = rawStatus as SubscriberStatus;
  }

  const tag = url.searchParams.get('tag')?.trim() || undefined;
  const subscribers = await exportSubscribers(env.DB, { status, tag });

  if (format === 'json') {
    return jsonResponse({ subscribers });
  }

  const csv = serializeSubscribersToCsv(subscribers);
  return new Response(csv, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="subscribers.csv"',
    },
  });
}

// ---------------------------------------------------------------------------
// Sends Admin Handlers
// ---------------------------------------------------------------------------

export async function handleAdminListSends(request: Request, env: Syndik8Env): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const url = new URL(request.url);
  const rawStatus = url.searchParams.get('status')?.trim().toLowerCase();
  let status: SendStatus | undefined;
  if (rawStatus) {
    if (!VALID_SEND_STATUSES.has(rawStatus as SendStatus)) {
      return jsonError(400, `Invalid status filter "${rawStatus}"`);
    }
    status = rawStatus as SendStatus;
  }

  const limitRes = parseOptionalIntParam(url.searchParams.get('limit'), 'limit', 1);
  if (!limitRes.ok) return jsonError(400, limitRes.error);

  const offsetRes = parseOptionalIntParam(url.searchParams.get('offset'), 'offset', 0);
  if (!offsetRes.ok) return jsonError(400, offsetRes.error);

  const items = await listSendsWithStats(env.DB, {
    status,
    limit: limitRes.value,
    offset: offsetRes.value,
  });

  const sends = items.map(({ stats, ...send }) => ({
    ...send,
    counts: toSendCounts(stats),
    stats,
  }));

  return jsonResponse({ sends });
}

export async function handleAdminCreateSend(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: AdminHandlerDeps,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const parsed = await readJsonObject(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  const modeRaw = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : 'draft';
  if (!VALID_SEND_MODES.has(modeRaw)) {
    return jsonError(
      400,
      `Invalid mode "${String(body.mode)}" (expected "draft", "send", or "schedule")`,
    );
  }
  const mode = modeRaw as 'draft' | 'send' | 'schedule';

  let scheduledFor: string | null = null;
  if (mode === 'schedule') {
    if (typeof body.scheduledFor !== 'string' || !body.scheduledFor.trim()) {
      return jsonError(400, 'scheduledFor ISO timestamp is required when mode is "schedule"');
    }
    const parsedTs = Date.parse(body.scheduledFor);
    if (!Number.isFinite(parsedTs)) {
      return jsonError(400, `Invalid scheduledFor timestamp "${body.scheduledFor}"`);
    }
    scheduledFor = new Date(parsedTs).toISOString();
  }

  const renderModeRaw =
    typeof body.renderMode === 'string' ? body.renderMode.trim().toLowerCase() : 'full';
  if (!VALID_RENDER_MODES.has(renderModeRaw as RenderMode)) {
    return jsonError(
      400,
      `Invalid renderMode "${String(body.renderMode)}" (expected "full" or "excerpt")`,
    );
  }
  const renderMode = renderModeRaw as RenderMode;

  const hasMarkdown = typeof body.markdown === 'string' && body.markdown.trim().length > 0;
  const hasHtml = typeof body.html === 'string' && body.html.trim().length > 0;
  if (!hasMarkdown && !hasHtml) {
    return jsonError(400, 'Either "markdown" or "html" content is required');
  }

  const explicitTagsRes = parseTagsValue(body.targetTags);
  if (!explicitTagsRes.ok) return jsonError(400, explicitTagsRes.error);

  let subject = typeof body.subject === 'string' ? body.subject.trim() : '';
  let canonicalUrl =
    typeof body.canonicalUrl === 'string' ? body.canonicalUrl.trim() || null : null;
  let targetTags = explicitTagsRes.value;
  let bodyMarkdown: string | null = null;
  let fullHtml: string;

  if (hasMarkdown) {
    const rawMd = body.markdown as string;
    const { frontmatter, body: mdBody } = parseFrontmatter(rawMd);
    bodyMarkdown = rawMd;
    if (!subject) {
      subject = frontmatter.subject ?? frontmatter.title ?? extractFirstHeading(mdBody) ?? '';
    }
    if (!canonicalUrl) {
      canonicalUrl = frontmatter.canonicalUrl ?? frontmatter.url ?? null;
    }
    if (!targetTags && frontmatter.tags.length > 0) {
      targetTags = frontmatter.tags;
    }
    fullHtml = resolveRelativeUrls(
      sanitizeEmailHtml(markdownToHtml(mdBody)),
      config.publication.siteUrl,
    );
  } else {
    fullHtml = resolveRelativeUrls(
      sanitizeEmailHtml(body.html as string),
      config.publication.siteUrl,
    );
  }

  if (!subject) {
    return jsonError(400, 'subject is required (or provide title/subject in Markdown frontmatter)');
  }

  if (canonicalUrl && !/^https?:\/\//i.test(canonicalUrl)) {
    return jsonError(400, 'canonicalUrl must be an http:// or https:// URL');
  }

  let bodyHtml = fullHtml;
  if (renderMode === 'excerpt') {
    const excerpt = extractExcerpt(fullHtml, 320);
    const parts: string[] = [];
    if (excerpt) {
      parts.push(`<p>${escapeHtml(excerpt)}</p>`);
    }
    if (canonicalUrl && /^https?:\/\//i.test(canonicalUrl)) {
      parts.push(`<p><a href="${escapeHtml(canonicalUrl)}">Read on site &rarr;</a></p>`);
    }
    bodyHtml = parts.join('\n');
  }

  const explicitText =
    typeof body.text === 'string' && body.text.trim().length > 0 ? body.text : null;
  const bodyText = explicitText ?? htmlToPlainText(bodyHtml);

  const now = deps.now ? deps.now() : new Date();
  const initialStatus: SendStatus = mode === 'schedule' ? 'scheduled' : 'draft';

  const created = await createSend(
    env.DB,
    {
      sourceType: 'manual',
      canonicalUrl,
      subject,
      bodyMarkdown,
      bodyHtml,
      bodyText,
      renderMode,
      targetTags: targetTags ?? [],
      status: initialStatus,
      scheduledFor,
    },
    now,
  );

  if (mode === 'send') {
    const published = await deps.publishSend(created.id);
    return jsonResponse(
      {
        send: published.send,
        enqueued: published.enqueued,
      },
      201,
    );
  }

  return jsonResponse({ send: created }, 201);
}

export async function handleAdminGetSend(
  request: Request,
  env: Syndik8Env,
  params: RouteParams,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const id = params.id?.trim();
  if (!id) {
    return jsonError(400, 'Send id is required');
  }

  const record = await getSendWithStats(env.DB, id);
  if (!record) {
    return jsonError(404, 'Send not found');
  }

  const { stats, ...send } = record;
  return jsonResponse({
    send,
    counts: toSendCounts(stats),
    stats,
  });
}

export async function handleAdminTestSend(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
  params: RouteParams,
  deps: AdminHandlerDeps,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const id = params.id?.trim();
  if (!id) {
    return jsonError(400, 'Send id is required');
  }

  const parsed = await readJsonObject(request, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  if (body.to !== undefined && typeof body.to !== 'string') {
    return jsonError(400, '"to" must be an email address string');
  }

  const to =
    (typeof body.to === 'string' && body.to.trim()) || config.publication.ownerEmail.trim();
  if (!BASIC_EMAIL_RE.test(to)) {
    return jsonError(400, `Invalid recipient email address "${to}"`);
  }

  const send = await getSendById(env.DB, id);
  if (!send) {
    return jsonError(404, 'Send not found');
  }

  const now = deps.now ? deps.now() : new Date();
  const existingSub = await findByEmail(env.DB, to);
  const previewSubscriber = existingSub ?? {
    id: 'test-preview',
    email: to,
    metadata: {},
  };

  const baseUrl = config.publication.publicBaseUrl.replace(/\/+$/, '');
  const unsubscribeUrl = existingSub
    ? `${baseUrl}/unsubscribe?token=${encodeURIComponent(
        await signUnsubscribeToken(existingSub.id, env.SIGNING_SECRET, now),
      )}`
    : `${baseUrl}/unsubscribe?preview=1`;

  const rendered = renderCampaignEmailForSubscriber({
    config,
    send: {
      ...send,
      subject: `[Test] ${send.subject}`,
    },
    subscriber: previewSubscriber,
    unsubscribeUrl,
  });

  const sendResult = await deps.transport.sendSingle({
    idempotencyKey: `test:${send.id}:${to.toLowerCase()}:${now.getTime()}`,
    from: formatFromAddress(config),
    to,
    replyTo: config.publication.replyTo,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    headers: rendered.headers,
    tags: {
      type: 'test_send',
      send_id: send.id,
    },
  });

  if (!sendResult.ok) {
    return jsonError(502, sendResult.error ?? 'Failed to send test email');
  }

  return jsonResponse({
    ok: true,
    to,
    providerMessageId: sendResult.providerMessageId,
  });
}

export async function handleAdminApproveSend(
  request: Request,
  env: Syndik8Env,
  params: RouteParams,
  deps: AdminHandlerDeps,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const id = params.id?.trim();
  if (!id) {
    return jsonError(400, 'Send id is required');
  }

  const existing = await getSendById(env.DB, id);
  if (!existing) {
    return jsonError(404, 'Send not found');
  }

  if (existing.status !== 'draft') {
    return jsonError(
      409,
      `Cannot approve send with status "${existing.status}" (expected "draft")`,
    );
  }

  const published = await deps.publishSend(existing.id);
  return jsonResponse({
    ok: true,
    send: published.send,
    enqueued: published.enqueued,
  });
}

export async function handleAdminCancelSend(
  request: Request,
  env: Syndik8Env,
  params: RouteParams,
  deps: Pick<AdminHandlerDeps, 'now'> = {},
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const id = params.id?.trim();
  if (!id) {
    return jsonError(400, 'Send id is required');
  }

  const existing = await getSendById(env.DB, id);
  if (!existing) {
    return jsonError(404, 'Send not found');
  }

  if (existing.status !== 'draft' && existing.status !== 'scheduled') {
    return jsonError(
      409,
      `Cannot cancel send with status "${existing.status}" (only "draft" or "scheduled" can be canceled)`,
    );
  }

  const now = deps.now ? deps.now() : new Date();
  const updated = await updateSendStatus(env.DB, id, 'canceled', {
    expectedStatuses: ['draft', 'scheduled'],
    now,
  });

  if (!updated) {
    return jsonError(409, 'Send could not be canceled because its status changed');
  }

  return jsonResponse({
    ok: true,
    send: updated,
  });
}

export async function handleAdminRetrySend(
  request: Request,
  env: Syndik8Env,
  params: RouteParams,
  deps: Pick<AdminHandlerDeps, 'now'> = {},
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const id = params.id?.trim();
  if (!id) {
    return jsonError(400, 'Send id is required');
  }

  const existing = await getSendById(env.DB, id);
  if (!existing) {
    return jsonError(404, 'Send not found');
  }

  const now = deps.now ? deps.now() : new Date();
  const retried = await retryFailedDeliveriesForSend(env.DB, id, now);
  const updated = (await getSendById(env.DB, id)) ?? existing;

  return jsonResponse({
    ok: true,
    retried,
    send: updated,
  });
}

// ---------------------------------------------------------------------------
// Feeds Admin Handlers
// ---------------------------------------------------------------------------

export async function handleAdminListFeeds(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const states = await listFeedStates(env.DB);
  const stateById = new Map<string, FeedStateRecord>();
  for (const state of states) {
    stateById.set(state.feedId, state);
  }

  const feeds = (config.feeds ?? []).map((feed) => {
    const state = stateById.get(feed.id);
    return {
      id: feed.id,
      url: feed.url,
      mode: feed.mode,
      renderMode: feed.renderMode ?? ('full' as RenderMode),
      pollIntervalMinutes: feed.pollIntervalMinutes ?? 15,
      graceWindowMinutes: feed.graceWindowMinutes ?? 30,
      seedOnFirstPoll: feed.seedOnFirstPoll ?? true,
      targetTags: feed.targetTags ?? [],
      etag: state?.etag ?? null,
      lastModified: state?.lastModified ?? null,
      seededAt: state?.seededAt ?? null,
      lastPolledAt: state?.lastPolledAt ?? null,
      lastError: state?.lastError ?? null,
    };
  });

  return jsonResponse({ feeds });
}

export async function handleAdminPollFeeds(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: AdminHandlerDeps,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const parsed = await readJsonObject(request, { allowEmpty: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;

  if (body.feedId !== undefined && typeof body.feedId !== 'string') {
    return jsonError(400, 'feedId must be a string');
  }

  const feedId = typeof body.feedId === 'string' ? body.feedId.trim() || undefined : undefined;
  if (feedId) {
    const exists = (config.feeds ?? []).some((f) => f.id === feedId);
    if (!exists) {
      return jsonError(404, `Feed not found: ${feedId}`);
    }
  }

  const results = await deps.pollFeeds(feedId);
  return jsonResponse({
    ok: true,
    results,
  });
}

export async function handleAdminSeedFeed(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
  params: RouteParams,
  deps: AdminHandlerDeps,
): Promise<Response> {
  const authError = requireAdminAuth(request, env);
  if (authError) return authError;

  const feedId = params.feedId?.trim();
  if (!feedId) {
    return jsonError(400, 'feedId is required');
  }

  const exists = (config.feeds ?? []).some((f) => f.id === feedId);
  if (!exists) {
    return jsonError(404, `Feed not found: ${feedId}`);
  }

  const result = await deps.seedFeed(feedId);
  return jsonResponse({
    ok: true,
    feedId: result.feedId,
    seeded: result.seeded,
  });
}

// ---------------------------------------------------------------------------
// Router Registration Helper
// ---------------------------------------------------------------------------

export function registerAdminRoutes(
  router: Router<Syndik8Env>,
  config: Syndik8Config,
  depsProvider: AdminDepsProvider,
): void {
  // Subscribers (register static /import and /export BEFORE /:id)
  router.get('/api/subscribers', (req, env) => handleAdminListSubscribers(req, env));
  router.post('/api/subscribers', (req, env) =>
    handleAdminAddSubscriber(req, config, env, resolveDeps(depsProvider, env, req)),
  );
  router.post('/api/subscribers/import', (req, env) =>
    handleAdminImportSubscribers(req, env, resolveDeps(depsProvider, env, req)),
  );
  router.get('/api/subscribers/export', (req, env) => handleAdminExportSubscribers(req, env));
  router.patch('/api/subscribers/:id', (req, env, _ctx, params) =>
    handleAdminPatchSubscriber(req, env, params, resolveDeps(depsProvider, env, req)),
  );
  router.delete('/api/subscribers/:id', (req, env, _ctx, params) =>
    handleAdminDeleteSubscriber(req, env, params),
  );

  // Sends
  router.get('/api/sends', (req, env) => handleAdminListSends(req, env));
  router.post('/api/sends', (req, env) =>
    handleAdminCreateSend(req, config, env, resolveDeps(depsProvider, env, req)),
  );
  router.get('/api/sends/:id', (req, env, _ctx, params) => handleAdminGetSend(req, env, params));
  router.post('/api/sends/:id/test', (req, env, _ctx, params) =>
    handleAdminTestSend(req, config, env, params, resolveDeps(depsProvider, env, req)),
  );
  router.post('/api/sends/:id/approve', (req, env, _ctx, params) =>
    handleAdminApproveSend(req, env, params, resolveDeps(depsProvider, env, req)),
  );
  router.post('/api/sends/:id/cancel', (req, env, _ctx, params) =>
    handleAdminCancelSend(req, env, params, resolveDeps(depsProvider, env, req)),
  );
  router.post('/api/sends/:id/retry', (req, env, _ctx, params) =>
    handleAdminRetrySend(req, env, params, resolveDeps(depsProvider, env, req)),
  );

  // Feeds
  router.get('/api/feeds', (req, env) => handleAdminListFeeds(req, config, env));
  router.post('/api/feeds/poll', (req, env) =>
    handleAdminPollFeeds(req, config, env, resolveDeps(depsProvider, env, req)),
  );
  router.post('/api/feeds/:feedId/seed', (req, env, _ctx, params) =>
    handleAdminSeedFeed(req, config, env, params, resolveDeps(depsProvider, env, req)),
  );
}
