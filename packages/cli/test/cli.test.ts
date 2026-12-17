import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type FetchLike,
  type SendRecord,
  type Subscriber,
  Syndik8ApiError,
  Syndik8Client,
} from '../src/client.js';
import { parseMarkdownFrontmatter } from '../src/commands/sends.js';
import { parseCsv, parseSubscriberCsv, serializeCsv, serializeSubscriberCsv } from '../src/csv.js';
import { runCli } from '../src/index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string, status = 200, contentType = 'text/plain'): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType },
  });
}

const SAMPLE_SUBSCRIBER: Subscriber = {
  id: 'sub_123',
  email: 'ada@example.com',
  status: 'active',
  tags: ['engineering', 'writing'],
  metadata: { first_name: 'Ada' },
  source: 'writing-footer',
  softBounceCount: 0,
  confirmationSentAt: '2026-01-01T00:00:00.000Z',
  confirmedAt: '2026-01-01T00:05:00.000Z',
  unsubscribedAt: null,
  suppressedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:05:00.000Z',
};

const SAMPLE_SEND: SendRecord = {
  id: 'send_abc',
  sourceType: 'manual',
  feedId: null,
  externalGuid: null,
  canonicalUrl: 'https://joeparavisini.com/writing/hello',
  subject: 'Hello Newsletter',
  bodyMarkdown: 'Hello world',
  bodyHtml: '<p>Hello world</p>',
  bodyText: 'Hello world',
  renderMode: 'full',
  targetTags: ['engineering'],
  status: 'draft',
  scheduledFor: null,
  ownerNotifiedAt: null,
  startedAt: null,
  completedAt: null,
  createdAt: '2026-02-01T00:00:00.000Z',
  updatedAt: '2026-02-01T00:00:00.000Z',
};

describe('csv parser & writer (RFC 4180)', () => {
  it('handles quoted fields, embedded commas, newlines, escaped quotes, and BOM', () => {
    const input =
      '\uFEFFname,bio,note\r\n' +
      '"Lovelace, Ada","Line 1\nLine ""2""",plain\r\n' +
      'Grace,"Multi\r\nLine",""\r\n';

    const rows = parseCsv(input);
    expect(rows).toEqual([
      ['name', 'bio', 'note'],
      ['Lovelace, Ada', 'Line 1\nLine "2"', 'plain'],
      ['Grace', 'Multi\r\nLine', ''],
    ]);

    const serialized = serializeCsv(rows);
    expect(parseCsv(serialized)).toEqual(rows);
  });

  it('handles empty input, empty fields, and trailing commas', () => {
    expect(parseCsv('')).toEqual([]);
    expect(serializeCsv([])).toBe('');
    expect(parseCsv('a,,c,\n1,2,3,')).toEqual([
      ['a', '', 'c', ''],
      ['1', '2', '3', ''],
    ]);
  });

  it('throws on unterminated quotes and trailing chars after closing quote', () => {
    expect(() => parseCsv('"unclosed')).toThrow(/Unterminated quoted field/);
    expect(() => parseCsv('"abc"def,g')).toThrow(/Unexpected character/);
  });

  it('maps subscriber CSV columns, tags formats, metadata JSON + extra columns, and defaults', () => {
    const csv = [
      'email,status,tags,metadata,source,created_at,first_name,company',
      'ADA@EXAMPLE.COM,,"engineering; writing","{""role"":""founder""}",buttondown,2025-05-01T12:00:00.000Z,Ada,Analytical Engines',
      'bounced@example.com,bounced,"[""news"", ""news"", ""alerts""]",,,,Bob,',
      'unsub@example.com,unsubscribed,"a, b",,,,',
      ',,,,,,,',
    ].join('\n');

    const { subscribers, errors } = parseSubscriberCsv(csv);
    expect(errors).toEqual([]);
    expect(subscribers).toEqual([
      {
        email: 'ada@example.com',
        status: 'active',
        tags: ['engineering', 'writing'],
        metadata: { role: 'founder', first_name: 'Ada', company: 'Analytical Engines' },
        source: 'buttondown',
        createdAt: '2025-05-01T12:00:00.000Z',
      },
      {
        email: 'bounced@example.com',
        status: 'bounced',
        tags: ['news', 'alerts'],
        metadata: { first_name: 'Bob' },
      },
      {
        email: 'unsub@example.com',
        status: 'unsubscribed',
        tags: ['a', 'b'],
        metadata: {},
      },
    ]);

    const exported = serializeSubscriberCsv(subscribers);
    const roundTripped = parseSubscriberCsv(exported);
    expect(roundTripped.errors).toEqual([]);
    expect(roundTripped.subscribers).toEqual(subscribers);
  });

  it('reports per-row validation errors and rejects missing email header', () => {
    expect(() => parseSubscriberCsv('name,status\nAda,active')).toThrow(/"email" column/);

    const badCsv = [
      'email,status,tags,metadata',
      'not-an-email,active,,',
      'ok@example.com,bogus,,',
      'badtags@example.com,active,[not-json,',
      'badmeta@example.com,active,,[1,2,3]',
      'good@example.com,complained,eng,"{""first_name"":""Good""}"',
    ].join('\n');

    const { subscribers, errors } = parseSubscriberCsv(badCsv);
    expect(subscribers).toHaveLength(1);
    expect(subscribers[0]?.email).toBe('good@example.com');
    expect(subscribers[0]?.status).toBe('complained');
    expect(errors.map((e) => e.row)).toEqual([2, 3, 4, 5]);
  });
});

describe('Syndik8Client', () => {
  it('calls every /api/* endpoint with proper method, URL, headers, and body', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: string | null }> =
      [];

    const mockFetch: FetchLike = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? 'GET',
        auth: headers.get('authorization'),
        body: typeof init?.body === 'string' ? init.body : null,
      });

      if (url.endsWith('/health')) {
        return jsonResponse({ ok: true, service: 'syndik8' });
      }
      if (url.includes('/api/subscribers/export?format=csv')) {
        return textResponse('email,status\nada@example.com,active\n', 200, 'text/csv');
      }
      if (url.includes('/api/subscribers/export?format=json')) {
        return jsonResponse({ subscribers: [SAMPLE_SUBSCRIBER] });
      }
      if (url.includes('/api/subscribers/import')) {
        return jsonResponse({ imported: 2, updated: 1, skipped: 0 });
      }
      if (url.includes('/api/subscribers/sub%2F1') && init?.method === 'PATCH') {
        return jsonResponse({ subscriber: { ...SAMPLE_SUBSCRIBER, status: 'bounced' } });
      }
      if (url.includes('/api/subscribers/sub_123') && init?.method === 'DELETE') {
        return jsonResponse({ ok: true, deleted: true, id: 'sub_123' });
      }
      if (url.includes('/api/subscribers') && init?.method === 'POST') {
        return jsonResponse({ subscriber: SAMPLE_SUBSCRIBER, confirmationSent: true }, 201);
      }
      if (url.includes('/api/subscribers')) {
        return jsonResponse({ subscribers: [SAMPLE_SUBSCRIBER], total: 1 });
      }
      if (url.endsWith('/api/sends/send_abc/test')) {
        return jsonResponse({ ok: true, to: 'owner@example.com' });
      }
      if (url.endsWith('/api/sends/send_abc/approve')) {
        return jsonResponse({
          ok: true,
          send: { ...SAMPLE_SEND, status: 'sending' },
          enqueued: 10,
        });
      }
      if (url.endsWith('/api/sends/send_abc/cancel')) {
        return jsonResponse({ ok: true, send: { ...SAMPLE_SEND, status: 'canceled' } });
      }
      if (url.endsWith('/api/sends/send_abc/retry')) {
        return jsonResponse({ ok: true, retried: 3 });
      }
      if (url.endsWith('/api/sends/send_abc')) {
        return jsonResponse({
          send: SAMPLE_SEND,
          counts: { pending: 0, sending: 0, sent: 5, failed: 1, skipped: 0 },
        });
      }
      if (url.includes('/api/sends') && init?.method === 'POST') {
        return jsonResponse({ send: SAMPLE_SEND }, 201);
      }
      if (url.includes('/api/sends')) {
        return jsonResponse({ sends: [SAMPLE_SEND] });
      }
      if (url.endsWith('/api/feeds/writing/seed')) {
        return jsonResponse({ ok: true, feedId: 'writing', seeded: 14 });
      }
      if (url.endsWith('/api/feeds/poll')) {
        return jsonResponse({
          ok: true,
          results: [{ feedId: 'writing', discovered: 1, queued: 1 }],
        });
      }
      if (url.endsWith('/api/feeds')) {
        return jsonResponse({
          feeds: [{ id: 'writing', url: 'https://example.com/rss.xml', mode: 'draft' }],
        });
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });

    const client = new Syndik8Client({
      baseUrl: 'https://joeparavisini.com/newsletter///',
      apiKey: 'secret-token',
      fetchImpl: mockFetch,
    });

    expect(await client.health()).toEqual({ ok: true, service: 'syndik8' });
    expect(
      await client.listSubscribers({
        status: 'active',
        tag: 'eng',
        q: 'ada',
        limit: 25,
        offset: 5,
      }),
    ).toEqual({ subscribers: [SAMPLE_SUBSCRIBER], total: 1 });
    expect(
      await client.addSubscriber({
        email: 'ada@example.com',
        status: 'pending',
        tags: ['eng'],
        metadata: { first_name: 'Ada' },
        source: 'cli',
        sendConfirmation: true,
      }),
    ).toMatchObject({ subscriber: SAMPLE_SUBSCRIBER, confirmationSent: true });
    expect(await client.patchSubscriber('sub/1', { status: 'bounced' })).toMatchObject({
      subscriber: { status: 'bounced' },
    });
    expect(await client.deleteSubscriber('sub_123')).toEqual({
      ok: true,
      deleted: true,
      id: 'sub_123',
    });
    expect(
      await client.importSubscribers([
        { email: 'ada@example.com', status: 'active', tags: [], metadata: {} },
      ]),
    ).toEqual({ imported: 2, updated: 1, skipped: 0 });
    expect(await client.exportSubscribers('csv')).toBe('email,status\nada@example.com,active\n');
    expect(await client.exportSubscribers('json')).toEqual([SAMPLE_SUBSCRIBER]);

    expect(await client.listSends({ status: 'draft', limit: 10 })).toEqual({
      sends: [SAMPLE_SEND],
    });
    expect(
      await client.createSend({
        subject: 'Hello Newsletter',
        markdown: 'Hello world',
        mode: 'draft',
      }),
    ).toEqual({ send: SAMPLE_SEND });
    expect(await client.getSend('send_abc')).toMatchObject({ send: SAMPLE_SEND });
    expect(await client.testSend('send_abc', { to: 'owner@example.com' })).toEqual({
      ok: true,
      to: 'owner@example.com',
    });
    expect(await client.approveSend('send_abc')).toMatchObject({ ok: true, enqueued: 10 });
    expect(await client.cancelSend('send_abc')).toMatchObject({ ok: true });
    expect(await client.retrySend('send_abc')).toEqual({ ok: true, retried: 3 });

    expect(await client.listFeeds()).toEqual({
      feeds: [{ id: 'writing', url: 'https://example.com/rss.xml', mode: 'draft' }],
    });
    expect(await client.pollFeeds('writing')).toEqual({
      ok: true,
      results: [{ feedId: 'writing', discovered: 1, queued: 1 }],
    });
    expect(await client.seedFeed('writing')).toEqual({
      ok: true,
      feedId: 'writing',
      seeded: 14,
    });

    expect(calls).toHaveLength(18);
    expect(calls[0]?.url).toBe('https://joeparavisini.com/newsletter/health');
    expect(calls[1]?.url).toBe(
      'https://joeparavisini.com/newsletter/api/subscribers?status=active&tag=eng&q=ada&limit=25&offset=5',
    );
    expect(calls[1]?.auth).toBe('Bearer secret-token');
    expect(calls[3]?.url).toBe('https://joeparavisini.com/newsletter/api/subscribers/sub%2F1');
    expect(calls[16]?.body).toBe(JSON.stringify({ feedId: 'writing' }));
  });

  it('throws Syndik8ApiError on JSON and non-JSON error responses', async () => {
    const client = new Syndik8Client({
      baseUrl: 'https://example.com',
      apiKey: 'bad',
      fetchImpl: vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
        .mockResolvedValueOnce(textResponse('Bad Gateway', 502)),
    });

    await expect(client.listFeeds()).rejects.toThrow(Syndik8ApiError);
    await expect(client.listFeeds()).rejects.toThrow(/syndik8 API error \(502\): Bad Gateway/);
  });
});

describe('CLI command dispatch', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'syndik8-cli-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('supports health, flag overrides, --json, and .syndik8rc fallback', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, '.syndik8rc'),
      JSON.stringify({ url: 'https://from-rc.example.com', apiKey: 'rc-key' }),
    );

    const fetchImpl = vi.fn<FetchLike>(async () => jsonResponse({ ok: true, service: 'syndik8' }));

    let out = '';
    let err = '';
    const code = await runCli(['health', '--json'], {
      cwd: dir,
      env: {},
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
      fetchImpl,
    });

    expect(code).toBe(0);
    expect(err).toBe('');
    expect(JSON.parse(out)).toEqual({ ok: true, service: 'syndik8' });
    expect(fetchImpl).toHaveBeenCalledWith('https://from-rc.example.com/health', expect.anything());

    // CLI --url overrides .syndik8rc and env
    out = '';
    const code2 = await runCli(['--url', 'https://flag.example.com', 'health'], {
      cwd: dir,
      env: { SYNDIK8_URL: 'https://env.example.com' },
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
      fetchImpl,
    });
    expect(code2).toBe(0);
    expect(out).toBe('OK (syndik8)\n');
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'https://flag.example.com/health',
      expect.anything(),
    );
  });

  it('handles subscribers import --dry-run without calling fetch, and real import with fetch', async () => {
    const dir = await makeTempDir();
    const csvPath = path.join(dir, 'subs.csv');
    await writeFile(
      csvPath,
      [
        'email,status,tags,first_name',
        'ada@example.com,active,"engineering,writing",Ada',
        'gone@example.com,unsubscribed,,Grace',
      ].join('\n'),
    );

    const fetchImpl = vi.fn<FetchLike>(async () =>
      jsonResponse({ imported: 2, updated: 0, skipped: 0 }),
    );

    // Dry run works even without SYNDIK8_URL / SYNDIK8_API_KEY
    let out = '';
    let err = '';
    const dryCode = await runCli(['subscribers', 'import', 'subs.csv', '--dry-run', '--json'], {
      cwd: dir,
      env: {},
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
      fetchImpl,
    });

    expect(dryCode).toBe(0);
    expect(err).toBe('');
    expect(fetchImpl).not.toHaveBeenCalled();
    const parsedDry = JSON.parse(out) as {
      dryRun: boolean;
      count: number;
      byStatus: Record<string, number>;
    };
    expect(parsedDry.dryRun).toBe(true);
    expect(parsedDry.count).toBe(2);
    expect(parsedDry.byStatus).toEqual({ active: 1, unsubscribed: 1 });

    // Live import posts parsed rows
    out = '';
    const liveCode = await runCli(
      ['subscribers', 'import', 'subs.csv', '--url', 'https://mail.example.com', '--api-key', 'k'],
      {
        cwd: dir,
        env: {},
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        },
        fetchImpl,
      },
    );
    expect(liveCode).toBe(0);
    expect(out).toContain('imported=2');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const init = fetchImpl.mock.calls[0]?.[1];
    const body = JSON.parse(String(init?.body)) as { subscribers: Array<{ email: string }> };
    expect(body.subscribers.map((s) => s.email)).toEqual(['ada@example.com', 'gone@example.com']);
  });

  it('handles subscribers add, list, export (--out), and suppress', async () => {
    const dir = await makeTempDir();
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];

    const fetchImpl: FetchLike = vi.fn(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      requests.push({
        url,
        method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });

      if (url.includes('/api/subscribers/export?format=csv')) {
        return textResponse('email,status\nada@example.com,active\n', 200, 'text/csv');
      }
      if (url.includes('/api/subscribers/sub_123') && method === 'PATCH') {
        return jsonResponse({ subscriber: { ...SAMPLE_SUBSCRIBER, status: 'complained' } });
      }
      if (url.endsWith('/api/subscribers') && method === 'POST') {
        return jsonResponse({ subscriber: SAMPLE_SUBSCRIBER }, 201);
      }
      return jsonResponse({ subscribers: [SAMPLE_SUBSCRIBER] });
    });

    const baseEnv = { SYNDIK8_URL: 'https://mail.example.com', SYNDIK8_API_KEY: 'tok' };

    let out = '';
    let err = '';
    expect(
      await runCli(
        [
          'subscribers',
          'add',
          'ada@example.com',
          '--status',
          'pending',
          '--tag',
          'engineering',
          '--tag',
          'writing',
          '--field',
          'first_name=Ada',
          '--source',
          'cli-test',
          '--send-confirmation',
        ],
        {
          cwd: dir,
          env: baseEnv,
          stdout: (s) => {
            out += s;
          },
          stderr: (s) => {
            err += s;
          },
          fetchImpl,
        },
      ),
    ).toBe(0);
    expect(err).toBe('');
    expect(requests[0]?.body).toEqual({
      email: 'ada@example.com',
      status: 'pending',
      tags: ['engineering', 'writing'],
      metadata: { first_name: 'Ada' },
      source: 'cli-test',
      sendConfirmation: true,
    });

    // Export to file
    out = '';
    expect(
      await runCli(['subscribers', 'export', '--format', 'csv', '--out', 'exported.csv'], {
        cwd: dir,
        env: baseEnv,
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        },
        fetchImpl,
      }),
    ).toBe(0);
    expect(await readFile(path.join(dir, 'exported.csv'), 'utf8')).toBe(
      'email,status\nada@example.com,active\n',
    );

    // Suppress by email (lookup -> patch)
    out = '';
    expect(
      await runCli(['subscribers', 'suppress', 'ADA@example.com', '--reason', 'complained'], {
        cwd: dir,
        env: baseEnv,
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        },
        fetchImpl,
      }),
    ).toBe(0);
    expect(out).toContain('Suppressed ada@example.com');
    expect(requests.at(-1)).toEqual({
      url: 'https://mail.example.com/api/subscribers/sub_123',
      method: 'PATCH',
      body: { status: 'complained' },
    });
  });

  it('parses Markdown frontmatter and dispatches sends create + lifecycle commands', async () => {
    const dir = await makeTempDir();
    const postPath = path.join(dir, 'post.md');
    await writeFile(
      postPath,
      [
        '---',
        'title: "Notes on D1: Outbox Pattern"',
        'url: https://joeparavisini.com/writing/d1-outbox',
        'render_mode: excerpt',
        'tags:',
        '  - engineering',
        '  - cloudflare',
        '---',
        '',
        '# Heading',
        '',
        'Body paragraph here.',
      ].join('\n'),
    );

    const parsed = parseMarkdownFrontmatter(await readFile(postPath, 'utf8'));
    expect(parsed.frontmatter).toEqual({
      title: 'Notes on D1: Outbox Pattern',
      canonicalUrl: 'https://joeparavisini.com/writing/d1-outbox',
      renderMode: 'excerpt',
      tags: ['engineering', 'cloudflare'],
    });
    expect(parsed.body).toBe('# Heading\n\nBody paragraph here.');

    const bodies: unknown[] = [];
    const fetchImpl: FetchLike = vi.fn(async (input, init) => {
      const url = String(input);
      if (typeof init?.body === 'string') {
        bodies.push(JSON.parse(init.body));
      }
      if (url.endsWith('/api/sends') && init?.method === 'POST') {
        return jsonResponse({ send: SAMPLE_SEND }, 201);
      }
      if (url.endsWith('/api/sends/send_abc/test')) {
        return jsonResponse({ ok: true, to: 'me@example.com' });
      }
      if (url.endsWith('/api/sends/send_abc/approve')) {
        return jsonResponse({ ok: true, enqueued: 42 });
      }
      if (url.endsWith('/api/sends/send_abc/cancel')) {
        return jsonResponse({ ok: true });
      }
      if (url.endsWith('/api/sends/send_abc/retry')) {
        return jsonResponse({ ok: true, retried: 2 });
      }
      if (url.endsWith('/api/sends/send_abc')) {
        return jsonResponse({
          send: SAMPLE_SEND,
          counts: { pending: 1, sending: 0, sent: 10, failed: 0, skipped: 0 },
        });
      }
      return jsonResponse({ sends: [SAMPLE_SEND] });
    });

    const env = { SYNDIK8_URL: 'https://mail.example.com', SYNDIK8_API_KEY: 'tok' };
    let out = '';
    let err = '';

    // Create using frontmatter defaults
    expect(
      await runCli(['sends', 'create', 'post.md'], {
        cwd: dir,
        env,
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        },
        fetchImpl,
      }),
    ).toBe(0);
    expect(err).toBe('');
    expect(bodies[0]).toEqual({
      subject: 'Notes on D1: Outbox Pattern',
      markdown: '# Heading\n\nBody paragraph here.',
      mode: 'draft',
      targetTags: ['engineering', 'cloudflare'],
      canonicalUrl: 'https://joeparavisini.com/writing/d1-outbox',
      renderMode: 'excerpt',
    });

    // Create with CLI flag overrides (--schedule, --subject, --tag, --render-mode)
    expect(
      await runCli(
        [
          'sends',
          'create',
          'post.md',
          '--subject',
          'Override Subject',
          '--schedule',
          '2026-06-01T15:00:00Z',
          '--tag',
          'vip',
          '--canonical-url',
          'https://override.example.com/post',
          '--render-mode',
          'full',
        ],
        {
          cwd: dir,
          env,
          stdout: () => {},
          stderr: (s) => {
            err += s;
          },
          fetchImpl,
        },
      ),
    ).toBe(0);
    expect(bodies[1]).toEqual({
      subject: 'Override Subject',
      markdown: '# Heading\n\nBody paragraph here.',
      mode: 'schedule',
      scheduledFor: '2026-06-01T15:00:00Z',
      targetTags: ['vip'],
      canonicalUrl: 'https://override.example.com/post',
      renderMode: 'full',
    });

    // Mutually exclusive mode flags fail
    err = '';
    expect(
      await runCli(['sends', 'create', 'post.md', '--draft', '--send'], {
        cwd: dir,
        env,
        stdout: () => {},
        stderr: (s) => {
          err += s;
        },
        fetchImpl,
      }),
    ).toBe(1);
    expect(err).toContain('mutually exclusive');

    // Lifecycle commands
    out = '';
    expect(
      await runCli(['sends', 'test', 'send_abc', '--to', 'me@example.com'], {
        cwd: dir,
        env,
        stdout: (s) => {
          out += s;
        },
        stderr: () => {},
        fetchImpl,
      }),
    ).toBe(0);
    expect(out).toContain('me@example.com');

    out = '';
    expect(
      await runCli(['sends', 'approve', 'send_abc'], {
        cwd: dir,
        env,
        stdout: (s) => {
          out += s;
        },
        stderr: () => {},
        fetchImpl,
      }),
    ).toBe(0);
    expect(out).toContain('42 enqueued');

    expect(
      await runCli(['sends', 'cancel', 'send_abc'], {
        cwd: dir,
        env,
        stdout: () => {},
        stderr: () => {},
        fetchImpl,
      }),
    ).toBe(0);

    out = '';
    expect(
      await runCli(['sends', 'retry', 'send_abc'], {
        cwd: dir,
        env,
        stdout: (s) => {
          out += s;
        },
        stderr: () => {},
        fetchImpl,
      }),
    ).toBe(0);
    expect(out).toContain('2 re-queued');

    out = '';
    expect(
      await runCli(['sends', 'status', 'send_abc'], {
        cwd: dir,
        env,
        stdout: (s) => {
          out += s;
        },
        stderr: () => {},
        fetchImpl,
      }),
    ).toBe(0);
    expect(out).toContain('Deliveries: pending=1, sending=0, sent=10, failed=0, skipped=0');
  });

  it('dispatches feeds list, seed, and poll commands', async () => {
    const fetchImpl: FetchLike = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/feeds')) {
        return jsonResponse({
          feeds: [
            {
              id: 'writing',
              url: 'https://joeparavisini.com/writing/rss.xml',
              mode: 'draft',
              seededAt: '2026-01-01T00:00:00.000Z',
              lastPolledAt: '2026-01-02T00:00:00.000Z',
            },
          ],
        });
      }
      if (url.endsWith('/api/feeds/writing/seed')) {
        return jsonResponse({ ok: true, feedId: 'writing', seeded: 12 });
      }
      if (url.endsWith('/api/feeds/poll')) {
        return jsonResponse({
          ok: true,
          results: [{ feedId: 'writing', discovered: 2, queued: 1, seeded: 0, skipped: 1 }],
        });
      }
      return jsonResponse({ error: 'Not found' }, 404);
    });

    const env = { SYNDIK8_URL: 'https://mail.example.com', SYNDIK8_API_KEY: 'tok' };
    let out = '';

    expect(
      await runCli(['feeds', 'list'], {
        env,
        stdout: (s) => {
          out += s;
        },
        stderr: () => {},
        fetchImpl,
      }),
    ).toBe(0);
    expect(out).toContain('writing');

    out = '';
    expect(
      await runCli(['feeds', 'seed', 'writing'], {
        env,
        stdout: (s) => {
          out += s;
        },
        stderr: () => {},
        fetchImpl,
      }),
    ).toBe(0);
    expect(out).toContain('12 item(s) marked as seeded');

    out = '';
    expect(
      await runCli(['feeds', 'poll', 'writing'], {
        env,
        stdout: (s) => {
          out += s;
        },
        stderr: () => {},
        fetchImpl,
      }),
    ).toBe(0);
    expect(out).toContain('writing: discovered=2, queued=1, seeded=0, skipped=1');

    // Poll without feed-id polls all feeds
    expect(
      await runCli(['feeds', 'poll'], { env, stdout: () => {}, stderr: () => {}, fetchImpl }),
    ).toBe(0);
  });
});
