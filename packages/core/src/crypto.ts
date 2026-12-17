const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const TOKEN_VERSION = 'v1';
export const DEFAULT_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export type TokenAction = 'confirm' | 'unsubscribe' | 'owner_approve' | 'owner_cancel';

export type TokenPayload =
  | {
      action: 'confirm';
      subscriberId: string;
      iat: number;
      exp: number;
    }
  | {
      action: 'unsubscribe';
      subscriberId: string;
      iat: number;
      exp?: undefined;
    }
  | {
      action: 'owner_approve';
      sendId: string;
      iat: number;
      exp: number;
    }
  | {
      action: 'owner_cancel';
      sendId: string;
      iat: number;
      exp: number;
    };

export type SignTokenInput =
  | {
      action: 'confirm';
      subscriberId: string;
      ttlSeconds?: number;
      now?: Date;
    }
  | {
      action: 'unsubscribe';
      subscriberId: string;
      now?: Date;
    }
  | {
      action: 'owner_approve';
      sendId: string;
      ttlSeconds?: number;
      now?: Date;
    }
  | {
      action: 'owner_cancel';
      sendId: string;
      ttlSeconds?: number;
      now?: Date;
    };

export interface VerifyTokenOptions {
  expectedAction?: TokenAction;
  expectedSendId?: string;
  expectedSubscriberId?: string;
  now?: Date;
}

export type TokenFailureReason =
  | 'malformed'
  | 'invalid_signature'
  | 'expired'
  | 'action_mismatch'
  | 'scope_mismatch';

export type VerifyTokenResult =
  | { ok: true; payload: TokenPayload }
  | { ok: false; reason: TokenFailureReason };

export interface TurnstileVerificationResult {
  ok: boolean;
  errorCodes: string[];
  hostname?: string;
  action?: string;
  cdata?: string;
}

interface WireTokenPayload {
  a: TokenAction;
  sub?: string;
  sid?: string;
  iat: number;
  exp?: number;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const remainder = input.length % 4;
  if (remainder === 1) {
    return null;
  }
  const padded =
    input.replace(/-/g, '+').replace(/_/g, '/') +
    (remainder === 0 ? '' : '='.repeat(4 - remainder));
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Constant-time equality comparison for strings or byte arrays.
 * Avoids early return on length or byte mismatch.
 */
export function timingSafeEqual(a: string | Uint8Array, b: string | Uint8Array): boolean {
  const bytesA = typeof a === 'string' ? encoder.encode(a) : a;
  const bytesB = typeof b === 'string' ? encoder.encode(b) : b;
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return new Uint8Array(signature);
}

export async function signToken(input: SignTokenInput, secret: string): Promise<string> {
  if (!secret) {
    throw new Error('SIGNING_SECRET is required to sign tokens');
  }

  const nowMs = (input.now ?? new Date()).getTime();
  const iat = Math.floor(nowMs / 1000);

  let wire: WireTokenPayload;
  switch (input.action) {
    case 'confirm': {
      if (!input.subscriberId) {
        throw new Error('subscriberId is required for confirm token');
      }
      const ttl = input.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
      wire = { a: 'confirm', sub: input.subscriberId, iat, exp: iat + ttl };
      break;
    }
    case 'unsubscribe': {
      if (!input.subscriberId) {
        throw new Error('subscriberId is required for unsubscribe token');
      }
      wire = { a: 'unsubscribe', sub: input.subscriberId, iat };
      break;
    }
    case 'owner_approve':
    case 'owner_cancel': {
      if (!input.sendId) {
        throw new Error(`sendId is required for ${input.action} token`);
      }
      const ttl = input.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
      wire = { a: input.action, sid: input.sendId, iat, exp: iat + ttl };
      break;
    }
  }

  const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(wire)));
  const signingInput = `${TOKEN_VERSION}.${payloadB64}`;
  const sigBytes = await hmacSha256(secret, signingInput);
  return `${signingInput}.${base64UrlEncode(sigBytes)}`;
}

export async function signConfirmToken(
  subscriberId: string,
  secret: string,
  now?: Date,
): Promise<string> {
  return signToken({ action: 'confirm', subscriberId, now }, secret);
}

export async function signUnsubscribeToken(
  subscriberId: string,
  secret: string,
  now?: Date,
): Promise<string> {
  return signToken({ action: 'unsubscribe', subscriberId, now }, secret);
}

export async function signOwnerActionToken(
  action: 'owner_approve' | 'owner_cancel',
  sendId: string,
  secret: string,
  now?: Date,
): Promise<string> {
  return signToken({ action, sendId, now }, secret);
}

function parseWirePayload(raw: unknown): TokenPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const action = obj['a'];
  const iat = obj['iat'];
  const exp = obj['exp'];
  const sub = obj['sub'];
  const sid = obj['sid'];

  if (typeof iat !== 'number' || !Number.isFinite(iat)) {
    return null;
  }

  if (action === 'confirm') {
    if (
      typeof sub !== 'string' ||
      sub.length === 0 ||
      typeof exp !== 'number' ||
      !Number.isFinite(exp) ||
      sid !== undefined
    ) {
      return null;
    }
    return { action: 'confirm', subscriberId: sub, iat, exp };
  }

  if (action === 'unsubscribe') {
    if (typeof sub !== 'string' || sub.length === 0 || exp !== undefined || sid !== undefined) {
      return null;
    }
    return { action: 'unsubscribe', subscriberId: sub, iat };
  }

  if (action === 'owner_approve' || action === 'owner_cancel') {
    if (
      typeof sid !== 'string' ||
      sid.length === 0 ||
      typeof exp !== 'number' ||
      !Number.isFinite(exp) ||
      sub !== undefined
    ) {
      return null;
    }
    return { action, sendId: sid, iat, exp };
  }

  return null;
}

export async function verifyToken(
  token: string,
  secret: string,
  options: VerifyTokenOptions = {},
): Promise<VerifyTokenResult> {
  if (!token || !secret) {
    return { ok: false, reason: 'malformed' };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, reason: 'malformed' };
  }

  const [version, payloadB64, sigB64] = parts;
  if (version !== TOKEN_VERSION || !payloadB64 || !sigB64) {
    return { ok: false, reason: 'malformed' };
  }

  const providedSig = base64UrlDecode(sigB64);
  if (!providedSig || providedSig.length !== 32) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const expectedSig = await hmacSha256(secret, `${version}.${payloadB64}`);
  const expectedSigB64 = base64UrlEncode(expectedSig);
  if (!timingSafeEqual(providedSig, expectedSig) || !timingSafeEqual(sigB64, expectedSigB64)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const payloadBytes = base64UrlDecode(payloadB64);
  if (!payloadBytes) {
    return { ok: false, reason: 'malformed' };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  const payload = parseWirePayload(parsedJson);
  if (!payload) {
    return { ok: false, reason: 'malformed' };
  }

  if (options.expectedAction && payload.action !== options.expectedAction) {
    return { ok: false, reason: 'action_mismatch' };
  }

  if (payload.exp !== undefined) {
    const nowSec = Math.floor((options.now ?? new Date()).getTime() / 1000);
    if (nowSec >= payload.exp) {
      return { ok: false, reason: 'expired' };
    }
  }

  if (options.expectedSendId !== undefined) {
    if (
      (payload.action !== 'owner_approve' && payload.action !== 'owner_cancel') ||
      !timingSafeEqual(payload.sendId, options.expectedSendId)
    ) {
      return { ok: false, reason: 'scope_mismatch' };
    }
  }

  if (options.expectedSubscriberId !== undefined) {
    if (
      (payload.action !== 'confirm' && payload.action !== 'unsubscribe') ||
      !timingSafeEqual(payload.subscriberId, options.expectedSubscriberId)
    ) {
      return { ok: false, reason: 'scope_mismatch' };
    }
  }

  return { ok: true, payload };
}

/**
 * Verifies `Authorization: Bearer <adminApiKey>` using constant-time comparison.
 */
export function verifyAdminBearer(request: Request, adminApiKey: string): boolean {
  if (!adminApiKey) {
    return false;
  }
  const authHeader = request.headers.get('authorization');
  if (!authHeader) {
    return false;
  }
  const match = /^Bearer (.+)$/i.exec(authHeader);
  if (!match) {
    return false;
  }
  const providedToken = match[1];
  if (!providedToken) {
    return false;
  }
  return timingSafeEqual(providedToken, adminApiKey);
}

/**
 * Verifies a Cloudflare Turnstile token server-side via siteverify.
 */
export async function verifyTurnstile(
  token: string,
  secretKey: string,
  remoteIp?: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<TurnstileVerificationResult> {
  if (!token || !token.trim()) {
    return { ok: false, errorCodes: ['missing-input-response'] };
  }
  if (!secretKey || !secretKey.trim()) {
    return { ok: false, errorCodes: ['missing-input-secret'] };
  }

  const form = new URLSearchParams();
  form.set('secret', secretKey);
  form.set('response', token.trim());
  if (remoteIp && remoteIp.trim()) {
    form.set('remoteip', remoteIp.trim());
  }

  let response: Response;
  try {
    response = await fetchImpl(TURNSTILE_SITEVERIFY_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
  } catch {
    return { ok: false, errorCodes: ['siteverify-network-error'] };
  }

  if (!response.ok) {
    return { ok: false, errorCodes: [`siteverify-http-${response.status}`] };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, errorCodes: ['siteverify-invalid-json'] };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, errorCodes: ['siteverify-invalid-response'] };
  }

  const record = data as Record<string, unknown>;
  const success = record['success'] === true;
  const rawCodes = record['error-codes'];
  const errorCodes = Array.isArray(rawCodes)
    ? rawCodes.filter((code): code is string => typeof code === 'string')
    : [];

  return {
    ok: success,
    errorCodes,
    hostname: typeof record['hostname'] === 'string' ? record['hostname'] : undefined,
    action: typeof record['action'] === 'string' ? record['action'] : undefined,
    cdata: typeof record['cdata'] === 'string' ? record['cdata'] : undefined,
  };
}
