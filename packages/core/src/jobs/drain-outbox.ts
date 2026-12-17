import type { Syndik8Config, Syndik8Env } from '../config.js';
import { renderCampaignEmailForSubscriber } from '../content/render.js';
import { signUnsubscribeToken } from '../crypto.js';
import {
  claimPendingDeliveries,
  finalizeCompletedSends,
  findById,
  getSendById,
  markDeliveryRetryOrFailed,
  markDeliverySent,
} from '../db/queries.js';
import { createTransport } from '../transports/factory.js';
import type { EmailTransport, OutboundEmail, SendResult } from '../transports/interface.js';
import type { DeliveryRecord, SendRecord, Subscriber } from '../types.js';

export interface DrainOutboxDeps {
  db?: D1Database;
  transport?: EmailTransport;
  fetchImpl?: typeof fetch;
  now?: Date;
  staleSendingMinutes?: number;
}

export interface DrainOutboxResult {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  skipped: number;
  finalizedSendIds: string[];
}

export function formatFromAddress(config: Syndik8Config): string {
  const email = config.publication.fromEmail.replace(/[\r\n]/g, '').trim();
  const rawName = config.publication.fromName.replace(/[\r\n]/g, '').trim();
  if (!rawName) {
    return email;
  }
  const needsQuotes = /[,;:"<>@()[\]\\]/.test(rawName);
  const safeName = needsQuotes
    ? `"${rawName.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : rawName;
  return `${safeName} <${email}>`;
}

async function markDeliverySkipped(
  db: D1Database,
  deliveryId: string,
  reason: string,
  now: Date,
): Promise<void> {
  await db
    .prepare(
      `UPDATE deliveries
       SET status = 'skipped', last_error = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(reason, now.toISOString(), deliveryId)
    .run();
}

/**
 * Claims up to `batchSize` pending email deliveries from D1, re-verifies each
 * subscriber is still `active`, renders personalized emails with RFC 8058
 * one-click unsubscribe headers, sends them in a batch via `EmailTransport`,
 * records outcomes (with `2^attempt * 5 min` exponential backoff up to `maxRetries`),
 * and finalizes any sends with 0 remaining `pending`/`sending` rows.
 */
export async function drainOutbox(
  config: Syndik8Config,
  env: Syndik8Env,
  deps: DrainOutboxDeps = {},
): Promise<DrainOutboxResult> {
  const db = deps.db ?? env.DB;
  const now = deps.now ?? new Date();
  const defaultBatchSize = config.transport.provider === 'ses' ? 20 : 50;
  const batchSize = config.transport.batchSize ?? defaultBatchSize;
  const maxRetries = config.transport.maxRetries ?? 5;
  const staleSendingMinutes = deps.staleSendingMinutes ?? 15;

  const claimed = await claimPendingDeliveries(db, batchSize, {
    channel: 'email',
    now,
    staleSendingMinutes,
  });

  const result: DrainOutboxResult = {
    claimed: claimed.length,
    sent: 0,
    retried: 0,
    failed: 0,
    skipped: 0,
    finalizedSendIds: [],
  };

  if (claimed.length === 0) {
    result.finalizedSendIds = await finalizeCompletedSends(db, now);
    return result;
  }

  const sendCache = new Map<string, SendRecord | null>();
  const getCachedSend = async (sendId: string): Promise<SendRecord | null> => {
    if (!sendCache.has(sendId)) {
      sendCache.set(sendId, await getSendById(db, sendId));
    }
    return sendCache.get(sendId) ?? null;
  };

  const publicBaseUrl = config.publication.publicBaseUrl.replace(/\/+$/, '');
  const from = formatFromAddress(config);

  const readyToSend: Array<{
    delivery: DeliveryRecord;
    subscriber: Subscriber;
    email: OutboundEmail;
  }> = [];

  for (const item of claimed) {
    // Re-check live subscriber status right before rendering/sending to prevent races
    const freshSub = await findById(db, item.subscriber.id);
    if (!freshSub || freshSub.status !== 'active') {
      await markDeliverySkipped(db, item.delivery.id, 'subscriber_not_active', now);
      result.skipped++;
      continue;
    }

    const send = await getCachedSend(item.delivery.sendId);
    if (!send || send.status !== 'sending') {
      await markDeliverySkipped(db, item.delivery.id, 'send_not_sending', now);
      result.skipped++;
      continue;
    }

    const unsubToken = await signUnsubscribeToken(freshSub.id, env.SIGNING_SECRET, now);
    const unsubscribeUrl = `${publicBaseUrl}/unsubscribe?token=${encodeURIComponent(unsubToken)}`;

    const rendered = renderCampaignEmailForSubscriber({
      config,
      send,
      subscriber: freshSub,
      unsubscribeUrl,
    });

    const outbound: OutboundEmail = {
      idempotencyKey: item.delivery.id,
      from,
      to: freshSub.email,
      replyTo: config.publication.replyTo,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      headers: rendered.headers,
      tags: {
        send_id: send.id,
        subscriber_id: freshSub.id,
        delivery_id: item.delivery.id,
      },
    };

    readyToSend.push({
      delivery: item.delivery,
      subscriber: freshSub,
      email: outbound,
    });
  }

  if (readyToSend.length > 0) {
    const transport = deps.transport ?? createTransport(config, env, deps.fetchImpl);
    let sendResults: SendResult[];
    try {
      sendResults = await transport.sendBatch(readyToSend.map((entry) => entry.email));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendResults = readyToSend.map((entry) => ({
        idempotencyKey: entry.delivery.id,
        ok: false,
        retryable: true,
        error: `Transport batch error: ${message}`,
      }));
    }

    const resultByKey = new Map<string, SendResult>();
    for (const r of sendResults) {
      resultByKey.set(r.idempotencyKey, r);
    }

    for (let i = 0; i < readyToSend.length; i++) {
      const entry = readyToSend[i];
      if (!entry) {
        continue;
      }
      const outcome = resultByKey.get(entry.delivery.id) ??
        sendResults[i] ?? {
          idempotencyKey: entry.delivery.id,
          ok: false,
          retryable: true,
          error: 'Missing send result from transport',
        };

      if (outcome.ok) {
        await markDeliverySent(db, entry.delivery.id, outcome.providerMessageId ?? null, now);
        result.sent++;
      } else {
        const retryOutcome = await markDeliveryRetryOrFailed(
          db,
          entry.delivery.id,
          outcome.error ?? 'Unknown transport error',
          {
            retryable: outcome.retryable ?? false,
            maxRetries,
            baseBackoffMinutes: 5,
            now,
          },
        );
        if (retryOutcome.status === 'pending') {
          result.retried++;
        } else {
          result.failed++;
        }
      }
    }
  }

  result.finalizedSendIds = await finalizeCompletedSends(db, now);
  return result;
}
