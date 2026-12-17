import type { Syndik8Config, Syndik8Env } from '../config.js';
import {
  findByEmail,
  findDeliveryByProviderMessageId,
  insertWebhookEventIdempotent,
  recordSoftBounce,
  resetSoftBounce,
  suppressSubscriber,
} from '../db/queries.js';
import { jsonError, jsonResponse } from '../router.js';
import { createTransport } from '../transports/factory.js';
import type { EmailProvider, EmailTransport, ParsedWebhookResult } from '../transports/interface.js';

export interface WebhookHandlerDeps {
  transport?: EmailTransport;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const DEFAULT_SOFT_BOUNCE_THRESHOLD = 3;

function isSafeSnsSubscribeUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    /^sns\.[a-z0-9-]+\.amazonaws\.com$/i.test(url.hostname)
  );
}

export async function handleWebhook(
  request: Request,
  provider: EmailProvider,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: WebhookHandlerDeps = {},
): Promise<Response> {
  if (!deps.transport && provider !== config.transport.provider) {
    return jsonError(404, `Webhook provider "${provider}" is not enabled`);
  }

  const transport = deps.transport ?? createTransport(config, env, deps.fetchImpl);
  if (transport.provider !== provider) {
    return jsonError(404, `Webhook provider "${provider}" does not match configured transport`);
  }

  let parsed: ParsedWebhookResult;
  try {
    parsed = await transport.verifyAndParseWebhook(request);
  } catch {
    return jsonError(401, 'Invalid webhook signature or payload');
  }

  if (parsed.kind === 'ignore') {
    return jsonResponse({ ok: true, ignored: true }, 200);
  }

  if (parsed.kind === 'confirm_subscription') {
    if (!isSafeSnsSubscribeUrl(parsed.subscribeUrl)) {
      return jsonError(400, 'Invalid SNS subscription confirmation URL');
    }
    const fetchFn = deps.fetchImpl ?? fetch;
    let confirmRes: Response;
    try {
      confirmRes = await fetchFn(parsed.subscribeUrl, { method: 'GET' });
    } catch {
      return jsonError(502, 'Failed to confirm SNS subscription');
    }
    if (!confirmRes.ok) {
      return jsonError(502, 'SNS subscription confirmation returned non-OK status');
    }
    return jsonResponse({ ok: true, confirmed: true }, 200);
  }

  const now = (deps.now ?? (() => new Date()))();
  const softBounceThreshold =
    config.transport.softBounceThreshold ?? DEFAULT_SOFT_BOUNCE_THRESHOLD;

  let processed = 0;
  let duplicates = 0;

  for (const event of parsed.events) {
    let subscriberId: string | null = null;
    let sendId: string | null = null;

    if (event.providerMessageId) {
      const delivery = await findDeliveryByProviderMessageId(env.DB, event.providerMessageId);
      if (delivery) {
        subscriberId = delivery.subscriberId;
        sendId = delivery.sendId;
      }
    }

    if (!subscriberId && event.recipientEmail) {
      const subscriber = await findByEmail(env.DB, event.recipientEmail);
      if (subscriber) {
        subscriberId = subscriber.id;
      }
    }

    const record = await insertWebhookEventIdempotent(
      env.DB,
      {
        provider: event.provider,
        providerEventId: event.providerEventId,
        eventType: event.eventType,
        providerMessageId: event.providerMessageId ?? null,
        subscriberId,
        sendId,
        payload: event.rawPayload,
      },
      now,
    );

    if (!record.inserted) {
      duplicates++;
      continue;
    }

    processed++;

    if (!subscriberId) {
      continue;
    }

    switch (event.eventType) {
      case 'bounced_hard':
        await suppressSubscriber(env.DB, subscriberId, 'bounced', now);
        break;
      case 'bounced_soft':
        await recordSoftBounce(env.DB, subscriberId, softBounceThreshold, now);
        break;
      case 'complained':
        await suppressSubscriber(env.DB, subscriberId, 'complained', now);
        break;
      case 'delivered':
        await resetSoftBounce(env.DB, subscriberId, now);
        break;
      case 'opened':
      case 'clicked':
        // Passive recording only (stored in webhook_events)
        break;
    }
  }

  return jsonResponse({ ok: true, processed, duplicates }, 200);
}
