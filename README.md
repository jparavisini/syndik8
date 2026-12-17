# syndik8

Open-source headless email newsletter and blog syndication plumbing for personal sites, built for Cloudflare Workers + D1.

`syndik8` replaces hosted newsletter infrastructure (Buttondown-style unstyled forms, double opt-in, RFC 8058 one-click unsubscribe, bounce/complaint suppression, and RSS/Markdown-to-email delivery) with a zero-framework, zero-runtime-dependency Worker package and thin operator CLI.

## Features

- **Cloudflare Workers + D1 Free Tier native**: D1-backed transactional delivery outbox drained in safe batches by Cron Triggers (`*/5 * * * *`); no Queues, Workflows, or Durable Objects required.
- **Zero-framework, zero-runtime-dependency core & CLI**: Raw Web Fetch router, parameterized D1 SQL with versioned migrations, and pure WebCrypto HMAC/SigV4/Svix/RSA verification.
- **Flexible routing via `basePath`**: Deploy on a dedicated subdomain (`mail.example.com/*`, `basePath: ''`) or mount under a path prefix on your existing Cloudflare site (`example.com/newsletter/*`, `basePath: '/newsletter'`).
- **Pluggable `EmailTransport`**: Ships with **Resend** (single + batch API + Svix webhooks) and **Amazon SES** (REST API v2 signed directly with WebCrypto AWS SigV4 + SNS X.509 webhook verification).
- **Mandatory double opt-in & anti-abuse**: Cloudflare Turnstile required by default on `POST /subscribe`, honeypot field (`website`), per-email confirmation cooldown, optional automated welcome email, and expired unconfirmed subscriber pruning.
- **Deliverability & privacy**: RFC 8058 `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, scanner-safe read-only `GET /unsubscribe` and owner-action confirmation pages, automatic hard-bounce/complaint/repeated-soft-bounce suppression, and zero built-in tracking pixels or link wrapping (passive recording of provider-side `opened`/`clicked` webhooks only).
- **Dual content ingestion**: Scheduled RSS 2.0 / Atom polling (deduped by GUID, safe `seedOnFirstPoll`, category include/exclude filters, `draft` preview emails with signed approve/cancel links OR `auto` with grace-window re-fetch) plus authenticated Markdown + frontmatter CLI/API push.
- **Minimal typography-first rendering**: Configurable `full` or `excerpt` rendering, HTML sanitization, relative URL rewriting against `siteUrl`, deterministic multipart `text/html` + `text/plain`, template interpolation (`{{metadata.first_name | there}}`), and optional `customShell`.
- **v2 POSSE seam**: Extensible `ChannelAdapter` interface alongside `EmailChannel` for adding social syndication targets later without rewriting ingestion or storage.

See [SPEC.md](./SPEC.md) for the complete architecture, D1 schema, and HTTP contracts.

---

## Quickstart

### 1. Start from the Worker template (or install packages)

Copy [`templates/cloudflare-worker`](./templates/cloudflare-worker) for a complete config-only deployment repo, or install both packages directly:

```bash
pnpm add syndik8
pnpm add -D @syndik8/cli wrangler @cloudflare/workers-types typescript
```

A minimal Worker entrypoint (`src/index.ts`) is four lines:

```ts
import { createWorker } from 'syndik8';
import config from '../syndik8.config.js';

export default createWorker(config);
```

### 2. Create D1 database and apply migrations

```bash
npx wrangler d1 create syndik8-newsletter
```

Copy the returned `database_id` into `wrangler.jsonc` and point `migrations_dir` at the installed `syndik8` package:

```jsonc
{
  "name": "syndik8-newsletter",
  "main": "src/index.ts",
  "compatibility_date": "2026-04-01",
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "syndik8-newsletter",
      "database_id": "<your-d1-database-id>",
      "migrations_dir": "./node_modules/syndik8/migrations"
    }
  ],
  "triggers": {
    "crons": ["*/5 * * * *"]
  }
}
```

Apply schema migrations locally and remotely:

```bash
npx wrangler d1 migrations apply DB --local
npx wrangler d1 migrations apply DB --remote
```

### 3. Set Wrangler secrets

Never commit secrets to Git. Set them via `wrangler secret put <NAME>` (or `.dev.vars` for local `wrangler dev`):

| Secret | Required | Purpose |
|---|---|---|
| `ADMIN_API_KEY` | Always | Bearer token for `/api/*` Admin API and `syndik8` CLI |
| `SIGNING_SECRET` | Always | Random ≥32-byte secret for WebCrypto HMAC-SHA256 confirm, unsubscribe, and owner-action tokens |
| `TURNSTILE_SECRET_KEY` | When `subscribe.requireTurnstile !== false` | Cloudflare Turnstile server-side verification secret |
| `RESEND_API_KEY` | When `transport.provider === 'resend'` | Resend REST API key |
| `RESEND_WEBHOOK_SECRET` | When `transport.provider === 'resend'` | Resend Svix webhook signing secret (`whsec_...`) |
| `AWS_ACCESS_KEY_ID` | When `transport.provider === 'ses'` | IAM access key scoped to `ses:SendEmail` |
| `AWS_SECRET_ACCESS_KEY` | When `transport.provider === 'ses'` | IAM secret key for WebCrypto SigV4 signing |
| `SES_REGION` | When `transport.provider === 'ses'` | AWS SES region (e.g. `us-east-1`) |
| `SES_SNS_TOPIC_ARN` | When `transport.provider === 'ses'` | Expected SNS Topic ARN (rejects spoofed notifications) |
| `SES_CONFIGURATION_SET` | Optional (SES) | SES configuration set name for bounce/complaint SNS routing |

Generate strong values for `ADMIN_API_KEY` and `SIGNING_SECRET`:

```bash
openssl rand -hex 32
```

### 4. Configure Turnstile and custom routing (`basePath`)

1. **Cloudflare Turnstile**: Create a Turnstile widget in the Cloudflare dashboard for your site hostname, place the site key in your HTML form (`data-sitekey`), and store the secret key in `TURNSTILE_SECRET_KEY`. Set `subscribe.requireTurnstile: false` only for local dev or tests.
2. **Routing on Cloudflare (Astro / Static Assets / custom domain)**:
   - **Path prefix** (e.g. `https://example.com/newsletter/*`): set `publication.publicBaseUrl: 'https://example.com/newsletter'` and `publication.basePath: '/newsletter'` in `syndik8.config.ts`, and add a Worker route `example.com/newsletter/*` in `wrangler.jsonc`. Keep any custom redirect pages (like `/thanks/confirmed`) outside `/newsletter/*` so your static site serves them, or omit `subscribe.redirects` to use syndik8's built-in HTML pages.
   - **Dedicated subdomain** (e.g. `https://mail.example.com/*`): set `publication.publicBaseUrl: 'https://mail.example.com'` and `publication.basePath: ''`, and attach `mail.example.com` as a Custom Domain or route on the Worker.

### 5. Deploy

```bash
npx wrangler deploy
```

Verify the deployment:

```bash
curl https://example.com/newsletter/health
# {"ok":true,"service":"syndik8"}
```

See [`templates/cloudflare-worker/README.md`](./templates/cloudflare-worker/README.md) for a complete step-by-step walkthrough using a personal Astro/Cloudflare site.

---

## Drop-In Subscribe Form

`POST <publicBaseUrl>/subscribe` accepts standard `application/x-www-form-urlencoded`, `multipart/form-data`, or `application/json` payloads:

```html
<form action="https://example.com/newsletter/subscribe" method="POST">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" required autocomplete="email" />

  <!-- Optional custom field (allowlisted via subscribe.allowedCustomFields) -->
  <input name="first_name" type="text" placeholder="First name (optional)" />

  <!-- Optional tags & source attribution -->
  <input type="hidden" name="tags" value="writing" />
  <input type="hidden" name="source" value="writing-footer" />

  <!-- Honeypot (must match subscribe.honeypotField, default "website") -->
  <input type="text" name="website" tabindex="-1" autocomplete="off" hidden />

  <!-- Cloudflare Turnstile -->
  <div class="cf-turnstile" data-sitekey="YOUR_TURNSTILE_SITE_KEY"></div>
  <button type="submit">Subscribe</button>
</form>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
```

---

## Webhook Setup

### Resend (`POST <publicBaseUrl>/webhooks/resend`)

1. In the Resend dashboard, create a webhook pointing to `https://example.com/newsletter/webhooks/resend`.
2. Subscribe to `email.delivered`, `email.bounced`, and `email.complained` (and optionally `email.opened` / `email.clicked` if you enable provider-side tracking).
3. Copy the signing secret (`whsec_...`) and set it with `npx wrangler secret put RESEND_WEBHOOK_SECRET`.
4. `syndik8` verifies Svix HMAC-SHA256 signatures with a ±5 minute replay window and deduplicates events by `provider_event_id`.

### Amazon SES (`POST <publicBaseUrl>/webhooks/ses`)

1. Create an SNS topic in your `SES_REGION` and attach it to an SES Configuration Set event destination for `Delivery`, `Bounce`, and `Complaint` (plus optional `Open` / `Click`).
2. Set `SES_SNS_TOPIC_ARN` (and optionally `SES_CONFIGURATION_SET`) via `wrangler secret put`.
3. Create an HTTPS subscription on that SNS topic pointing to `https://example.com/newsletter/webhooks/ses`.
4. `syndik8` verifies the SNS `TopicArn`, validates that `SigningCertURL` is an HTTPS `.pem` hosted on `sns.<region>.amazonaws.com`, verifies the RSA signature via WebCrypto, and automatically confirms `SubscriptionConfirmation` requests.

---

## CLI Quick Reference (`@syndik8/cli`)

Configure via environment variables (`SYNDIK8_URL`, `SYNDIK8_API_KEY`), a `.syndik8rc` file in the working directory (`{"url":"...","apiKey":"..."}` or `KEY=VALUE`), or per-command flags (`--url`, `--api-key`). Pass `--json` on any command for machine-readable output.

```bash
# Health check
syndik8 health

# Subscribers
syndik8 subscribers list [--status pending|active|unsubscribed|bounced|complained] [--tag <tag>] [--q <query>] [--limit <n>] [--offset <n>]
syndik8 subscribers add <email> [--status active|pending] [--tag <tag>] [--field key=value] [--source <source>] [--send-confirmation]
syndik8 subscribers import <file.csv> [--dry-run]
syndik8 subscribers export [--format csv|json] [--out <file>]
syndik8 subscribers suppress <email> [--reason bounced|complained|unsubscribed]

# Sends (Markdown posts support YAML frontmatter: title/subject, url/canonical_url, tags, render_mode)
syndik8 sends list [--status draft|scheduled|sending|sent|canceled|failed] [--limit <n>] [--offset <n>]
syndik8 sends create <post.md> [--subject "..."] [--draft|--send|--schedule <iso>] [--tag <tag>] [--canonical-url <url>] [--render-mode full|excerpt]
syndik8 sends test <send-id> [--to <email>]
syndik8 sends approve <send-id>
syndik8 sends cancel <send-id>
syndik8 sends retry <send-id>
syndik8 sends status <send-id>

# RSS / Atom Feeds
syndik8 feeds list
syndik8 feeds seed <feed-id>
syndik8 feeds poll [feed-id]
```

---

## Workspace Layout

- [`packages/core`](./packages/core) (`syndik8`) — Zero-framework Cloudflare Worker runtime (`createWorker`, `defineConfig`), D1 SQL migrations, Resend & Amazon SES transports, RSS/Markdown rendering, handlers, cron jobs, and `ChannelAdapter` seam.
- [`packages/cli`](./packages/cli) (`@syndik8/cli`) — Zero-dependency operator CLI (`syndik8`) and typed Admin API client (`Syndik8Client`) + RFC 4180 CSV parser/writer.
- [`templates/cloudflare-worker`](./templates/cloudflare-worker) — Minimal config-only consumer Worker template ready for `wrangler deploy`.

## Development

Requires Node.js >= 20 and Corepack (`pnpm@10.14.0`).

```bash
corepack pnpm install
corepack pnpm -r build
corepack pnpm -r typecheck
corepack pnpm -r test
```

## License

MIT — see [LICENSE](LICENSE).
