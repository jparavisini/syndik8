import type { Syndik8Config, Syndik8Env } from '../config.js';
import { escapeHtml } from '../content/markdown.js';
import { renderConfirmationEmail, renderWelcomeEmail } from '../content/render.js';
import {
  signConfirmToken,
  signUnsubscribeToken,
  verifyToken,
  verifyTurnstile,
} from '../crypto.js';
import {
  cancelPendingDeliveriesForSubscriber,
  confirmSubscriber,
  normalizeEmail,
  normalizeTags,
  unsubscribeSubscriber,
  upsertPending,
} from '../db/queries.js';
import { jsonError, jsonResponse } from '../router.js';
import { createTransport } from '../transports/factory.js';
import type { EmailTransport } from '../transports/interface.js';

export interface PublicHandlerDeps {
  transport?: EmailTransport;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DEFAULT_ALLOWED_CUSTOM_FIELDS = ['first_name'];
const DEFAULT_MAX_CUSTOM_FIELD_LENGTH = 200;
const DEFAULT_COOLDOWN_MINUTES = 60;
const DEFAULT_HONEYPOT_FIELD = 'website';

function formatFromAddress(config: Syndik8Config): string {
  const name = config.publication.fromName.replace(/[\r\n]/g, '').trim();
  const email = config.publication.fromEmail.trim();
  if (!name) {
    return email;
  }
  if (/^[A-Za-z0-9 ._-]+$/.test(name)) {
    return `${name} <${email}>`;
  }
  return `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" <${email}>`;
}

function buildPublicUrl(
  publicBaseUrl: string,
  path: string,
  query?: Record<string, string>,
): string {
  const base = publicBaseUrl.replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const url = new URL(`${base}${cleanPath}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

function htmlPage(
  publicationName: string,
  title: string,
  bodyHtml: string,
  status = 200,
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(title)} — ${escapeHtml(publicationName)}</title>
<style>
  body { margin: 0; padding: 48px 20px; background: #ffffff; color: #1f2328; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; font-size: 16px; line-height: 1.6; }
  main { max-width: 480px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 12px; color: #111827; }
  p { margin: 0 0 16px; color: #374151; }
  button { display: inline-block; padding: 10px 18px; background: #111111; color: #ffffff; border: 0; border-radius: 6px; font-size: 15px; font-weight: 600; cursor: pointer; }
  a { color: #111111; }
</style>
</head>
<body>
<main>
${bodyHtml}
</main>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

function redirectResponse(location: string, status = 303): Response {
  return new Response(null, {
    status,
    headers: {
      location,
      'cache-control': 'no-store',
    },
  });
}

function wantsJsonResponse(request: Request, isJsonBody: boolean): boolean {
  if (isJsonBody) {
    return true;
  }
  const accept = (request.headers.get('accept') ?? '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

interface ParsedSubscribeInput {
  isJson: boolean;
  fields: Record<string, string>;
  tags: string[];
  metadataInput: Record<string, string>;
}

async function parseSubscribeRequest(request: Request): Promise<ParsedSubscribeInput | null> {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();

  if (contentType.includes('application/json')) {
    let parsed: unknown;
    try {
      parsed = await request.json();
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const fields: Record<string, string> = {};
    const metadataInput: Record<string, string> = {};
    const tags: string[] = [];

    for (const [k, v] of Object.entries(obj)) {
      if (k === 'tags') {
        if (Array.isArray(v)) {
          for (const item of v) {
            if (typeof item === 'string') {
              tags.push(...item.split(','));
            }
          }
        } else if (typeof v === 'string') {
          tags.push(...v.split(','));
        }
      } else if (k === 'metadata' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [mk, mv] of Object.entries(v as Record<string, unknown>)) {
          if (typeof mv === 'string' || typeof mv === 'number' || typeof mv === 'boolean') {
            metadataInput[mk] = String(mv);
          }
        }
      } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        fields[k] = String(v);
      }
    }

    return { isJson: true, fields, tags, metadataInput };
  }

  if (contentType.includes('multipart/form-data')) {
    let formData: FormData;
    try {
      formData = await request.formData();
    } catch {
      return null;
    }
    const fields: Record<string, string> = {};
    const tags: string[] = [];
    for (const [k, v] of formData.entries()) {
      if (typeof v !== 'string') continue;
      if (k === 'tags' || k === 'tags[]') {
        tags.push(...v.split(','));
      } else {
        fields[k] = v;
      }
    }
    return { isJson: false, fields, tags, metadataInput: {} };
  }

  // Default to application/x-www-form-urlencoded
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  const params = new URLSearchParams(text);
  const fields: Record<string, string> = {};
  const tags: string[] = [];
  for (const [k, v] of params.entries()) {
    if (k === 'tags' || k === 'tags[]') {
      tags.push(...v.split(','));
    } else {
      fields[k] = v;
    }
  }
  return { isJson: false, fields, tags, metadataInput: {} };
}

function respondPending(
  config: Syndik8Config,
  wantsJson: boolean,
  extra?: Record<string, unknown>,
): Response {
  if (wantsJson) {
    return jsonResponse(
      {
        ok: true,
        status: 'pending',
        message: 'Please check your inbox to confirm your subscription.',
        ...extra,
      },
      200,
    );
  }
  const redirect = config.subscribe?.redirects?.pending;
  if (redirect) {
    return redirectResponse(redirect);
  }
  return htmlPage(
    config.publication.name,
    'Check your inbox',
    `<h1>Check your inbox</h1><p>Please click the confirmation link we just sent you to finish subscribing to ${escapeHtml(config.publication.name)}.</p>`,
    200,
  );
}

function respondAlreadySubscribed(config: Syndik8Config, wantsJson: boolean): Response {
  if (wantsJson) {
    return jsonResponse(
      {
        ok: true,
        status: 'already_subscribed',
        message: 'You are already subscribed.',
      },
      200,
    );
  }
  const redirect = config.subscribe?.redirects?.alreadySubscribed;
  if (redirect) {
    return redirectResponse(redirect);
  }
  return htmlPage(
    config.publication.name,
    'Already subscribed',
    `<h1>You're already subscribed</h1><p>This email address is already subscribed to ${escapeHtml(config.publication.name)}.</p>`,
    200,
  );
}

function respondError(
  config: Syndik8Config,
  wantsJson: boolean,
  status: number,
  message: string,
): Response {
  if (wantsJson) {
    return jsonError(status, message);
  }
  const redirect = config.subscribe?.redirects?.error;
  if (redirect) {
    return redirectResponse(redirect);
  }
  return htmlPage(
    config.publication.name,
    'Subscription error',
    `<h1>Something went wrong</h1><p>${escapeHtml(message)}</p>`,
    status,
  );
}

export async function handleSubscribe(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: PublicHandlerDeps = {},
): Promise<Response> {
  const parsed = await parseSubscribeRequest(request);
  if (!parsed) {
    return respondError(
      config,
      wantsJsonResponse(request, true),
      400,
      'Invalid subscription payload',
    );
  }

  const wantsJson = wantsJsonResponse(request, parsed.isJson);

  // 1. Honeypot check -> silent fake success
  const honeypotField = config.subscribe?.honeypotField ?? DEFAULT_HONEYPOT_FIELD;
  const honeypotValue = (parsed.fields[honeypotField] ?? '').trim();
  if (honeypotValue.length > 0) {
    return respondPending(config, wantsJson);
  }

  // 2. Cloudflare Turnstile check (required by default)
  const requireTurnstile = config.subscribe?.requireTurnstile ?? true;
  if (requireTurnstile) {
    const turnstileToken = (
      parsed.fields['cf-turnstile-response'] ??
      parsed.fields['turnstileToken'] ??
      ''
    ).trim();
    const secretKey = env.TURNSTILE_SECRET_KEY ?? '';
    const remoteIp = request.headers.get('cf-connecting-ip');
    const verified = await verifyTurnstile(turnstileToken, secretKey, remoteIp, deps.fetchImpl);
    if (!verified.ok) {
      return respondError(config, wantsJson, 400, 'Bot verification failed. Please try again.');
    }
  }

  // 3. Validate and normalize email
  const email = normalizeEmail(parsed.fields['email'] ?? '');
  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email) || /[\r\n]/.test(email)) {
    return respondError(config, wantsJson, 400, 'Please enter a valid email address.');
  }

  // 4. Filter allowed custom fields and enforce max length
  const allowedFields = new Set(
    config.subscribe?.allowedCustomFields ?? DEFAULT_ALLOWED_CUSTOM_FIELDS,
  );
  const maxFieldLength = config.subscribe?.maxCustomFieldLength ?? DEFAULT_MAX_CUSTOM_FIELD_LENGTH;
  const metadata: Record<string, string> = {};
  for (const fieldName of allowedFields) {
    const rawValue = parsed.metadataInput[fieldName] ?? parsed.fields[fieldName];
    if (rawValue !== undefined) {
      const trimmed = rawValue.trim();
      if (trimmed.length > 0) {
        metadata[fieldName] = trimmed.slice(0, maxFieldLength);
      }
    }
  }

  const tags = normalizeTags(parsed.tags);
  const rawSource = (parsed.fields['source'] ?? '').trim();
  const source = rawSource ? rawSource.slice(0, 100) : null;

  // 5. Upsert pending with suppression, active immutability, and cooldown rules
  const now = (deps.now ?? (() => new Date()))();
  const cooldownMinutes =
    config.subscribe?.confirmationCooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES;

  const upsert = await upsertPending(env.DB, {
    email,
    tags,
    metadata,
    source,
    confirmationCooldownMinutes: cooldownMinutes,
    now,
  });

  // Suppressed (bounced/complained): silently return generic pending response without emailing
  if (upsert.outcome === 'suppressed') {
    return respondPending(config, wantsJson);
  }

  // Active: never mutate unauthenticated
  if (upsert.outcome === 'already_active') {
    return respondAlreadySubscribed(config, wantsJson);
  }

  // Cooldown: do not re-send confirmation email
  if (upsert.outcome === 'cooldown' || !upsert.shouldSendConfirmation) {
    return respondPending(config, wantsJson);
  }

  // 6. Send double opt-in confirmation email
  const confirmToken = await signConfirmToken(upsert.subscriber.id, env.SIGNING_SECRET, now);
  const confirmUrl = buildPublicUrl(config.publication.publicBaseUrl, '/confirm', {
    token: confirmToken,
  });

  const rendered = renderConfirmationEmail({
    config,
    confirmUrl,
    metadata: upsert.subscriber.metadata,
  });

  const transport = deps.transport ?? createTransport(config, env, deps.fetchImpl);
  const sendRes = await transport.sendSingle({
    idempotencyKey: `confirm:${upsert.subscriber.id}:${Math.floor(now.getTime() / 1000)}`,
    from: formatFromAddress(config),
    to: upsert.subscriber.email,
    replyTo: config.publication.replyTo,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    tags: {
      type: 'confirm',
      subscriber_id: upsert.subscriber.id,
    },
  });

  if (!sendRes.ok) {
    await env.DB.prepare(
      `UPDATE subscribers SET confirmation_sent_at = NULL WHERE id = ? AND status = 'pending'`,
    )
      .bind(upsert.subscriber.id)
      .run();
    return respondError(
      config,
      wantsJson,
      502,
      'Could not send confirmation email. Please try again shortly.',
    );
  }

  return respondPending(config, wantsJson);
}

export async function handleConfirm(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: PublicHandlerDeps = {},
): Promise<Response> {
  const url = new URL(request.url);
  const token = url.searchParams.get('token') ?? '';
  const now = (deps.now ?? (() => new Date()))();

  const verified = await verifyToken(token, env.SIGNING_SECRET, {
    expectedAction: 'confirm',
    now,
  });

  if (!verified.ok || verified.payload.action !== 'confirm') {
    const redirect = config.subscribe?.redirects?.error;
    if (redirect) {
      return redirectResponse(redirect);
    }
    const reason =
      !verified.ok && verified.reason === 'expired'
        ? 'This confirmation link has expired. Please subscribe again to receive a fresh link.'
        : 'This confirmation link is invalid.';
    return htmlPage(
      config.publication.name,
      'Confirmation error',
      `<h1>Invalid confirmation link</h1><p>${escapeHtml(reason)}</p>`,
      400,
    );
  }

  const confirmed = await confirmSubscriber(env.DB, verified.payload.subscriberId, now);

  if (confirmed.status === 'already_active') {
    const redirect =
      config.subscribe?.redirects?.alreadySubscribed ?? config.subscribe?.redirects?.confirmed;
    if (redirect) {
      return redirectResponse(redirect);
    }
    return htmlPage(
      config.publication.name,
      'Already confirmed',
      `<h1>You're already subscribed</h1><p>Your subscription to ${escapeHtml(config.publication.name)} is already active.</p>`,
      200,
    );
  }

  if (confirmed.status !== 'confirmed' || !confirmed.subscriber) {
    const redirect = config.subscribe?.redirects?.error;
    if (redirect) {
      return redirectResponse(redirect);
    }
    return htmlPage(
      config.publication.name,
      'Confirmation error',
      `<h1>Unable to confirm subscription</h1><p>This confirmation link is no longer valid.</p>`,
      400,
    );
  }

  // Send optional welcome email when newly confirmed
  if (config.welcomeEmail?.enabled) {
    const unsubToken = await signUnsubscribeToken(confirmed.subscriber.id, env.SIGNING_SECRET, now);
    const unsubscribeUrl = buildPublicUrl(config.publication.publicBaseUrl, '/unsubscribe', {
      token: unsubToken,
    });
    const welcome = renderWelcomeEmail({
      config,
      unsubscribeUrl,
      metadata: confirmed.subscriber.metadata,
    });
    if (welcome) {
      try {
        const transport = deps.transport ?? createTransport(config, env, deps.fetchImpl);
        await transport.sendSingle({
          idempotencyKey: `welcome:${confirmed.subscriber.id}`,
          from: formatFromAddress(config),
          to: confirmed.subscriber.email,
          replyTo: config.publication.replyTo,
          subject: welcome.subject,
          html: welcome.html,
          text: welcome.text,
          headers: welcome.headers,
          tags: {
            type: 'welcome',
            subscriber_id: confirmed.subscriber.id,
          },
        });
      } catch {
        // Subscriber is already confirmed; do not fail confirmation page on welcome email error
      }
    }
  }

  const redirect = config.subscribe?.redirects?.confirmed;
  if (redirect) {
    return redirectResponse(redirect);
  }

  return htmlPage(
    config.publication.name,
    'Subscription confirmed',
    `<h1>You're subscribed!</h1><p>Thanks for confirming your subscription to ${escapeHtml(config.publication.name)}.</p>`,
    200,
  );
}

/**
 * Scanner-safe, strictly READ-ONLY GET /unsubscribe?token=... confirmation page.
 */
export async function handleUnsubscribeGet(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
): Promise<Response> {
  const url = new URL(request.url);
  const token = url.searchParams.get('token') ?? '';

  const verified = await verifyToken(token, env.SIGNING_SECRET, {
    expectedAction: 'unsubscribe',
  });

  if (!verified.ok || verified.payload.action !== 'unsubscribe') {
    return htmlPage(
      config.publication.name,
      'Unsubscribe error',
      `<h1>Invalid unsubscribe link</h1><p>This unsubscribe link is invalid or malformed.</p>`,
      400,
    );
  }

  const postAction = buildPublicUrl(config.publication.publicBaseUrl, '/unsubscribe', { token });

  return htmlPage(
    config.publication.name,
    'Unsubscribe',
    `<h1>Unsubscribe from ${escapeHtml(config.publication.name)}</h1>
<p>Click the button below to confirm you want to stop receiving emails.</p>
<form method="POST" action="${escapeHtml(postAction)}">
  <button type="submit">Confirm unsubscribe</button>
</form>`,
    200,
  );
}

/**
 * RFC 8058 One-Click Unsubscribe & form POST handler.
 */
export async function handleUnsubscribePost(
  request: Request,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: Pick<PublicHandlerDeps, 'now'> = {},
): Promise<Response> {
  const url = new URL(request.url);
  let token = url.searchParams.get('token') ?? '';

  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  const accept = (request.headers.get('accept') ?? '').toLowerCase();
  const bodyText = await request.text().catch(() => '');

  const isOneClick =
    /(?:^|&)List-Unsubscribe=One-Click(?:&|$)/i.test(bodyText.trim()) ||
    request.headers.has('list-unsubscribe-post');

  if (!token && contentType.includes('application/x-www-form-urlencoded')) {
    token = new URLSearchParams(bodyText).get('token') ?? '';
  }

  const wantsJson =
    isOneClick ||
    contentType.includes('application/json') ||
    (accept.includes('application/json') && !accept.includes('text/html'));

  const verified = await verifyToken(token, env.SIGNING_SECRET, {
    expectedAction: 'unsubscribe',
  });

  if (!verified.ok || verified.payload.action !== 'unsubscribe') {
    if (wantsJson) {
      return jsonError(400, 'Invalid unsubscribe token');
    }
    return htmlPage(
      config.publication.name,
      'Unsubscribe error',
      `<h1>Invalid unsubscribe link</h1><p>This unsubscribe link is invalid or malformed.</p>`,
      400,
    );
  }

  const now = (deps.now ?? (() => new Date()))();
  await unsubscribeSubscriber(env.DB, verified.payload.subscriberId, now);
  await cancelPendingDeliveriesForSubscriber(env.DB, verified.payload.subscriberId, now);

  if (isOneClick || wantsJson) {
    return jsonResponse({ ok: true, status: 'unsubscribed' }, 200);
  }

  const redirect = config.subscribe?.redirects?.unsubscribed;
  if (redirect) {
    return redirectResponse(redirect);
  }

  return htmlPage(
    config.publication.name,
    'Unsubscribed',
    `<h1>You've been unsubscribed</h1><p>You will no longer receive emails from ${escapeHtml(config.publication.name)}.</p>`,
    200,
  );
}
