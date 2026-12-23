# syndik8 Cloudflare Worker Template

Minimal config-only Cloudflare Worker + D1 deployment template for running `syndik8` on a personal site.

This walkthrough uses a `joeparavisini.com`-style personal site (Cloudflare Workers Static Assets / Astro with an RSS feed at `/writing/rss.xml` and newsletter routes mounted at `/newsletter/*`) as a concrete example. Replace `joeparavisini.com` with your own domain throughout.

---

## 1. Copy the template and install dependencies

Copy this directory into your own deployment repository (or subdirectory of your site repo):

```bash
cp -r templates/cloudflare-worker my-newsletter-worker
cd my-newsletter-worker
```

If you copied this template outside the `syndik8` monorepo, replace `"workspace:*"` in `package.json` with the published npm versions (for example `"^0.1.0"` for `syndik8` and `@syndik8/cli`), then install:

```bash
pnpm install
```

---

## 2. Create the D1 database

```bash
npx wrangler d1 create syndik8-joeparavisini
```

Open `wrangler.jsonc` and fill in your Worker name, D1 `database_name`, `database_id`, and custom route:

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "syndik8-joeparavisini",
  "main": "src/index.ts",
  "compatibility_date": "2026-04-01",
  "routes": [
    {
      "pattern": "joeparavisini.com/newsletter/*",
      "zone_name": "joeparavisini.com"
    }
  ],
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "syndik8-joeparavisini",
      "database_id": "<paste-d1-database-id-here>",
      "migrations_dir": "./node_modules/syndik8/migrations"
    }
  ],
  "triggers": {
    "crons": ["*/5 * * * *"]
  }
}
```

> **Dedicated subdomain alternative**: If you prefer `https://mail.joeparavisini.com/*`, set `routes` to `mail.joeparavisini.com/*` (or attach a Custom Domain), set `publication.publicBaseUrl` to `'https://mail.joeparavisini.com'`, and set `publication.basePath` to `''`.

---

## 3. Edit `syndik8.config.ts`

Update `syndik8.config.ts` with your publication metadata, email provider, Turnstile/redirect settings, and RSS/Atom feed:

```ts
import { defineConfig } from 'syndik8';

export default defineConfig({
  publication: {
    name: 'Joe Paravisini',
    siteUrl: 'https://joeparavisini.com',
    publicBaseUrl: 'https://joeparavisini.com/newsletter',
    basePath: '/newsletter',
    fromName: 'Joe Paravisini',
    fromEmail: 'newsletter@joeparavisini.com',
    replyTo: 'joe@joeparavisini.com',
    ownerEmail: 'joe@joeparavisini.com',
  },

  transport: {
    provider: 'resend', // or 'ses'
    batchSize: 50,      // recommended: 50 for resend, 20 for ses
    maxRetries: 5,
    softBounceThreshold: 3,
  },

  subscribe: {
    requireTurnstile: true,
    honeypotField: 'website',
    confirmationCooldownMinutes: 60,
    unconfirmedTtlDays: 7,
    allowedCustomFields: ['first_name'],
    maxCustomFieldLength: 200,
    // Optional: omit `redirects` to use syndik8's built-in HTML pages.
    // If mounting the Worker on `/newsletter/*`, host custom redirect pages
    // outside `/newsletter/*` so your static site serves them cleanly.
    redirects: {
      pending: 'https://joeparavisini.com/thanks/check-inbox',
      confirmed: 'https://joeparavisini.com/thanks/confirmed',
      alreadySubscribed: 'https://joeparavisini.com/thanks/confirmed',
      unsubscribed: 'https://joeparavisini.com/thanks/unsubscribed',
      error: 'https://joeparavisini.com/thanks/error',
    },
  },

  welcomeEmail: {
    enabled: true,
    subject: 'Welcome to Joe Paravisini’s newsletter',
    markdown: `Hi {{metadata.first_name | there}},

Thanks for confirming. New essays from joeparavisini.com will land here directly.

Hit reply anytime — it goes straight to my inbox.`,
  },

  template: {
    accentColor: '#111111',
  },

  feeds: [
    {
      id: 'writing',
      url: 'https://joeparavisini.com/writing/rss.xml',
      mode: 'draft',          // 'draft' emails you approve/cancel links; 'auto' waits graceWindowMinutes
      graceWindowMinutes: 30,
      renderMode: 'full',     // 'full' (falls back to excerpt if feed lacks full body) or 'excerpt'
      pollIntervalMinutes: 15,
      seedOnFirstPoll: true,  // prevents emailing historical posts on initial deploy
    },
  ],
});
```

Typecheck your config:

```bash
pnpm run typecheck
```

---

## 4. Apply D1 migrations

Apply the bundled `syndik8` schema migrations to local and remote D1:

```bash
pnpm run migrate:local
pnpm run migrate:remote
```

---

## 5. Set Wrangler secrets

Generate strong 32-byte secrets for `ADMIN_API_KEY` and `SIGNING_SECRET` (`openssl rand -hex 32`), then push secrets to Cloudflare:

```bash
# Always required
npx wrangler secret put ADMIN_API_KEY
npx wrangler secret put SIGNING_SECRET

# Required unless subscribe.requireTurnstile is false
npx wrangler secret put TURNSTILE_SECRET_KEY
```

### If using Resend (`provider: 'resend'`)

```bash
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put RESEND_WEBHOOK_SECRET
```

### If using Amazon SES (`provider: 'ses'`)

```bash
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
npx wrangler secret put SES_REGION
npx wrangler secret put SES_SNS_TOPIC_ARN
# Optional:
npx wrangler secret put SES_CONFIGURATION_SET
```

For local `pnpm run dev`, put development values in a gitignored `.dev.vars` file instead.

---

## 6. Deploy and verify

```bash
pnpm run deploy
```

Configure the CLI locally via environment variables (or a gitignored `.syndik8rc`):

```bash
export SYNDIK8_URL="https://joeparavisini.com/newsletter"
export SYNDIK8_API_KEY="<your-admin-api-key>"

npx syndik8 health
```

---

## 7. Wire webhooks and seed existing posts

1. **Webhooks**:
   - **Resend**: add webhook URL `https://joeparavisini.com/newsletter/webhooks/resend` for `email.delivered`, `email.bounced`, `email.complained` (and optional `email.opened`, `email.clicked`), then store its `whsec_...` signing secret in `RESEND_WEBHOOK_SECRET`.
   - **Amazon SES**: subscribe your SNS topic (`SES_SNS_TOPIC_ARN`) via HTTPS to `https://joeparavisini.com/newsletter/webhooks/ses`; the Worker verifies the signature and auto-confirms the subscription.
2. **Seed your RSS feed** so historical posts are marked `seeded` without being emailed:

```bash
npx syndik8 feeds seed writing
npx syndik8 feeds list
```

3. **Import existing subscribers** (optional, preserving `active`, `unsubscribed`, `bounced`, and `complained` states):

```bash
npx syndik8 subscribers import subscribers.csv --dry-run
npx syndik8 subscribers import subscribers.csv
```

4. **Add the subscribe `<form>`** to your site pointing `action="https://joeparavisini.com/newsletter/subscribe"` with your Cloudflare Turnstile widget and hidden `name="website"` honeypot field (see root [README.md](../../README.md#drop-in-subscribe-form)).

5. **Send a standalone Markdown post** anytime:

```bash
npx syndik8 sends create ./draft.md --draft
npx syndik8 sends test <send-id>
npx syndik8 sends approve <send-id>
npx syndik8 sends status <send-id>
```
