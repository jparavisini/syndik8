import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Subscriber, SubscriberStatus, Syndik8Client } from '../client.js';
import { parseSubscriberCsv } from '../csv.js';

export interface SubscribersCommandContext {
  getClient: (options?: { requireApiKey?: boolean }) => Syndik8Client;
  json: boolean;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const VALID_SUBSCRIBER_STATUSES = new Set<SubscriberStatus>([
  'pending',
  'active',
  'unsubscribed',
  'bounced',
  'complained',
]);

const VALID_SUPPRESS_REASONS = new Set<'bounced' | 'complained' | 'unsubscribed'>([
  'bounced',
  'complained',
  'unsubscribed',
]);

const SUBSCRIBERS_USAGE = `Usage:
  syndik8 subscribers list [--status <status>] [--tag <tag>] [--q <query>] [--limit <n>] [--offset <n>]
  syndik8 subscribers add <email> [--status active|pending] [--tag <tag>] [--field key=value] [--source <source>] [--send-confirmation]
  syndik8 subscribers import <file.csv> [--dry-run]
  syndik8 subscribers export [--format csv|json] [--out <file>]
  syndik8 subscribers suppress <email> [--reason bounced|complained|unsubscribed]
`;

function parseNonNegativeInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Option "${flagName}" must be a non-negative integer`);
  }
  return Number.parseInt(raw, 10);
}

function normalizeTagFlags(values: string[] | undefined): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        tags.push(trimmed);
      }
    }
  }
  return tags;
}

function parseFieldFlags(values: string[] | undefined): Record<string, string> {
  const metadata: Record<string, string> = {};
  if (!values) {
    return metadata;
  }
  for (const entry of values) {
    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(`Invalid --field "${entry}": expected key=value`);
    }
    const key = entry.slice(0, eqIdx).trim();
    const val = entry.slice(eqIdx + 1);
    if (!key) {
      throw new Error(`Invalid --field "${entry}": key cannot be empty`);
    }
    metadata[key] = val;
  }
  return metadata;
}

function formatSubscribersTable(subscribers: Subscriber[]): string {
  if (subscribers.length === 0) {
    return 'No subscribers found.\n';
  }
  const headers = ['EMAIL', 'STATUS', 'TAGS', 'SOURCE', 'CREATED'];
  const rows = subscribers.map((s) => [
    s.email,
    s.status,
    s.tags.join(','),
    s.source ?? '-',
    s.createdAt,
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const formatRow = (cols: string[]) =>
    cols
      .map((col, i) => col.padEnd(widths[i] ?? 0))
      .join('  ')
      .trimEnd();
  return `${[formatRow(headers), ...rows.map(formatRow)].join('\n')}\n`;
}

export async function runSubscribersCommand(
  args: string[],
  ctx: SubscribersCommandContext,
): Promise<void> {
  const [subcommand, ...rest] = args;

  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    ctx.stdout(SUBSCRIBERS_USAGE);
    return;
  }

  switch (subcommand) {
    case 'list': {
      const { values } = parseArgs({
        args: rest,
        options: {
          status: { type: 'string' },
          tag: { type: 'string' },
          q: { type: 'string' },
          limit: { type: 'string' },
          offset: { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
        allowPositionals: false,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SUBSCRIBERS_USAGE);
        return;
      }

      let status: SubscriberStatus | undefined;
      if (values.status !== undefined) {
        const normalized = values.status.trim().toLowerCase() as SubscriberStatus;
        if (!VALID_SUBSCRIBER_STATUSES.has(normalized)) {
          throw new Error(
            `Invalid --status "${values.status}" (expected: pending, active, unsubscribed, bounced, complained)`,
          );
        }
        status = normalized;
      }

      const limit =
        values.limit !== undefined ? parseNonNegativeInt(values.limit, '--limit') : undefined;
      const offset =
        values.offset !== undefined ? parseNonNegativeInt(values.offset, '--offset') : undefined;

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.listSubscribers({
        status,
        tag: values.tag,
        q: values.q,
        limit,
        offset,
      });

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(formatSubscribersTable(result.subscribers));
      }
      return;
    }

    case 'add': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          status: { type: 'string' },
          tag: { type: 'string', multiple: true },
          field: { type: 'string', multiple: true },
          source: { type: 'string' },
          'send-confirmation': { type: 'boolean' },
          help: { type: 'boolean', short: 'h' },
        },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SUBSCRIBERS_USAGE);
        return;
      }

      const email = positionals[0]?.trim();
      if (!email) {
        throw new Error('Usage: syndik8 subscribers add <email> [options]');
      }

      let status: 'active' | 'pending' | undefined;
      if (values.status !== undefined) {
        const normalized = values.status.trim().toLowerCase();
        if (normalized !== 'active' && normalized !== 'pending') {
          throw new Error(`Invalid --status "${values.status}" (expected: active or pending)`);
        }
        status = normalized;
      }

      const tags = normalizeTagFlags(values.tag);
      const metadata = parseFieldFlags(values.field);

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.addSubscriber({
        email,
        status,
        tags: tags.length > 0 ? tags : undefined,
        metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
        source: values.source,
        sendConfirmation: values['send-confirmation'] ? true : undefined,
      });

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const sub = result.subscriber;
        ctx.stdout(`Subscriber saved: ${sub.email} (id: ${sub.id}, status: ${sub.status})\n`);
      }
      return;
    }

    case 'import': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          'dry-run': { type: 'boolean' },
          help: { type: 'boolean', short: 'h' },
        },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SUBSCRIBERS_USAGE);
        return;
      }

      const fileArg = positionals[0];
      if (!fileArg) {
        throw new Error('Usage: syndik8 subscribers import <file.csv> [--dry-run]');
      }

      const resolvedPath = path.resolve(ctx.cwd, fileArg);
      const rawCsv = await readFile(resolvedPath, 'utf8');
      const { subscribers, errors } = parseSubscriberCsv(rawCsv);

      if (errors.length > 0) {
        const details = errors
          .map((e) => `  Row ${e.row}${e.email ? ` (${e.email})` : ''}: ${e.message}`)
          .join('\n');
        throw new Error(`CSV validation failed with ${errors.length} error(s):\n${details}`);
      }

      if (values['dry-run']) {
        const byStatus: Record<string, number> = {};
        for (const sub of subscribers) {
          byStatus[sub.status] = (byStatus[sub.status] ?? 0) + 1;
        }
        if (ctx.json) {
          ctx.stdout(
            `${JSON.stringify({ dryRun: true, count: subscribers.length, byStatus, subscribers }, null, 2)}\n`,
          );
        } else {
          const breakdown = Object.entries(byStatus)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ');
          ctx.stdout(
            `Dry run: ${subscribers.length} subscriber(s) ready to import${breakdown ? ` (${breakdown})` : ''}.\n`,
          );
        }
        return;
      }

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.importSubscribers(subscribers);

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(
          `Import complete: imported=${result.imported}, updated=${result.updated}, skipped=${result.skipped}\n`,
        );
      }
      return;
    }

    case 'export': {
      const { values } = parseArgs({
        args: rest,
        options: {
          format: { type: 'string' },
          out: { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
        allowPositionals: false,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SUBSCRIBERS_USAGE);
        return;
      }

      const rawFormat = (values.format ?? 'csv').trim().toLowerCase();
      if (rawFormat !== 'csv' && rawFormat !== 'json') {
        throw new Error(`Invalid --format "${values.format}" (expected: csv or json)`);
      }

      const client = ctx.getClient({ requireApiKey: true });
      const exported =
        rawFormat === 'csv'
          ? await client.exportSubscribers('csv')
          : `${JSON.stringify(await client.exportSubscribers('json'), null, 2)}\n`;

      if (values.out) {
        const outPath = path.resolve(ctx.cwd, values.out);
        await writeFile(outPath, exported, 'utf8');
        if (ctx.json) {
          ctx.stdout(
            `${JSON.stringify(
              {
                ok: true,
                format: rawFormat,
                out: values.out,
                bytes: Buffer.byteLength(exported, 'utf8'),
              },
              null,
              2,
            )}\n`,
          );
        } else {
          ctx.stdout(`Exported subscribers (${rawFormat}) to ${values.out}\n`);
        }
      } else {
        ctx.stdout(exported);
      }
      return;
    }

    case 'suppress': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          reason: { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SUBSCRIBERS_USAGE);
        return;
      }

      const rawEmail = positionals[0]?.trim().toLowerCase();
      if (!rawEmail) {
        throw new Error(
          'Usage: syndik8 subscribers suppress <email> [--reason bounced|complained|unsubscribed]',
        );
      }

      const reason = (values.reason ?? 'unsubscribed').trim().toLowerCase() as
        | 'bounced'
        | 'complained'
        | 'unsubscribed';
      if (!VALID_SUPPRESS_REASONS.has(reason)) {
        throw new Error(
          `Invalid --reason "${values.reason}" (expected: bounced, complained, or unsubscribed)`,
        );
      }

      const client = ctx.getClient({ requireApiKey: true });
      const listed = await client.listSubscribers({ q: rawEmail, limit: 100 });
      const match = listed.subscribers.find((s) => s.email.toLowerCase() === rawEmail);
      if (!match) {
        throw new Error(`Subscriber not found: ${rawEmail}`);
      }

      const result = await client.patchSubscriber(match.id, { status: reason });

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(
          `Suppressed ${result.subscriber.email} (id: ${result.subscriber.id}, status: ${result.subscriber.status})\n`,
        );
      }
      return;
    }

    default:
      throw new Error(
        `Unknown subscribers subcommand "${subcommand}". Run "syndik8 subscribers --help".`,
      );
  }
}
