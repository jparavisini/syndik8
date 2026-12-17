import type { Syndik8Config, Syndik8Env } from '../config.js';
import { escapeHtml } from '../content/markdown.js';
import { verifyToken } from '../crypto.js';
import {
  getSendById,
  listActiveSubscribersForSend,
  updateSendStatus,
} from '../db/queries.js';
import { jsonError, jsonResponse } from '../router.js';
import type { SendRecord } from '../types.js';

export interface OwnerApproveDeps {
  publishSend: (sendId: string) => Promise<{ send: SendRecord; enqueued: number }>;
  now?: () => Date;
}

export interface OwnerHandlerDeps {
  now?: () => Date;
}

function buildOwnerActionUrl(
  publicBaseUrl: string,
  sendId: string,
  action: 'approve' | 'cancel',
  token: string,
): string {
  const base = publicBaseUrl.replace(/\/+$/, '');
  const url = new URL(`${base}/owner/sends/${encodeURIComponent(sendId)}/${action}`);
  url.searchParams.set('token', token);
  return url.toString();
}

function wantsJson(request: Request): boolean {
  const accept = (request.headers.get('accept') ?? '').toLowerCase();
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
  return (
    contentType.includes('application/json') ||
    (accept.includes('application/json') && !accept.includes('text/html'))
  );
}

function ownerHtmlPage(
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
  main { max-width: 520px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 12px; color: #111827; }
  p { margin: 0 0 14px; color: #374151; }
  .meta { padding: 14px 16px; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; margin: 16px 0 20px; font-size: 14px; }
  button { display: inline-block; padding: 10px 18px; background: #111111; color: #ffffff; border: 0; border-radius: 6px; font-size: 15px; font-weight: 600; cursor: pointer; }
  button.danger { background: #b91c1c; }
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

function tokenErrorResponse(
  request: Request,
  config: Syndik8Config,
  reason: string,
): Response {
  const status = reason === 'malformed' ? 400 : 403;
  const message =
    reason === 'expired'
      ? 'This owner action link has expired.'
      : 'This owner action link is invalid or does not match this send.';
  if (wantsJson(request)) {
    return jsonError(status, message);
  }
  return ownerHtmlPage(
    config.publication.name,
    'Invalid link',
    `<h1>Invalid action link</h1><p>${escapeHtml(message)}</p>`,
    status,
  );
}

/**
 * Scanner-safe READ-ONLY confirmation page for approving a draft send.
 */
export async function handleOwnerApproveGet(
  request: Request,
  sendId: string,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: OwnerHandlerDeps = {},
): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token') ?? '';
  const now = (deps.now ?? (() => new Date()))();

  const verified = await verifyToken(token, env.SIGNING_SECRET, {
    expectedAction: 'owner_approve',
    expectedSendId: sendId,
    now,
  });
  if (!verified.ok) {
    return tokenErrorResponse(request, config, verified.reason);
  }

  const send = await getSendById(env.DB, sendId);
  if (!send) {
    return ownerHtmlPage(
      config.publication.name,
      'Send not found',
      `<h1>Send not found</h1><p>No send exists with ID <code>${escapeHtml(sendId)}</code>.</p>`,
      404,
    );
  }

  if (send.status !== 'draft') {
    return ownerHtmlPage(
      config.publication.name,
      'Cannot approve send',
      `<h1>Send cannot be approved</h1>
<div class="meta"><strong>Subject:</strong> ${escapeHtml(send.subject)}<br /><strong>Status:</strong> ${escapeHtml(send.status)}</div>
<p>Only drafts can be approved for sending.</p>`,
      200,
    );
  }

  const activeSubscribers = await listActiveSubscribersForSend(env.DB, send.targetTags);
  const postUrl = buildOwnerActionUrl(config.publication.publicBaseUrl, sendId, 'approve', token);

  return ownerHtmlPage(
    config.publication.name,
    'Approve send',
    `<h1>Approve &amp; send newsletter?</h1>
<div class="meta">
  <strong>Subject:</strong> ${escapeHtml(send.subject)}<br />
  <strong>Active recipients:</strong> ${activeSubscribers.length}
</div>
<form method="POST" action="${escapeHtml(postUrl)}">
  <button type="submit">Approve &amp; Send Now</button>
</form>`,
    200,
  );
}

/**
 * POST /owner/sends/:id/approve?token=... transitions draft -> sending via publishSend.
 */
export async function handleOwnerApprovePost(
  request: Request,
  sendId: string,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: OwnerApproveDeps,
): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token') ?? '';
  const now = (deps.now ?? (() => new Date()))();

  const verified = await verifyToken(token, env.SIGNING_SECRET, {
    expectedAction: 'owner_approve',
    expectedSendId: sendId,
    now,
  });
  if (!verified.ok) {
    return tokenErrorResponse(request, config, verified.reason);
  }

  const send = await getSendById(env.DB, sendId);
  if (!send) {
    if (wantsJson(request)) {
      return jsonError(404, 'Send not found');
    }
    return ownerHtmlPage(
      config.publication.name,
      'Send not found',
      `<h1>Send not found</h1><p>No send exists with ID <code>${escapeHtml(sendId)}</code>.</p>`,
      404,
    );
  }

  if (send.status !== 'draft') {
    if (wantsJson(request)) {
      return jsonError(409, `Send is already ${send.status} and cannot be approved`);
    }
    return ownerHtmlPage(
      config.publication.name,
      'Cannot approve send',
      `<h1>Cannot approve send</h1><p>Send <strong>${escapeHtml(send.subject)}</strong> is currently <strong>${escapeHtml(send.status)}</strong>.</p>`,
      409,
    );
  }

  const result = await deps.publishSend(sendId);

  if (wantsJson(request)) {
    return jsonResponse({ ok: true, send: result.send, enqueued: result.enqueued }, 200);
  }

  return ownerHtmlPage(
    config.publication.name,
    'Send approved',
    `<h1>Send queued!</h1>
<div class="meta">
  <strong>Subject:</strong> ${escapeHtml(result.send.subject)}<br />
  <strong>Status:</strong> ${escapeHtml(result.send.status)}<br />
  <strong>Deliveries queued:</strong> ${result.enqueued}
</div>
<p>Your newsletter is now queued for delivery.</p>`,
    200,
  );
}

/**
 * Scanner-safe READ-ONLY confirmation page for canceling a draft or scheduled send.
 */
export async function handleOwnerCancelGet(
  request: Request,
  sendId: string,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: OwnerHandlerDeps = {},
): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token') ?? '';
  const now = (deps.now ?? (() => new Date()))();

  const verified = await verifyToken(token, env.SIGNING_SECRET, {
    expectedAction: 'owner_cancel',
    expectedSendId: sendId,
    now,
  });
  if (!verified.ok) {
    return tokenErrorResponse(request, config, verified.reason);
  }

  const send = await getSendById(env.DB, sendId);
  if (!send) {
    return ownerHtmlPage(
      config.publication.name,
      'Send not found',
      `<h1>Send not found</h1><p>No send exists with ID <code>${escapeHtml(sendId)}</code>.</p>`,
      404,
    );
  }

  if (send.status !== 'draft' && send.status !== 'scheduled') {
    return ownerHtmlPage(
      config.publication.name,
      'Cannot cancel send',
      `<h1>Send cannot be canceled</h1>
<div class="meta"><strong>Subject:</strong> ${escapeHtml(send.subject)}<br /><strong>Status:</strong> ${escapeHtml(send.status)}</div>
<p>Only draft or scheduled sends can be canceled.</p>`,
      200,
    );
  }

  const postUrl = buildOwnerActionUrl(config.publication.publicBaseUrl, sendId, 'cancel', token);

  return ownerHtmlPage(
    config.publication.name,
    'Cancel send',
    `<h1>Cancel this send?</h1>
<div class="meta">
  <strong>Subject:</strong> ${escapeHtml(send.subject)}<br />
  <strong>Status:</strong> ${escapeHtml(send.status)}
</div>
<form method="POST" action="${escapeHtml(postUrl)}">
  <button type="submit" class="danger">Confirm Cancel</button>
</form>`,
    200,
  );
}

/**
 * POST /owner/sends/:id/cancel?token=... transitions draft|scheduled -> canceled.
 */
export async function handleOwnerCancelPost(
  request: Request,
  sendId: string,
  config: Syndik8Config,
  env: Syndik8Env,
  deps: OwnerHandlerDeps = {},
): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token') ?? '';
  const now = (deps.now ?? (() => new Date()))();

  const verified = await verifyToken(token, env.SIGNING_SECRET, {
    expectedAction: 'owner_cancel',
    expectedSendId: sendId,
    now,
  });
  if (!verified.ok) {
    return tokenErrorResponse(request, config, verified.reason);
  }

  const existing = await getSendById(env.DB, sendId);
  if (!existing) {
    if (wantsJson(request)) {
      return jsonError(404, 'Send not found');
    }
    return ownerHtmlPage(
      config.publication.name,
      'Send not found',
      `<h1>Send not found</h1><p>No send exists with ID <code>${escapeHtml(sendId)}</code>.</p>`,
      404,
    );
  }

  const canceled = await updateSendStatus(env.DB, sendId, 'canceled', {
    expectedStatuses: ['draft', 'scheduled'],
    now,
  });

  if (!canceled) {
    if (wantsJson(request)) {
      return jsonError(409, `Send is already ${existing.status} and cannot be canceled`);
    }
    return ownerHtmlPage(
      config.publication.name,
      'Cannot cancel send',
      `<h1>Cannot cancel send</h1><p>Send <strong>${escapeHtml(existing.subject)}</strong> is currently <strong>${escapeHtml(existing.status)}</strong>.</p>`,
      409,
    );
  }

  if (wantsJson(request)) {
    return jsonResponse({ ok: true, send: canceled }, 200);
  }

  return ownerHtmlPage(
    config.publication.name,
    'Send canceled',
    `<h1>Send canceled</h1>
<div class="meta">
  <strong>Subject:</strong> ${escapeHtml(canceled.subject)}<br />
  <strong>Status:</strong> ${escapeHtml(canceled.status)}
</div>
<p>This send has been canceled and will not be delivered.</p>`,
    200,
  );
}
