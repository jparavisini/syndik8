import type { SubscriberImportRow, SubscriberStatus } from './client.js';

const VALID_STATUSES = new Set<SubscriberStatus>([
  'pending',
  'active',
  'unsubscribed',
  'bounced',
  'complained',
]);

const RESERVED_COLUMNS = new Set([
  'email',
  'status',
  'tags',
  'metadata',
  'source',
  'created_at',
  'createdat',
]);

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface CsvSerializeOptions {
  lineEnding?: '\r\n' | '\n';
}

export interface CsvRowError {
  row: number;
  email?: string;
  message: string;
}

export interface ParseSubscriberCsvResult {
  subscribers: SubscriberImportRow[];
  errors: CsvRowError[];
}

export interface SubscriberCsvExportRecord {
  email: string;
  status: SubscriberStatus;
  tags?: string[];
  metadata?: Record<string, string>;
  source?: string | null;
  createdAt?: string | null;
  created_at?: string | null;
}

/**
 * RFC 4180 CSV parser supporting quoted fields, embedded commas/newlines,
 * escaped double quotes (""), CRLF/LF/CR endings, and optional UTF-8 BOM.
 */
export function parseCsv(input: string): string[][] {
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
    const ch = source[i];
    if (ch === undefined) {
      break;
    }

    if (inQuotes) {
      if (ch === '"') {
        const next = source[i + 1];
        if (next === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
          // After a closing quote, only delimiter, line break, or EOF is valid in RFC 4180.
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
      if (ch === '\r' && source[i + 1] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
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

function escapeCsvField(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * RFC 4180 CSV serializer.
 */
export function serializeCsv(
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>,
  options: CsvSerializeOptions = {},
): string {
  if (rows.length === 0) {
    return '';
  }
  const lineEnding = options.lineEnding ?? '\r\n';
  return `${rows.map((r) => r.map(escapeCsvField).join(',')).join(lineEnding)}${lineEnding}`;
}

function parseTagsCell(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }

  let items: string[];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`Invalid JSON array in tags column: ${trimmed}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`Expected JSON array in tags column: ${trimmed}`);
    }
    items = parsed.map((item) => String(item).trim());
  } else {
    items = trimmed.split(/[,;]/g).map((part) => part.trim());
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const tag of items) {
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      result.push(tag);
    }
  }
  return result;
}

function parseMetadataCell(raw: string): Record<string, string> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`Invalid JSON object in metadata column: ${trimmed}`);
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Metadata column must be a JSON object');
  }

  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (cleanKey && value !== null && value !== undefined) {
      out[cleanKey] = String(value);
    }
  }
  return out;
}

export function parseSubscriberCsv(csvText: string): ParseSubscriberCsvResult {
  const rows = parseCsv(csvText);
  const headerRow = rows[0];
  if (headerRow === undefined) {
    throw new Error('CSV file is empty');
  }
  const rawHeaders = headerRow.map((h) => h.trim());
  const normalizedHeaders = rawHeaders.map((h) => h.toLowerCase());

  const emailIdx = normalizedHeaders.indexOf('email');
  if (emailIdx === -1) {
    throw new Error('CSV header must include an "email" column');
  }

  const statusIdx = normalizedHeaders.indexOf('status');
  const tagsIdx = normalizedHeaders.indexOf('tags');
  const metadataIdx = normalizedHeaders.indexOf('metadata');
  const sourceIdx = normalizedHeaders.indexOf('source');
  const createdAtIdx =
    normalizedHeaders.indexOf('created_at') !== -1
      ? normalizedHeaders.indexOf('created_at')
      : normalizedHeaders.indexOf('createdat');

  const extraColumns: Array<{ index: number; key: string }> = [];
  for (let i = 0; i < normalizedHeaders.length; i += 1) {
    const norm = normalizedHeaders[i];
    const raw = rawHeaders[i];
    if (norm !== undefined && raw && !RESERVED_COLUMNS.has(norm)) {
      extraColumns.push({ index: i, key: raw });
    }
  }

  const subscribers: SubscriberImportRow[] = [];
  const errors: CsvRowError[] = [];

  for (let r = 1; r < rows.length; r += 1) {
    const cells = rows[r];
    if (cells === undefined) {
      continue;
    }
    const lineNumber = r + 1;

    // Skip blank lines
    if (cells.every((c) => c.trim() === '')) {
      continue;
    }

    const email = (cells[emailIdx] ?? '').trim().toLowerCase();
    if (!email || !BASIC_EMAIL_RE.test(email)) {
      errors.push({
        row: lineNumber,
        email: email || undefined,
        message: `Invalid email address "${cells[emailIdx] ?? ''}"`,
      });
      continue;
    }

    const rawStatus = statusIdx >= 0 ? (cells[statusIdx] ?? '').trim().toLowerCase() : '';
    const status = (rawStatus || 'active') as SubscriberStatus;
    if (!VALID_STATUSES.has(status)) {
      errors.push({
        row: lineNumber,
        email,
        message: `Invalid status "${rawStatus}" (expected one of: pending, active, unsubscribed, bounced, complained)`,
      });
      continue;
    }

    let tags: string[] = [];
    if (tagsIdx >= 0) {
      try {
        tags = parseTagsCell(cells[tagsIdx] ?? '');
      } catch (err: unknown) {
        errors.push({
          row: lineNumber,
          email,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }

    let metadata: Record<string, string> = {};
    if (metadataIdx >= 0) {
      try {
        metadata = parseMetadataCell(cells[metadataIdx] ?? '');
      } catch (err: unknown) {
        errors.push({
          row: lineNumber,
          email,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }

    for (const extra of extraColumns) {
      const val = (cells[extra.index] ?? '').trim();
      if (val !== '') {
        metadata[extra.key] = val;
      }
    }

    const source = sourceIdx >= 0 ? (cells[sourceIdx] ?? '').trim() : '';
    const createdAt = createdAtIdx >= 0 ? (cells[createdAtIdx] ?? '').trim() : '';

    const record: SubscriberImportRow = {
      email,
      status,
      tags,
      metadata,
    };
    if (source) {
      record.source = source;
    }
    if (createdAt) {
      record.createdAt = createdAt;
    }

    subscribers.push(record);
  }

  return { subscribers, errors };
}

export function serializeSubscriberCsv(
  subscribers: ReadonlyArray<SubscriberCsvExportRecord>,
  options: CsvSerializeOptions = {},
): string {
  const rows: string[][] = [['email', 'status', 'tags', 'metadata', 'source', 'created_at']];

  for (const sub of subscribers) {
    const tags = sub.tags && sub.tags.length > 0 ? sub.tags.join(',') : '';
    const metadata =
      sub.metadata && Object.keys(sub.metadata).length > 0 ? JSON.stringify(sub.metadata) : '';
    const source = sub.source ?? '';
    const createdAt = sub.createdAt ?? sub.created_at ?? '';
    rows.push([sub.email, sub.status, tags, metadata, source, createdAt]);
  }

  return serializeCsv(rows, options);
}
