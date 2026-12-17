import type { ChannelAdapter } from './channels/interface.js';
import type { EmailProvider } from './transports/interface.js';
import type { EmailShellContext, RenderMode } from './types.js';

export interface FeedConfig {
  id: string;
  url: string;
  mode: 'draft' | 'auto';
  graceWindowMinutes?: number;
  renderMode?: RenderMode;
  pollIntervalMinutes?: number;
  seedOnFirstPoll?: boolean;
  targetTags?: string[];
  includeCategories?: string[];
  excludeCategories?: string[];
}

export interface Syndik8Config {
  publication: {
    name: string;
    siteUrl: string;
    publicBaseUrl: string;
    basePath?: string;
    fromName: string;
    fromEmail: string;
    replyTo?: string;
    ownerEmail: string;
  };
  transport: {
    provider: EmailProvider;
    batchSize?: number;
    maxRetries?: number;
    softBounceThreshold?: number;
  };
  subscribe?: {
    requireTurnstile?: boolean;
    honeypotField?: string;
    confirmationCooldownMinutes?: number;
    unconfirmedTtlDays?: number;
    allowedCustomFields?: string[];
    maxCustomFieldLength?: number;
    redirects?: {
      pending?: string;
      confirmed?: string;
      alreadySubscribed?: string;
      unsubscribed?: string;
      error?: string;
    };
  };
  welcomeEmail?: {
    enabled: boolean;
    subject: string;
    markdown: string;
  };
  template?: {
    accentColor?: string;
    headerHtml?: string;
    footerHtml?: string;
    physicalAddress?: string;
    customShell?: (ctx: EmailShellContext) => string;
  };
  feeds?: FeedConfig[];
  channels?: ChannelAdapter[];
}

export interface Syndik8Env {
  DB: D1Database;
  ADMIN_API_KEY: string;
  SIGNING_SECRET: string;
  TURNSTILE_SECRET_KEY?: string;
  RESEND_API_KEY?: string;
  RESEND_WEBHOOK_SECRET?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  SES_REGION?: string;
  SES_CONFIGURATION_SET?: string;
  SES_SNS_TOPIC_ARN?: string;
}

export function defineConfig(config: Syndik8Config): Syndik8Config {
  return config;
}

export function normalizeBasePath(basePath?: string): string {
  if (!basePath || basePath === '/') {
    return '';
  }
  const withLeading = basePath.startsWith('/') ? basePath : `/${basePath}`;
  return withLeading.endsWith('/') ? withLeading.slice(0, -1) : withLeading;
}

export function validateConfig(config: Syndik8Config): void {
  if (!config.publication.name.trim()) {
    throw new Error('syndik8 config: publication.name is required');
  }
  if (!config.publication.siteUrl.trim()) {
    throw new Error('syndik8 config: publication.siteUrl is required');
  }
  if (!config.publication.publicBaseUrl.trim()) {
    throw new Error('syndik8 config: publication.publicBaseUrl is required');
  }
  if (!config.publication.fromEmail.trim()) {
    throw new Error('syndik8 config: publication.fromEmail is required');
  }
  if (!config.publication.ownerEmail.trim()) {
    throw new Error('syndik8 config: publication.ownerEmail is required');
  }
  const seenFeedIds = new Set<string>();
  for (const feed of config.feeds ?? []) {
    if (!feed.id.trim()) {
      throw new Error('syndik8 config: every feed must have a non-empty id');
    }
    if (seenFeedIds.has(feed.id)) {
      throw new Error(`syndik8 config: duplicate feed id "${feed.id}"`);
    }
    seenFeedIds.add(feed.id);
  }
}
