#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { type FetchLike, Syndik8Client } from './client.js';
import { runFeedsCommand } from './commands/feeds.js';
import { runSendsCommand } from './commands/sends.js';
import { runSubscribersCommand } from './commands/subscribers.js';

export { Syndik8Client, Syndik8ApiError } from './client.js';
export * from './csv.js';
export { parseMarkdownFrontmatter } from './commands/sends.js';

export interface CliRuntimeDeps {
  env?: Record<string, string | undefined>;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  fetchImpl?: FetchLike;
}

interface GlobalOptions {
  url?: string;
  apiKey?: string;
  json: boolean;
  rest: string[];
}

interface RcConfig {
  url?: string;
  apiKey?: string;
}

const USAGE = `syndik8 — Headless newsletter & blog syndication CLI

Usage:
  syndik8 health
  syndik8 subscribers <list|add|import|export|suppress> [options]
  syndik8 sends <list|create|test|approve|cancel|retry|status> [options]
  syndik8 feeds <list|seed|poll> [options]

Global Options:
  --url <url>        Worker base URL (overrides SYNDIK8_URL)
  --api-key <key>    Admin Bearer token (overrides SYNDIK8_API_KEY)
  --json             Output machine-readable JSON
  -h, --help         Show help

Environment / .syndik8rc:
  SYNDIK8_URL        Base URL of your deployed syndik8 Worker (e.g. https://joeparavisini.com/newsletter)
  SYNDIK8_API_KEY    ADMIN_API_KEY Bearer secret
`;

function extractGlobalOptions(argv: string[]): GlobalOptions {
  let url: string | undefined;
  let apiKey: string | undefined;
  let json = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }

    if (arg === '--') {
      rest.push(...argv.slice(i));
      break;
    }

    if (arg === '--json') {
      json = true;
      continue;
    }

    if (arg === '--url') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--') || next === '-h') {
        throw new Error('Option "--url" requires a value');
      }
      url = next;
      i += 1;
      continue;
    }

    if (arg.startsWith('--url=')) {
      const val = arg.slice('--url='.length);
      if (!val) {
        throw new Error('Option "--url" requires a value');
      }
      url = val;
      continue;
    }

    if (arg === '--api-key') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--') || next === '-h') {
        throw new Error('Option "--api-key" requires a value');
      }
      apiKey = next;
      i += 1;
      continue;
    }

    if (arg.startsWith('--api-key=')) {
      const val = arg.slice('--api-key='.length);
      if (!val) {
        throw new Error('Option "--api-key" requires a value');
      }
      apiKey = val;
      continue;
    }

    rest.push(arg);
  }

  return { url, apiKey, json, rest };
}

async function loadRcConfig(cwd: string): Promise<RcConfig> {
  const rcPath = path.join(cwd, '.syndik8rc');
  let raw: string;
  try {
    raw = await readFile(rcPath, 'utf8');
  } catch {
    return {};
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      return {
        url: typeof parsed.url === 'string' ? parsed.url : undefined,
        apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : undefined,
      };
    } catch {
      return {};
    }
  }

  const config: RcConfig = {};
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) {
      continue;
    }
    const eq = clean.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = clean.slice(0, eq).trim();
    const val = clean
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    if (key === 'SYNDIK8_URL' || key === 'url') {
      config.url = val;
    } else if (key === 'SYNDIK8_API_KEY' || key === 'apiKey') {
      config.apiKey = val;
    }
  }
  return config;
}

export async function runCli(argv: string[], deps: CliRuntimeDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));

  try {
    const { url: flagUrl, apiKey: flagApiKey, json, rest } = extractGlobalOptions(argv);
    const [command, ...subArgs] = rest;

    if (!command || command === '--help' || command === '-h') {
      stdout(USAGE);
      return 0;
    }

    const rc = await loadRcConfig(cwd);
    const resolvedUrl = flagUrl ?? env.SYNDIK8_URL ?? rc.url;
    const resolvedApiKey = flagApiKey ?? env.SYNDIK8_API_KEY ?? rc.apiKey ?? '';

    const getClient = (options?: { requireApiKey?: boolean }): Syndik8Client => {
      if (!resolvedUrl) {
        throw new Error('SYNDIK8_URL environment variable or --url flag is required');
      }
      if (options?.requireApiKey && !resolvedApiKey) {
        throw new Error('SYNDIK8_API_KEY environment variable or --api-key flag is required');
      }
      return new Syndik8Client({
        baseUrl: resolvedUrl,
        apiKey: resolvedApiKey,
        fetchImpl: deps.fetchImpl,
      });
    };

    const ctx = { getClient, json, cwd, stdout, stderr };

    switch (command) {
      case 'health': {
        if (subArgs.includes('--help') || subArgs.includes('-h')) {
          stdout('Usage: syndik8 health [--url <url>] [--json]\n');
          return 0;
        }
        const client = getClient({ requireApiKey: false });
        const result = await client.health();
        if (json) {
          stdout(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          stdout(
            `${result.ok ? 'OK' : 'UNHEALTHY'}${result.service ? ` (${result.service})` : ''}\n`,
          );
        }
        return 0;
      }

      case 'subscribers':
        await runSubscribersCommand(subArgs, ctx);
        return 0;

      case 'sends':
        await runSendsCommand(subArgs, ctx);
        return 0;

      case 'feeds':
        await runFeedsCommand(subArgs, ctx);
        return 0;

      default:
        throw new Error(`Unknown command "${command}". Run "syndik8 --help" for usage.`);
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${message}\n`);
    return 1;
  }
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) {
      process.exitCode = code;
    }
  });
}
