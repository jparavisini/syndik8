import { EmailChannel } from '../channels/email.js';
import type { ChannelAdapter, ChannelContext, SyndicationItem } from '../channels/interface.js';
import type { Syndik8Config } from '../config.js';
import { extractExcerpt } from '../content/render.js';
import { getSendById, updateSendStatus } from '../db/queries.js';
import type { SendRecord } from '../types.js';

export interface PublishSendDeps {
  db: D1Database;
  config: Syndik8Config;
  now?: Date;
  channels?: ChannelAdapter[];
}

export interface PublishSendResult {
  send: SendRecord;
  enqueued: number;
  channelErrors: Array<{ channelId: string; error: string }>;
}

/**
 * Transitions a `draft` or `scheduled` send to `sending` (setting `started_at`),
 * enqueues email deliveries via `EmailChannel`, and invokes any additional configured
 * `ChannelAdapter`s (v2 POSSE seam).
 */
export async function publishSend(
  sendId: string,
  deps: PublishSendDeps,
): Promise<PublishSendResult> {
  const now = deps.now ?? new Date();
  const existing = await getSendById(deps.db, sendId);
  if (!existing) {
    throw new Error(`Send not found: ${sendId}`);
  }

  if (existing.status !== 'draft' && existing.status !== 'scheduled') {
    throw new Error(
      `Cannot publish send "${sendId}" with status "${existing.status}" (expected "draft" or "scheduled")`,
    );
  }

  const updated = await updateSendStatus(deps.db, sendId, 'sending', {
    expectedStatuses: ['draft', 'scheduled'],
    now,
  });

  if (!updated) {
    const latest = await getSendById(deps.db, sendId);
    throw new Error(
      `Cannot publish send "${sendId}": concurrent state change (current status: "${latest?.status ?? 'unknown'}")`,
    );
  }

  const item: SyndicationItem = {
    sendId: updated.id,
    title: updated.subject,
    canonicalUrl: updated.canonicalUrl ?? undefined,
    markdown: updated.bodyMarkdown ?? undefined,
    html: updated.bodyHtml,
    text: updated.bodyText,
    excerpt: extractExcerpt(updated.bodyHtml),
    tags: updated.targetTags,
  };

  const ctx: ChannelContext = {
    db: deps.db,
    now,
  };

  const emailChannel = new EmailChannel();
  const enqueued = await emailChannel.enqueue(item, ctx);

  const extraChannels = (deps.channels ?? deps.config.channels ?? []).filter(
    (ch) => ch.id !== emailChannel.id,
  );
  const channelErrors: Array<{ channelId: string; error: string }> = [];

  for (const channel of extraChannels) {
    try {
      await channel.publish(item, ctx);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      channelErrors.push({ channelId: channel.id, error: message });
    }
  }

  return {
    send: updated,
    enqueued,
    channelErrors,
  };
}
