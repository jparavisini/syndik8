import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { RenderMode, SendMode, SendStatus, SendSummary, Syndik8Client } from '../client.js';

export interface SendsCommandContext {
  getClient: (options?: { requireApiKey?: boolean }) => Syndik8Client;
  json: boolean;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface ParsedFrontmatter {
  title?: string;
  subject?: string;
  description?: string;
  canonicalUrl?: string;
  tags?: string[];
  renderMode?: RenderMode;
}

export interface ParsedMarkdownFile {
  frontmatter: ParsedFrontmatter;
  body: string;
}

const VALID_SEND_STATUSES = new Set<SendStatus>([
  'draft',
  'scheduled',
  'sending',
  'sent',
  'canceled',
  'failed',
]);

const SENDS_USAGE = `Usage:
  syndik8 sends list [--status <status>] [--limit <n>] [--offset <n>]
  syndik8 sends create <post.md> [--subject "..."] [--draft|--send|--schedule <iso>] [--tag <tag>] [--canonical-url <url>] [--render-mode full|excerpt]
  syndik8 sends test <send-id> [--to <email>]
  syndik8 sends approve <send-id>
  syndik8 sends cancel <send-id>
  syndik8 sends retry <send-id>
  syndik8 sends status <send-id>
`;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n');
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function parseYamlTagsValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  let parts: string[];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    parts = inner ? inner.split(',').map(unquoteYamlScalar) : [];
  } else {
    parts = trimmed.split(',').map(unquoteYamlScalar);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (part && !seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return out;
}

/**
 * Lightweight zero-dependency YAML frontmatter extractor for Markdown posts.
 */
export function parseMarkdownFrontmatter(raw: string): ParsedMarkdownFile {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: {}, body: normalized };
  }

  const lines = normalized.split('\n');
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '---') {
      closeIdx = i;
      break;
    }
  }

  if (closeIdx === -1) {
    return { frontmatter: {}, body: normalized };
  }

  const fmLines = lines.slice(1, closeIdx);
  const body = lines
    .slice(closeIdx + 1)
    .join('\n')
    .replace(/^\n+/, '');
  const fm: ParsedFrontmatter = {};

  let i = 0;
  while (i < fmLines.length) {
    const line = fmLines[i];
    if (line === undefined || !line.trim() || line.trimStart().startsWith('#')) {
      i += 1;
      continue;
    }

    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      i += 1;
      continue;
    }

    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const restVal = line.slice(colonIdx + 1).trim();

    if (key === 'tags' && restVal === '') {
      const listItems: string[] = [];
      let j = i + 1;
      while (j < fmLines.length) {
        const nextLine = fmLines[j];
        if (nextLine === undefined) {
          break;
        }
        const match = /^\s*-\s+(.+)$/.exec(nextLine);
        if (!match?.[1]) {
          break;
        }
        const tag = unquoteYamlScalar(match[1]);
        if (tag && !listItems.includes(tag)) {
          listItems.push(tag);
        }
        j += 1;
      }
      if (listItems.length > 0) {
        fm.tags = listItems;
      }
      i = j;
      continue;
    }

    const scalar = unquoteYamlScalar(restVal);
    if (key === 'title' && scalar) {
      fm.title = scalar;
    } else if (key === 'subject' && scalar) {
      fm.subject = scalar;
    } else if (key === 'description' && scalar) {
      fm.description = scalar;
    } else if ((key === 'url' || key === 'canonical_url' || key === 'canonicalurl') && scalar) {
      fm.canonicalUrl = scalar;
    } else if (key === 'tags') {
      const tags = parseYamlTagsValue(restVal);
      if (tags.length > 0) {
        fm.tags = tags;
      }
    } else if (key === 'render_mode' || key === 'rendermode') {
      const mode = scalar.toLowerCase();
      if (mode === 'full' || mode === 'excerpt') {
        fm.renderMode = mode;
      }
    }

    i += 1;
  }

  return { frontmatter: fm, body };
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

function normalizeTagFlags(values: string[] | undefined): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function parseNonNegativeInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Option "${flagName}" must be a non-negative integer`);
  }
  return Number.parseInt(raw, 10);
}

function formatSendsTable(sends: SendSummary[]): string {
  if (sends.length === 0) {
    return 'No sends found.\n';
  }
  const headers = ['ID', 'STATUS', 'SUBJECT', 'SENT/FAILED', 'CREATED'];
  const rows = sends.map((s) => {
    const counts = s.counts ? `${s.counts.sent}/${s.counts.failed}` : '-';
    return [s.id, s.status, s.subject, counts, s.createdAt];
  });
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const formatRow = (cols: string[]) =>
    cols
      .map((col, i) => col.padEnd(widths[i] ?? 0))
      .join('  ')
      .trimEnd();
  return `${[formatRow(headers), ...rows.map(formatRow)].join('\n')}\n`;
}

export async function runSendsCommand(args: string[], ctx: SendsCommandContext): Promise<void> {
  const [subcommand, ...rest] = args;

  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    ctx.stdout(SENDS_USAGE);
    return;
  }

  switch (subcommand) {
    case 'list': {
      const { values } = parseArgs({
        args: rest,
        options: {
          status: { type: 'string' },
          limit: { type: 'string' },
          offset: { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
        allowPositionals: false,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SENDS_USAGE);
        return;
      }

      let status: SendStatus | undefined;
      if (values.status !== undefined) {
        const normalized = values.status.trim().toLowerCase() as SendStatus;
        if (!VALID_SEND_STATUSES.has(normalized)) {
          throw new Error(
            `Invalid --status "${values.status}" (expected: draft, scheduled, sending, sent, canceled, failed)`,
          );
        }
        status = normalized;
      }

      const limit =
        values.limit !== undefined ? parseNonNegativeInt(values.limit, '--limit') : undefined;
      const offset =
        values.offset !== undefined ? parseNonNegativeInt(values.offset, '--offset') : undefined;

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.listSends({ status, limit, offset });

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(formatSendsTable(result.sends));
      }
      return;
    }

    case 'create': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          subject: { type: 'string' },
          draft: { type: 'boolean' },
          send: { type: 'boolean' },
          schedule: { type: 'string' },
          tag: { type: 'string', multiple: true },
          'canonical-url': { type: 'string' },
          'render-mode': { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SENDS_USAGE);
        return;
      }

      const fileArg = positionals[0];
      if (!fileArg) {
        throw new Error('Usage: syndik8 sends create <post.md> [options]');
      }

      const modeCount =
        (values.draft ? 1 : 0) + (values.send ? 1 : 0) + (values.schedule !== undefined ? 1 : 0);
      if (modeCount > 1) {
        throw new Error('Options --draft, --send, and --schedule are mutually exclusive');
      }

      let mode: SendMode = 'draft';
      let scheduledFor: string | undefined;
      if (values.send) {
        mode = 'send';
      } else if (values.schedule !== undefined) {
        if (Number.isNaN(Date.parse(values.schedule))) {
          throw new Error(`Invalid --schedule ISO timestamp: "${values.schedule}"`);
        }
        mode = 'schedule';
        scheduledFor = values.schedule;
      }

      const resolvedPath = path.resolve(ctx.cwd, fileArg);
      const rawMarkdown = await readFile(resolvedPath, 'utf8');
      const { frontmatter, body } = parseMarkdownFrontmatter(rawMarkdown);

      const subject =
        values.subject?.trim() ||
        frontmatter.subject ||
        frontmatter.title ||
        extractFirstHeading(body);
      if (!subject) {
        throw new Error(
          'Subject is required: pass --subject or include "subject"/"title" in frontmatter',
        );
      }

      let renderMode: RenderMode | undefined = frontmatter.renderMode;
      if (values['render-mode'] !== undefined) {
        const normalized = values['render-mode'].trim().toLowerCase();
        if (normalized !== 'full' && normalized !== 'excerpt') {
          throw new Error(
            `Invalid --render-mode "${values['render-mode']}" (expected: full or excerpt)`,
          );
        }
        renderMode = normalized;
      }

      const cliTags = normalizeTagFlags(values.tag);
      const targetTags = cliTags.length > 0 ? cliTags : frontmatter.tags;
      const canonicalUrl = values['canonical-url']?.trim() || frontmatter.canonicalUrl;

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.createSend({
        subject,
        markdown: body,
        mode,
        scheduledFor,
        targetTags: targetTags && targetTags.length > 0 ? targetTags : undefined,
        canonicalUrl,
        renderMode,
      });

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(
          `Created send ${result.send.id} (status: ${result.send.status}, subject: "${result.send.subject}")\n`,
        );
      }
      return;
    }

    case 'test': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          to: { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SENDS_USAGE);
        return;
      }

      const sendId = positionals[0]?.trim();
      if (!sendId) {
        throw new Error('Usage: syndik8 sends test <send-id> [--to <email>]');
      }

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.testSend(sendId, values.to ? { to: values.to } : {});

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(`Test email sent for ${sendId}${result.to ? ` to ${result.to}` : ''}.\n`);
      }
      return;
    }

    case 'approve': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { help: { type: 'boolean', short: 'h' } },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SENDS_USAGE);
        return;
      }

      const sendId = positionals[0]?.trim();
      if (!sendId) {
        throw new Error('Usage: syndik8 sends approve <send-id>');
      }

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.approveSend(sendId);

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(
          `Approved send ${sendId}${result.enqueued !== undefined ? ` (${result.enqueued} enqueued)` : ''}.\n`,
        );
      }
      return;
    }

    case 'cancel': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { help: { type: 'boolean', short: 'h' } },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SENDS_USAGE);
        return;
      }

      const sendId = positionals[0]?.trim();
      if (!sendId) {
        throw new Error('Usage: syndik8 sends cancel <send-id>');
      }

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.cancelSend(sendId);

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(`Canceled send ${sendId}.\n`);
      }
      return;
    }

    case 'retry': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { help: { type: 'boolean', short: 'h' } },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SENDS_USAGE);
        return;
      }

      const sendId = positionals[0]?.trim();
      if (!sendId) {
        throw new Error('Usage: syndik8 sends retry <send-id>');
      }

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.retrySend(sendId);

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(
          `Retried failed deliveries for ${sendId}${result.retried !== undefined ? ` (${result.retried} re-queued)` : ''}.\n`,
        );
      }
      return;
    }

    case 'status': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { help: { type: 'boolean', short: 'h' } },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(SENDS_USAGE);
        return;
      }

      const sendId = positionals[0]?.trim();
      if (!sendId) {
        throw new Error('Usage: syndik8 sends status <send-id>');
      }

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.getSend(sendId);

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const s = result.send;
        const lines = [
          `Send: ${s.id}`,
          `Subject: ${s.subject}`,
          `Status: ${s.status}`,
          `Source: ${s.sourceType}${s.feedId ? ` (${s.feedId})` : ''}`,
          `Render mode: ${s.renderMode}`,
        ];
        if (s.scheduledFor) {
          lines.push(`Scheduled for: ${s.scheduledFor}`);
        }
        if (s.startedAt) {
          lines.push(`Started: ${s.startedAt}`);
        }
        if (s.completedAt) {
          lines.push(`Completed: ${s.completedAt}`);
        }
        if (result.counts) {
          const c = result.counts;
          lines.push(
            `Deliveries: pending=${c.pending}, sending=${c.sending}, sent=${c.sent}, failed=${c.failed}, skipped=${c.skipped}`,
          );
        }
        ctx.stdout(`${lines.join('\n')}\n`);
      }
      return;
    }

    default:
      throw new Error(`Unknown sends subcommand "${subcommand}". Run "syndik8 sends --help".`);
  }
}
