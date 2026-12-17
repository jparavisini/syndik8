-- syndik8 initial D1 schema (v1)

CREATE TABLE IF NOT EXISTS subscribers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'unsubscribed', 'bounced', 'complained')),
  tags_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  source TEXT,
  soft_bounce_count INTEGER NOT NULL DEFAULT 0,
  confirmation_sent_at TEXT,
  confirmed_at TEXT,
  unsubscribed_at TEXT,
  suppressed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscribers_status
  ON subscribers (status);

CREATE INDEX IF NOT EXISTS idx_subscribers_pending_cleanup
  ON subscribers (status, created_at);

CREATE TABLE IF NOT EXISTS feeds_state (
  feed_id TEXT PRIMARY KEY,
  etag TEXT,
  last_modified TEXT,
  seeded_at TEXT,
  last_polled_at TEXT,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS sends (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL CHECK (source_type IN ('rss', 'manual')),
  feed_id TEXT,
  external_guid TEXT,
  canonical_url TEXT,
  subject TEXT NOT NULL,
  body_markdown TEXT,
  body_html TEXT NOT NULL,
  body_text TEXT NOT NULL,
  render_mode TEXT NOT NULL DEFAULT 'full' CHECK (render_mode IN ('full', 'excerpt')),
  target_tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'canceled', 'failed')),
  scheduled_for TEXT,
  owner_notified_at TEXT,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sends_status_scheduled
  ON sends (status, scheduled_for);

CREATE TABLE IF NOT EXISTS feed_items (
  id TEXT PRIMARY KEY,
  feed_id TEXT NOT NULL,
  guid TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  published_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('seeded', 'queued', 'skipped')),
  send_id TEXT REFERENCES sends (id) ON DELETE SET NULL,
  discovered_at TEXT NOT NULL,
  UNIQUE (feed_id, guid)
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  send_id TEXT NOT NULL REFERENCES sends (id) ON DELETE CASCADE,
  subscriber_id TEXT NOT NULL REFERENCES subscribers (id) ON DELETE CASCADE,
  channel TEXT NOT NULL DEFAULT 'email',
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
  provider_message_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (send_id, subscriber_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_deliveries_outbox
  ON deliveries (channel, status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_deliveries_send_status
  ON deliveries (send_id, status);

CREATE INDEX IF NOT EXISTS idx_deliveries_provider_msg
  ON deliveries (provider_message_id);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('resend', 'ses')),
  provider_event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL CHECK (event_type IN ('delivered', 'bounced_hard', 'bounced_soft', 'complained', 'opened', 'clicked')),
  provider_message_id TEXT,
  subscriber_id TEXT REFERENCES subscribers (id) ON DELETE SET NULL,
  send_id TEXT REFERENCES sends (id) ON DELETE SET NULL,
  payload_json TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_send_type
  ON webhook_events (send_id, event_type);
