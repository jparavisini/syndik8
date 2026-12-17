import { parseArgs } from 'node:util';
import type { FeedStateInfo, Syndik8Client } from '../client.js';

export interface FeedsCommandContext {
  getClient: (options?: { requireApiKey?: boolean }) => Syndik8Client;
  json: boolean;
  cwd: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const FEEDS_USAGE = `Usage:
  syndik8 feeds list
  syndik8 feeds seed <feed-id>
  syndik8 feeds poll [feed-id]
`;

function formatFeedsTable(feeds: FeedStateInfo[]): string {
  if (feeds.length === 0) {
    return 'No feeds configured.\n';
  }
  const headers = ['ID', 'MODE', 'SEEDED', 'LAST POLLED', 'URL'];
  const rows = feeds.map((f) => [
    f.id,
    f.mode,
    f.seededAt ?? '-',
    f.lastPolledAt ?? '-',
    f.url,
  ]);
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)),
  );
  const formatRow = (cols: string[]) =>
    cols.map((col, i) => col.padEnd(widths[i]!)).join('  ').trimEnd();
  return [formatRow(headers), ...rows.map(formatRow)].join('\n') + '\n';
}

export async function runFeedsCommand(
  args: string[],
  ctx: FeedsCommandContext,
): Promise<void> {
  const [subcommand, ...rest] = args;

  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    ctx.stdout(FEEDS_USAGE);
    return;
  }

  switch (subcommand) {
    case 'list': {
      const { values } = parseArgs({
        args: rest,
        options: { help: { type: 'boolean', short: 'h' } },
        allowPositionals: false,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(FEEDS_USAGE);
        return;
      }

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.listFeeds();

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(formatFeedsTable(result.feeds));
      }
      return;
    }

    case 'seed': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { help: { type: 'boolean', short: 'h' } },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(FEEDS_USAGE);
        return;
      }

      const feedId = positionals[0]?.trim();
      if (!feedId) {
        throw new Error('Usage: syndik8 feeds seed <feed-id>');
      }

      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.seedFeed(feedId);

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        ctx.stdout(`Seeded feed "${result.feedId}": ${result.seeded} item(s) marked as seeded.\n`);
      }
      return;
    }

    case 'poll': {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { help: { type: 'boolean', short: 'h' } },
        allowPositionals: true,
        strict: true,
      });

      if (values.help) {
        ctx.stdout(FEEDS_USAGE);
        return;
      }

      const feedId = positionals[0]?.trim() || undefined;
      const client = ctx.getClient({ requireApiKey: true });
      const result = await client.pollFeeds(feedId);

      if (ctx.json) {
        ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.results.length === 0) {
        ctx.stdout('No feeds polled.\n');
      } else {
        const lines = result.results.map((r) => {
          if (r.error) {
            return `${r.feedId}: error (${r.error})`;
          }
          return `${r.feedId}: discovered=${r.discovered ?? 0}, queued=${r.queued ?? 0}, seeded=${r.seeded ?? 0}, skipped=${r.skipped ?? 0}`;
        });
        ctx.stdout(`${lines.join('\n')}\n`);
      }
      return;
    }

    default:
      throw new Error(`Unknown feeds subcommand "${subcommand}". Run "syndik8 feeds --help".`);
  }
}
