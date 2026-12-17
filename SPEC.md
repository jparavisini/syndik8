# syndik8 — Architecture & v1 Specification

> Open-source headless email newsletter and blog syndication plumbing for personal sites.

`syndik8` replaces the core infrastructure of Buttondown — unstyled HTML subscription forms, double opt-in, RFC 8058 one-click unsubscribe, bounce/complaint suppression, custom-domain sending, and RSS/Markdown-to-email post delivery — as a zero-framework, self-hosted Cloudflare Worker + D1 package.

First production consumer: **joeparavisini.com** (Astro 7 on Cloudflare Workers Static Assets, RSS feed at `/writing/rss.xml`).

---

## 1. Scope & Guiding Principles

### In Scope (v1)
- **Email-first newsletter plumbing** with a clean `ChannelAdapter` seam so POSSE syndication channels (Bluesky, Mastodon, LinkedIn, etc.) can be added in v2 without rewriting ingestion, approval, or storage.
- **Standalone Cloudflare Worker + D1**, deployable on either a dedicated subdomain (`mail.example.com/*`) or a path prefix (`example.com/newsletter/*`) via configurable `basePath`.
- **Workers Free Tier compatible** end-to-end (D1-backed delivery outbox drained in safe batches by Cron Triggers; no paid-only Queues, Workflows, or Durable Objects required).
- **Publishable package + CLI monorepo** so consumers keep a tiny config-only deploy repo (`syndik8.config.ts` + `wrangler.jsonc`) and upgrade `syndik8` via package updates instead of maintaining a forked repo.
- **Zero-framework minimal Worker runtime**: raw Web Fetch router, raw parameterized D1 SQL with versioned migrations, WebCrypto signing/verification — minimal bundle size and sub-10ms CPU headroom.
- **Pluggable `EmailTransport`** shipping with **Resend** and **Amazon SES** (REST API v2 + SigV4 + SNS webhooks) in v1.
- **Dual content ingestion**: scheduled RSS/Atom polling (deduped by GUID, safely seeded on first run, with category/tag include/exclude filters) AND authenticated API/CLI Markdown push.
- **Configurable send trigger per feed**: `draft` (owner preview email with signed approve/cancel links or CLI approval) OR `auto` with a configurable grace window that re-fetches the feed right before sending.
- **Minimal typography-first rendering**: configurable `full` post or `excerpt` + link, rendered as multipart `text/html` + `text/plain`, with optional custom HTML shell.
- **Single publication per deployment** with subscriber tags, source tracking, and custom subscriber fields (e.g., `first_name`).
- **Mandatory double opt-in**, optional automated welcome email on confirmation, **Cloudflare Turnstile required by default** on `/subscribe`, plus honeypot and per-email confirmation cooldown.
- **Deliverability & privacy**: RFC 8058 `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, scanner-safe `GET /unsubscribe` confirmation page, automatic hard-bounce/complaint/repeated-soft-bounce suppression. Zero built-in tracking pixels or link-wrapping; passive recording of `opened`/`clicked` events if the operator enables provider-side tracking in Resend or SES.
- **Headless operator workflow**: Bearer-authenticated REST Admin API + thin `syndik8` CLI (CSV import/export preserving suppression states, local Markdown push, test send, draft approve/cancel, feed seed/poll, status).

### Explicitly Out of Scope (v1)
- Web admin dashboard SPA (headless by design).
- Multi-tenant / multi-publication hosting in a single Worker deployment.
- Built-in open-tracking pixels or click-tracking redirect proxies.
- Public web archive / view-in-browser hosting for standalone emails (the user's blog is the archive).
- Social POSSE channel implementations (only the `ChannelAdapter` seam ships in v1; adapters land in v2).

---

## 2. Repository & Package Structure

`syndik8` is a `pnpm` monorepo producing two publishable packages and one starter template:

```text
syndik8/
├── SPEC.md
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── packages/
│   ├── core/                        # npm package: "syndik8"
│   │   ├── migrations/
│   │   │   └── 0001_initial.sql     # Versioned D1 SQL migrations
│   │   ├── src/
│   │   │   ├── index.ts             # Public exports: createWorker, defineConfig, types
│   │   │   ├── config.ts            # Syndik8Config types & runtime validation
│   │   │   ├── worker.ts            # Cloudflare Worker fetch() & scheduled() entrypoints
│   │   │   ├── router.ts            # Zero-dep Web Fetch router with basePath support
│   │   │   ├── crypto.ts            # WebCrypto HMAC tokens, constant-time compare, SigV4, Svix
│   │   │   ├── db/
│   │   │   │   ├── queries.ts       # Raw parameterized D1 queries
│   │   │   │   └── types.ts         # Row & domain types
│   │   │   ├── transports/
│   │   │   │   ├── interface.ts     # EmailTransport interface
│   │   │   │   ├── resend.ts        # Resend API + batch + Svix webhook verification
│   │   │   │   └── ses.ts           # Amazon SES v2 SigV4 REST + SNS webhook verification
│   │   │   ├── channels/
│   │   │   │   ├── interface.ts     # ChannelAdapter seam for v2 POSSE targets
│   │   │   │   └── email.ts         # EmailChannel backed by D1 outbox
│   │   │   ├── content/
│   │   │   │   ├── feed.ts          # RSS 2.0 & Atom parser + category filtering
│   │   │   │   ├── markdown.ts      # Markdown + frontmatter -> sanitized email HTML & plain text
│   │   │   │   └── render.ts        # Template interpolation, URL resolution, multipart builder
│   │   │   ├── handlers/
│   │   │   │   ├── public.ts        # /subscribe, /confirm, /unsubscribe
│   │   │   │   ├── owner.ts         # Signed owner approve/cancel links
│   │   │   │   ├── webhooks.ts      # /webhooks/resend, /webhooks/ses
│   │   │   │   └── admin.ts         # /api/* Bearer-authenticated Admin API
│   │   │   └── jobs/
│   │   │       ├── cron.ts          # Scheduled orchestrator
│   │   │       ├── poll-feeds.ts    # RSS/Atom discovery, seeding, grace-window promotion
│   │   │       ├── drain-outbox.ts  # Idempotent chunked delivery + retry backoff
│   │   │       └── prune.ts         # Expired unconfirmed subscriber cleanup
│   │   └── test/                    # Vitest + @cloudflare/vitest-pool-workers tests
│   └── cli/                         # npm package: "@syndik8/cli" (bin: syndik8)
│       └── src/
│           ├── index.ts             # CLI entrypoint
│           ├── client.ts            # Thin HTTP client for Worker Admin API
│           └── commands/            # subscribers, sends, feeds, migrate
└── templates/
    └── cloudflare-worker/           # Minimal consumer deployment template
        ├── package.json
        ├── wrangler.jsonc
        ├── syndik8.config.ts
        └── src/index.ts
```

### Consumer Ergonomics (e.g., `joeparavisini.com`)

A consumer deployment only needs three files:

```ts
// src/index.ts
import { createWorker } from 'syndik8';
import config from '../syndik8.config';

export default createWorker(config);
```

And `wrangler.jsonc` points D1 migrations straight at the installed package:

```jsonc
{
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "syndik8-joeparavisini",
      "database_id": "<your-d1-id>",
      "migrations_dir": "./node_modules/syndik8/migrations"
    }
  ]
}
```

---

## 3. Configuration & Secrets

### Typed Config (`syndik8.config.ts`)

All non-secret settings live in version-controlled TypeScript via `defineConfig(...)`:

```ts
export interface Syndik8Config {
  publication: {
    name: string;                    // e.g. "Joe Paravisini"
    siteUrl: string;                 // e.g. "https://joeparavisini.com"
    publicBaseUrl: string;           // e.g. "https://joeparavisini.com/newsletter"
    basePath?: string;               // e.g. "/newsletter" (default: "")
    fromName: string;                // e.g. "Joe Paravisini"
    fromEmail: string;               // e.g. "newsletter@joeparavisini.com"
    replyTo?: string;                // e.g. "joe@joeparavisini.com"
    ownerEmail: string;              // Receives draft previews & grace-window notices
  };

  transport: {
    provider: 'resend' | 'ses';
    batchSize?: number;              // Max emails drained per Cron tick (default: 50 for resend, 20 for ses)
    maxRetries?: number;             // Default: 5
    softBounceThreshold?: number;    // Consecutive soft bounces before suppression (default: 3)
  };

  subscribe?: {
    requireTurnstile?: boolean;      // Default: true (set false only for local dev/tests)
    honeypotField?: string;          // Default: "website"
    confirmationCooldownMinutes?: number; // Default: 60
    unconfirmedTtlDays?: number;     // Default: 7
    allowedCustomFields?: string[];  // e.g. ["first_name"] (default: ["first_name"])
    maxCustomFieldLength?: number;   // Default: 200
    redirects?: {
      pending?: string;              // After /subscribe (check your inbox)
      confirmed?: string;            // After /confirm
      alreadySubscribed?: string;
      unsubscribed?: string;         // After POST /unsubscribe
      error?: string;
    };
  };

  welcomeEmail?: {
    enabled: boolean;
    subject: string;
    markdown: string;                // Supports {{metadata.first_name | there}}
  };

  template?: {
    accentColor?: string;            // Default: "#111111"
    headerHtml?: string;
    footerHtml?: string;             // Appended above the mandatory unsubscribe/address footer
    physicalAddress?: string;        // Optional CAN-SPAM footer line
    customShell?: (ctx: EmailShellContext) => string;
  };

  feeds?: Array<{
    id: string;                      // Stable slug, e.g. "writing"
    url: string;                     // e.g. "https://joeparavisini.com/writing/rss.xml"
    mode: 'draft' | 'auto';          // Default: "draft"
    graceWindowMinutes?: number;     // Used in "auto" mode (default: 30)
    renderMode?: 'full' | 'excerpt'; // Default: "full" (falls back to excerpt if feed lacks full body)
    pollIntervalMinutes?: number;    // Default: 15
    seedOnFirstPoll?: boolean;       // Default: true (never blast historical posts on initial deploy)
    targetTags?: string[];           // Empty/omitted = all active subscribers
    includeCategories?: string[];    // Case-insensitive match; if set, item must match >= 1
    excludeCategories?: string[];    // Case-insensitive match; if any match, item is skipped
  }>;

  channels?: ChannelAdapter[];       // v2 POSSE extension point (EmailChannel is always active)
}
```

### Wrangler Secrets (Worker `Env`)

Credentials never enter Git; they are set via `wrangler secret put`:

| Secret / Binding | Required | Purpose |
|---|---|---|
| `DB` (D1 binding) | Always | Primary SQLite database |
| `ADMIN_API_KEY` | Always | Bearer token for `/api/*` and `syndik8` CLI |
| `SIGNING_SECRET` | Always | HMAC-SHA256 secret (≥32 bytes) for confirm, unsubscribe, and owner-action tokens |
| `TURNSTILE_SECRET_KEY` | When `requireTurnstile !== false` | Cloudflare Turnstile server-side verification |
| `RESEND_API_KEY` | When `provider === 'resend'` | Resend REST API key |
| `RESEND_WEBHOOK_SECRET` | When `provider === 'resend'` | Svix webhook signing secret (`whsec_...`) |
| `AWS_ACCESS_KEY_ID` | When `provider === 'ses'` | IAM credentials scoped to `ses:SendEmail` |
| `AWS_SECRET_ACCESS_KEY` | When `provider === 'ses'` | IAM secret for WebCrypto SigV4 |
| `SES_REGION` | When `provider === 'ses'` | AWS region (e.g. `us-east-1`) |
| `SES_CONFIGURATION_SET` | Optional (SES) | SES configuration set name for bounce/complaint SNS routing |
| `SES_SNS_TOPIC_ARN` | When `provider === 'ses'` | Expected SNS TopicArn to reject spoofed notifications |

---

## 4. D1 Database Schema (`migrations/0001_initial.sql`)

All timestamps are ISO-8601 UTC strings (`YYYY-MM-DDTHH:MM:SS.SSSZ`). JSON columns hold normalized arrays/objects.

### Tables

1. **`subscribers`**
   - `id TEXT PRIMARY KEY` (UUIDv4)
   - `email TEXT NOT NULL UNIQUE` (trimmed, lowercased)
   - `status TEXT NOT NULL CHECK (status IN ('pending','active','unsubscribed','bounced','complained'))`
   - `tags_json TEXT NOT NULL DEFAULT '[]'`
   - `metadata_json TEXT NOT NULL DEFAULT '{}'` (custom fields, e.g. `{"first_name":"Ada"}`)
   - `source TEXT` (e.g., `writing-footer`, `csv-import`, `api`)
   - `soft_bounce_count INTEGER NOT NULL DEFAULT 0`
   - `confirmation_sent_at TEXT`
   - `confirmed_at TEXT`
   - `unsubscribed_at TEXT`
   - `suppressed_at TEXT`
   - `created_at TEXT NOT NULL`
   - `updated_at TEXT NOT NULL`

2. **`feeds_state`**
   - `feed_id TEXT PRIMARY KEY`
   - `etag TEXT`
   - `last_modified TEXT`
   - `seeded_at TEXT`
   - `last_polled_at TEXT`
   - `last_error TEXT`

3. **`feed_items`**
   - `id TEXT PRIMARY KEY`
   - `feed_id TEXT NOT NULL`
   - `guid TEXT NOT NULL`
   - `url TEXT NOT NULL`
   - `title TEXT NOT NULL`
   - `published_at TEXT`
   - `status TEXT NOT NULL CHECK (status IN ('seeded','queued','skipped'))`
   - `send_id TEXT REFERENCES sends(id)`
   - `discovered_at TEXT NOT NULL`
   - `UNIQUE (feed_id, guid)`

4. **`sends`**
   - `id TEXT PRIMARY KEY`
   - `source_type TEXT NOT NULL CHECK (source_type IN ('rss','manual'))`
   - `feed_id TEXT`
   - `external_guid TEXT`
   - `canonical_url TEXT`
   - `subject TEXT NOT NULL`
   - `body_markdown TEXT`
   - `body_html TEXT NOT NULL`
   - `body_text TEXT NOT NULL`
   - `render_mode TEXT NOT NULL DEFAULT 'full' CHECK (render_mode IN ('full','excerpt'))`
   - `target_tags_json TEXT NOT NULL DEFAULT '[]'`
   - `status TEXT NOT NULL CHECK (status IN ('draft','scheduled','sending','sent','canceled','failed'))`
   - `scheduled_for TEXT`
   - `owner_notified_at TEXT`
   - `started_at TEXT`
   - `completed_at TEXT`
   - `created_at TEXT NOT NULL`
   - `updated_at TEXT NOT NULL`

5. **`deliveries`** (the transactional outbox)
   - `id TEXT PRIMARY KEY`
   - `send_id TEXT NOT NULL REFERENCES sends(id) ON DELETE CASCADE`
   - `subscriber_id TEXT NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE`
   - `channel TEXT NOT NULL DEFAULT 'email'`
   - `status TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','skipped'))`
   - `provider_message_id TEXT`
   - `attempt_count INTEGER NOT NULL DEFAULT 0`
   - `next_attempt_at TEXT NOT NULL`
   - `last_error TEXT`
   - `sent_at TEXT`
   - `created_at TEXT NOT NULL`
   - `updated_at TEXT NOT NULL`
   - `UNIQUE (send_id, subscriber_id, channel)`

6. **`webhook_events`**
   - `id TEXT PRIMARY KEY`
   - `provider TEXT NOT NULL CHECK (provider IN ('resend','ses'))`
   - `provider_event_id TEXT NOT NULL UNIQUE`
   - `event_type TEXT NOT NULL CHECK (event_type IN ('delivered','bounced_hard','bounced_soft','complained','opened','clicked'))`
   - `provider_message_id TEXT`
   - `subscriber_id TEXT REFERENCES subscribers(id)`
   - `send_id TEXT REFERENCES sends(id)`
   - `payload_json TEXT NOT NULL`
   - `received_at TEXT NOT NULL`

### Indexes
- `idx_subscribers_status` on `subscribers(status)`
- `idx_subscribers_pending_cleanup` on `subscribers(status, created_at)`
- `idx_sends_status_scheduled` on `sends(status, scheduled_for)`
- `idx_deliveries_outbox` on `deliveries(channel, status, next_attempt_at)`
- `idx_deliveries_send_status` on `deliveries(send_id, status)`
- `idx_deliveries_provider_msg` on `deliveries(provider_message_id)`
- `idx_webhook_events_send_type` on `webhook_events(send_id, event_type)`

---

## 5. Core Interfaces & Extension Seams

### `EmailTransport` (Provider Abstraction)

```ts
export interface OutboundEmail {
  idempotencyKey: string;            // Stable key: delivery.id or confirm/welcome key
  from: string;                      // "Name <addr@domain>"
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;  // List-Unsubscribe, List-Unsubscribe-Post, etc.
  tags?: Record<string, string>;     // e.g. { send_id, subscriber_id }
}

export interface SendResult {
  idempotencyKey: string;
  ok: boolean;
  providerMessageId?: string;
  retryable?: boolean;               // true for 429 / 5xx / network errors
  error?: string;
}

export interface NormalizedWebhookEvent {
  provider: 'resend' | 'ses';
  providerEventId: string;
  eventType: 'delivered' | 'bounced_hard' | 'bounced_soft' | 'complained' | 'opened' | 'clicked';
  providerMessageId?: string;
  recipientEmail?: string;
  rawPayload: unknown;
}

export interface EmailTransport {
  readonly provider: 'resend' | 'ses';
  sendSingle(email: OutboundEmail): Promise<SendResult>;
  sendBatch(emails: OutboundEmail[]): Promise<SendResult[]>;
  verifyAndParseWebhook(request: Request): Promise<
    | { kind: 'events'; events: NormalizedWebhookEvent[] }
    | { kind: 'confirm_subscription'; subscribeUrl: string }
    | { kind: 'ignore' }
  >;
}
```

- **Resend implementation**: uses `POST https://api.resend.com/emails` and `POST https://api.resend.com/emails/batch` (up to 100 emails per HTTP call, each supporting unique per-recipient `List-Unsubscribe` headers + `Idempotency-Key`). Webhook verification checks Svix HMAC-SHA256 signature and timestamp skew (±5 min).
- **Amazon SES implementation**: uses SES v2 REST API (`POST /v2/email/outbound-emails`) signed directly with WebCrypto AWS SigV4 (no AWS SDK dependency). `sendBatch` executes bounded concurrent `SendEmail` requests so every recipient receives a unique RFC 8058 `List-Unsubscribe` header while staying well within Workers Free subrequest limits. Webhook handler verifies SNS `TopicArn` and X.509 signature certificate (from `sns.<region>.amazonaws.com`), handles `SubscriptionConfirmation`, and maps SES Bounce (`Permanent` vs `Transient`), Complaint, Delivery, Open, and Click notifications.

### `ChannelAdapter` (v2 POSSE Seam)

```ts
export interface SyndicationItem {
  sendId: string;
  title: string;
  canonicalUrl?: string;
  markdown?: string;
  html: string;
  text: string;
  excerpt: string;
  tags: string[];
}

export interface ChannelAdapter {
  readonly id: string;               // e.g. "email", "bluesky", "mastodon"
  publish(item: SyndicationItem, ctx: ChannelContext): Promise<void>;
}
```

In v1, `EmailChannel` enqueues `deliveries` rows into D1 for the outbox drainer. In v2, additional channels (Bluesky, Mastodon, LinkedIn) register in `config.channels` and fire when a send transitions to `sending`.

---

## 6. HTTP Endpoints

All routes are mounted under `config.publication.basePath` (default `""`).

### Public Routes (Unauthenticated)

| Method | Path | Behavior |
|---|---|---|
| `POST` | `/subscribe` | Accepts `application/x-www-form-urlencoded` or `application/json`. Validates Turnstile token (unless disabled), checks honeypot, normalizes email/tags/custom fields. Enforces suppression rules (`bounced`/`complained` silently ignored; `active` never mutated unauthenticated) and confirmation cooldown. Sends double opt-in email. Returns JSON or `303` redirect (or minimal HTML fallback). |
| `GET` | `/confirm?token=...` | Verifies HMAC token (`action=confirm`, 7d TTL). Transitions `pending` → `active`, sets `confirmed_at`, optionally sends welcome email. Redirects to `redirects.confirmed` or renders clean built-in HTML page. |
| `GET` | `/unsubscribe?token=...` | **Read-only** (email-scanner safe). Verifies HMAC token (`action=unsubscribe`) and renders a minimal HTML confirmation form that POSTs to `/unsubscribe?token=...`. |
| `POST` | `/unsubscribe?token=...` | **RFC 8058 One-Click Unsubscribe** (`List-Unsubscribe-Post: List-Unsubscribe=One-Click`) and form submission target. Verifies HMAC token, marks subscriber `unsubscribed`, cancels pending outbox deliveries, returns `200 OK` (or `303` redirect for browser form submissions). |
| `GET` | `/health` | Returns `200 { ok: true }` (no secrets or PII). |

### Owner Action Routes (HMAC-Signed Links from Preview Emails)

| Method | Path | Behavior |
|---|---|---|
| `GET` | `/owner/sends/:id/approve?token=...` | Scanner-safe confirmation page showing subject & recipient count with a `POST` button to approve. |
| `POST` | `/owner/sends/:id/approve?token=...` | Verifies HMAC token (`action=owner_approve`, 7d TTL). Transitions `draft` → `sending` and enqueues outbox deliveries. |
| `GET` | `/owner/sends/:id/cancel?token=...` | Scanner-safe confirmation page with a `POST` button to cancel. |
| `POST` | `/owner/sends/:id/cancel?token=...` | Transitions `draft` or `scheduled` → `canceled`. |

### Webhook Routes (Provider-Signed)

| Method | Path | Behavior |
|---|---|---|
| `POST` | `/webhooks/resend` | Svix-verified Resend webhook handler (delivery, bounce, complaint, passive open/click). |
| `POST` | `/webhooks/ses` | SNS-verified Amazon SES notification handler (including subscription confirmation). |

### Admin API Routes (`Authorization: Bearer <ADMIN_API_KEY>`)

| Method | Path | Behavior |
|---|---|---|
| `GET` | `/api/subscribers` | Paginated list with filters (`status`, `tag`, `q` email search). |
| `POST` | `/api/subscribers` | Add/upsert subscriber directly (bypasses Turnstile; supports `status`, `tags`, `metadata`, `sendConfirmation`). |
| `PATCH` | `/api/subscribers/:id` | Update tags, custom metadata, or status (including manual suppress/unsuppress). |
| `DELETE` | `/api/subscribers/:id` | Hard-delete subscriber (GDPR erasure). |
| `POST` | `/api/subscribers/import` | Bulk JSON/CSV import preserving statuses (`active`, `unsubscribed`, `bounced`, `complained`), tags, metadata, and `created_at` without sending confirmation emails. |
| `GET` | `/api/subscribers/export` | Streams full subscriber dataset as CSV or JSON. |
| `GET` | `/api/sends` | List sends with aggregate delivery/bounce/complaint/(passive open/click) counts. |
| `POST` | `/api/sends` | Create a send from Markdown/HTML (`mode: 'draft' | 'send' | 'schedule'`). |
| `GET` | `/api/sends/:id` | Send details, rendered preview, and per-status delivery breakdown. |
| `POST` | `/api/sends/:id/test` | Send a preview email to `ownerEmail` (or specified address). |
| `POST` | `/api/sends/:id/approve` | Approve a `draft` send (transitions to `sending` and enqueues outbox). |
| `POST` | `/api/sends/:id/cancel` | Cancel a `draft` or `scheduled` send. |
| `POST` | `/api/sends/:id/retry` | Re-queue `failed` deliveries for a send. |
| `GET` | `/api/feeds` | List configured feeds and last poll / seeded state. |
| `POST` | `/api/feeds/poll` | Trigger immediate RSS/Atom poll (optional `feedId`). |
| `POST` | `/api/feeds/:feedId/seed` | Fetch feed and mark all current items as `seeded` without emailing. |

---

## 7. Operator CLI (`@syndik8/cli`)

Configured via environment variables (`SYNDIK8_URL`, `SYNDIK8_API_KEY`) or `.syndik8rc` / flags:

```text
syndik8 subscribers list [--status active] [--tag engineering]
syndik8 subscribers add <email> [--status active] [--tag ...] [--field key=value]
syndik8 subscribers import <file.csv> [--dry-run]
syndik8 subscribers export [--format csv|json] [--out subscribers.csv]
syndik8 subscribers suppress <email> [--reason bounced|complained|unsubscribed]

syndik8 sends list
syndik8 sends create <post.md> [--subject "..."] [--draft|--send|--schedule <iso>] [--tag ...] [--canonical-url <url>]
syndik8 sends test <send-id> [--to email]
syndik8 sends approve <send-id>
syndik8 sends cancel <send-id>
syndik8 sends status <send-id>

syndik8 feeds list
syndik8 feeds seed [feed-id]
syndik8 feeds poll [feed-id]
```

---

## 8. Content Rendering, Security & Deliverability Details

### Email Rendering
- **Markdown**: parsed with frontmatter extraction (`title`, `description`, `url`, `tags`), converted to clean email-safe HTML (sanitizing `<script>`, `<iframe>`, event handlers, unsafe `javascript:` URLs).
- **RSS/Atom HTML**: extracts `<content:encoded>` (RSS) or `<content>` (Atom) when `renderMode === 'full'`, falling back to `<description>` / `<summary>` + "Read on site" link when full body is absent or `renderMode === 'excerpt'`.
- **Relative URLs**: all relative `href` and `src` values are rewritten against `publication.siteUrl`.
- **Plain Text**: deterministic `text/plain` generated alongside `text/html` (preserving link URLs inline, headings, lists, and code blocks) for deliverability and text-only clients.
- **Template Interpolation**: supports `{{metadata.first_name | fallback}}`, `{{unsubscribe_url}}`, and `{{canonical_url}}` with HTML-escaping in HTML templates and raw text in plain text.
- **Headers**: every campaign & welcome email sets:
  - `List-Unsubscribe: <<publicBaseUrl>/unsubscribe?token=...>`
  - `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
  - `Precedence: bulk` (for campaign broadcasts, not transactional double opt-in confirmations)

### Anti-Abuse & Token Security
- **Turnstile**: verified server-side via `https://challenges.cloudflare.com/turnstile/v0/siteverify` using `TURNSTILE_SECRET_KEY` and client IP (`CF-Connecting-IP`).
- **HMAC Tokens**: base64url-encoded compact payload (`v1.<payload_b64>.<sig_b64>`) signed with WebCrypto HMAC-SHA256 (`SIGNING_SECRET`) and verified with constant-time byte comparison.
  - `confirm` tokens expire in 7 days.
  - `owner_approve` / `owner_cancel` tokens expire in 7 days and are scoped to `send_id`.
  - `unsubscribe` tokens do not expire (so old emails remain unsubscribable indefinitely, per RFC 8058 best practice).
- **Suppression Integrity**:
  - `complained` and `bounced` subscribers are never emailed again by public signup, CSV import (if already suppressed), or outbox draining.
  - Before each outbox send attempt, the drainer checks the subscriber's current status (`active`), preventing race conditions if a user unsubscribes or bounces mid-campaign.

### Cron Execution Budget (Workers Free Tier)
- Recommended Wrangler Cron schedule: `*/5 * * * *` (every 5 minutes; or `* * * * *` for faster draining).
- Each Cron tick executes in strict order:
  1. `pollFeeds()` (only fetches feeds whose `pollIntervalMinutes` has elapsed).
  2. `promoteScheduledSends()` (for `auto` RSS sends past `scheduled_for`, re-fetches the feed to capture last-minute edits, refreshes rendered body, and enqueues `deliveries`).
  3. `drainOutbox()` (claims up to `batchSize` pending rows via conditional status update, sends through `EmailTransport`, records `provider_message_id` or schedules exponential backoff `2^attempt * 5 min`, marks `sends` complete when 0 pending/sending rows remain).
  4. `pruneExpiredPending()` (at most once per hour, deletes `pending` subscribers older than `unconfirmedTtlDays`).

---

## 9. Example Drop-In Subscribe Form (`joeparavisini.com`)

```html
<form action="https://joeparavisini.com/newsletter/subscribe" method="POST">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" required autocomplete="email" />

  <!-- Optional custom field (if enabled in allowedCustomFields) -->
  <input name="first_name" type="text" placeholder="First name (optional)" />

  <!-- Optional tags & source -->
  <input type="hidden" name="tags" value="writing" />
  <input type="hidden" name="source" value="writing-footer" />

  <!-- Honeypot -->
  <input type="text" name="website" tabindex="-1" autocomplete="off" hidden />

  <!-- Cloudflare Turnstile -->
  <div class="cf-turnstile" data-sitekey="YOUR_TURNSTILE_SITE_KEY"></div>
  <button type="submit">Subscribe</button>
</form>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
```

---

## 10. v1 Implementation Milestones

1. **Milestone 1 — Core Foundation & Public Plumbing**:
   - D1 schema (`0001_initial.sql`), config validation, raw Fetch router, WebCrypto HMAC tokens, Turnstile verification, `/subscribe`, `/confirm` (+ optional welcome email), `/unsubscribe` (RFC 8058 POST + scanner-safe GET).
2. **Milestone 2 — Transports & Suppression Webhooks**:
   - `ResendTransport` (single, batch, Svix webhooks) + `SesTransport` (SigV4 REST v2, SNS webhooks), hard/soft bounce & complaint suppression, passive open/click event recording.
3. **Milestone 3 — Content Pipeline & Outbox Drainer**:
   - RSS 2.0 / Atom parser with seeding & category filters, Markdown + HTML-to-email renderer & plain-text generator, `draft` vs `auto` + grace window + owner preview links, D1 outbox drainer with retry backoff & `ChannelAdapter` seam.
4. **Milestone 4 — Admin API, CLI & Consumer Template**:
   - `/api/*` Admin endpoints, `@syndik8/cli` commands, `templates/cloudflare-worker`, end-to-end Vitest suite on `@cloudflare/vitest-pool-workers`, and live deployment for `joeparavisini.com`.
