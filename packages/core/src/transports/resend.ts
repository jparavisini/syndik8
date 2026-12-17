import type {
  EmailTransport,
  NormalizedWebhookEvent,
  OutboundEmail,
  ParsedWebhookResult,
  SendResult,
  WebhookEventType,
} from './interface.js';

const DEFAULT_RESEND_API_BASE_URL = 'https://api.resend.com';
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const RESEND_MAX_BATCH_SIZE = 100;

const textEncoder = new TextEncoder();

export interface ResendTransportOptions {
  apiKey: string;
  webhookSecret?: string;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  now?: () => number;
  webhookToleranceSeconds?: number;
}

interface ResendSinglePayload {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  reply_to?: string;
  headers?: Record<string, string>;
  tags?: Array<{ name: string; value: string }>;
}

interface ResendWebhookPayload {
  type?: string;
  created_at?: string;
  data?: {
    email_id?: string;
    to?: string[] | string;
    bounce?: {
      type?: string;
      subType?: string;
      message?: string;
    };
  };
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function sanitizeResendTag(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256);
  return cleaned.length > 0 ? cleaned : '_';
}

function toResendPayload(email: OutboundEmail): ResendSinglePayload {
  const payload: ResendSinglePayload = {
    from: email.from,
    to: [email.to],
    subject: email.subject,
    html: email.html,
    text: email.text,
  };

  if (email.replyTo && email.replyTo.trim().length > 0) {
    payload.reply_to = email.replyTo;
  }

  if (email.headers && Object.keys(email.headers).length > 0) {
    payload.headers = { ...email.headers };
  }

  if (email.tags && Object.keys(email.tags).length > 0) {
    payload.tags = Object.entries(email.tags).map(([name, value]) => ({
      name: sanitizeResendTag(name),
      value: sanitizeResendTag(value),
    }));
  }

  return payload;
}

function decodeBase64(input: string): Uint8Array {
  const normalized = input.trim();
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    for (let j = 0; j < slice.length; j += 1) {
      binary += String.fromCharCode(slice[j] ?? 0);
    }
  }
  return btoa(binary);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function extractErrorMessage(response: Response): Promise<string> {
  const fallback = `Resend API error (${response.status})`;
  try {
    const text = await response.text();
    if (!text) {
      return fallback;
    }
    try {
      const parsed = JSON.parse(text) as { message?: unknown; error?: unknown; name?: unknown };
      if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
        return `Resend API error (${response.status}): ${parsed.message}`;
      }
      if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
        return `Resend API error (${response.status}): ${parsed.error}`;
      }
      if (typeof parsed.name === 'string' && parsed.name.trim().length > 0) {
        return `Resend API error (${response.status}): ${parsed.name}`;
      }
    } catch {
      // Non-JSON error body
    }
    return `Resend API error (${response.status}): ${text.slice(0, 300)}`;
  } catch {
    return fallback;
  }
}

export async function verifySvixSignature(params: {
  rawBody: string;
  svixId: string;
  svixTimestamp: string;
  svixSignature: string;
  secret: string;
  nowMs?: number;
  toleranceSeconds?: number;
}): Promise<void> {
  const { rawBody, svixId, svixTimestamp, svixSignature, secret } = params;
  const nowMs = params.nowMs ?? Date.now();
  const toleranceSeconds = params.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;

  if (!svixId.trim() || !svixTimestamp.trim() || !svixSignature.trim()) {
    throw new Error('Missing required Svix webhook headers');
  }

  if (!/^\d+$/.test(svixTimestamp.trim())) {
    throw new Error('Invalid Svix webhook timestamp');
  }

  const timestampSeconds = Number(svixTimestamp.trim());
  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
    throw new Error('Svix webhook timestamp outside replay tolerance window');
  }

  const secretBody = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  let secretBytes: Uint8Array;
  try {
    secretBytes = decodeBase64(secretBody);
  } catch {
    throw new Error('Invalid RESEND_WEBHOOK_SECRET encoding');
  }

  if (secretBytes.length === 0) {
    throw new Error('RESEND_WEBHOOK_SECRET decoded to empty key');
  }

  const key = await crypto.subtle.importKey(
    'raw',
    secretBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  const signedContent = `${svixId}.${svixTimestamp}.${rawBody}`;
  const expectedMac = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, textEncoder.encode(signedContent)),
  );
  const expectedB64Bytes = textEncoder.encode(encodeBase64(expectedMac));

  const signatures = svixSignature.trim().split(/\s+/);
  let matched = false;

  for (const entry of signatures) {
    const commaIdx = entry.indexOf(',');
    if (commaIdx <= 0) {
      continue;
    }
    const version = entry.slice(0, commaIdx);
    const sigValue = entry.slice(commaIdx + 1);
    if (version !== 'v1' || sigValue.length === 0) {
      continue;
    }

    const candidateB64Bytes = textEncoder.encode(sigValue);
    if (timingSafeEqualBytes(expectedB64Bytes, candidateB64Bytes)) {
      matched = true;
    }
  }

  if (!matched) {
    throw new Error('Invalid Svix webhook signature');
  }
}

function mapResendEventType(payload: ResendWebhookPayload): WebhookEventType | null {
  switch (payload.type) {
    case 'email.delivered':
      return 'delivered';
    case 'email.bounced': {
      const bounceType = payload.data?.bounce?.type?.trim().toLowerCase();
      if (bounceType === 'transient' || bounceType === 'soft' || bounceType === 'undetermined') {
        return 'bounced_soft';
      }
      return 'bounced_hard';
    }
    case 'email.complained':
      return 'complained';
    case 'email.opened':
      return 'opened';
    case 'email.clicked':
      return 'clicked';
    default:
      return null;
  }
}

function extractResendRecipients(to: string[] | string | undefined): string[] {
  if (typeof to === 'string') {
    const normalized = normalizeEmail(to);
    return normalized ? [normalized] : [];
  }
  if (Array.isArray(to)) {
    return to
      .filter((entry): entry is string => typeof entry === 'string')
      .map(normalizeEmail)
      .filter((entry) => entry.length > 0);
  }
  return [];
}

export class ResendTransport implements EmailTransport {
  readonly provider = 'resend' as const;

  private readonly apiKey: string;
  private readonly webhookSecret?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;
  private readonly now: () => number;
  private readonly webhookToleranceSeconds: number;

  constructor(options: ResendTransportOptions) {
    if (!options.apiKey || !options.apiKey.trim()) {
      throw new Error('ResendTransport requires a non-empty apiKey');
    }
    this.apiKey = options.apiKey.trim();
    this.webhookSecret = options.webhookSecret?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_RESEND_API_BASE_URL).replace(/\/+$/, '');
    this.now = options.now ?? (() => Date.now());
    this.webhookToleranceSeconds =
      options.webhookToleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  }

  async sendSingle(email: OutboundEmail): Promise<SendResult> {
    const url = `${this.apiBaseUrl}/emails`;
    const body = JSON.stringify(toResendPayload(email));

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': email.idempotencyKey,
        },
        body,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: `Resend network error: ${message}`,
      };
    }

    if (!response.ok) {
      return {
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: isRetryableHttpStatus(response.status),
        error: await extractErrorMessage(response),
      };
    }

    try {
      const data = (await response.json()) as { id?: unknown };
      if (typeof data.id === 'string' && data.id.length > 0) {
        return {
          idempotencyKey: email.idempotencyKey,
          ok: true,
          providerMessageId: data.id,
        };
      }
      return {
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: 'Resend API returned 2xx without message id',
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: `Resend API returned invalid JSON: ${message}`,
      };
    }
  }

  async sendBatch(emails: OutboundEmail[]): Promise<SendResult[]> {
    if (emails.length === 0) {
      return [];
    }

    const results: SendResult[] = [];
    for (let offset = 0; offset < emails.length; offset += RESEND_MAX_BATCH_SIZE) {
      const chunk = emails.slice(offset, offset + RESEND_MAX_BATCH_SIZE);
      const chunkResults = await this.sendBatchChunk(chunk);
      results.push(...chunkResults);
    }
    return results;
  }

  private async sendBatchChunk(chunk: OutboundEmail[]): Promise<SendResult[]> {
    const url = `${this.apiBaseUrl}/emails/batch`;
    const batchIdempotencyKey =
      chunk.length === 1 && chunk[0]
        ? chunk[0].idempotencyKey
        : `batch-${(await sha256Hex(chunk.map((item) => item.idempotencyKey).join('\n'))).slice(0, 48)}`;

    const body = JSON.stringify(chunk.map(toResendPayload));

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': batchIdempotencyKey,
        },
        body,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return chunk.map((email) => ({
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: `Resend batch network error: ${message}`,
      }));
    }

    if (!response.ok) {
      const retryable = isRetryableHttpStatus(response.status);
      const error = await extractErrorMessage(response);
      return chunk.map((email) => ({
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable,
        error,
      }));
    }

    let parsed: {
      data?: Array<{ id?: unknown; error?: unknown; message?: unknown }>;
      errors?: Array<{ index?: unknown; message?: unknown }>;
    };
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return chunk.map((email) => ({
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: `Resend batch API returned invalid JSON: ${message}`,
      }));
    }

    if (!Array.isArray(parsed.data)) {
      return chunk.map((email) => ({
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: 'Resend batch API returned unexpected response shape',
      }));
    }

    const errorsByIndex = new Map<number, string>();
    if (Array.isArray(parsed.errors)) {
      for (const entry of parsed.errors) {
        if (typeof entry.index === 'number' && typeof entry.message === 'string') {
          errorsByIndex.set(entry.index, entry.message);
        }
      }
    }

    return chunk.map((email, index): SendResult => {
      const indexedError = errorsByIndex.get(index);
      if (indexedError) {
        return {
          idempotencyKey: email.idempotencyKey,
          ok: false,
          retryable: false,
          error: indexedError,
        };
      }

      const item = parsed.data?.[index];
      if (item && typeof item.id === 'string' && item.id.length > 0) {
        return {
          idempotencyKey: email.idempotencyKey,
          ok: true,
          providerMessageId: item.id,
        };
      }

      if (item && typeof item.message === 'string' && item.message.length > 0) {
        return {
          idempotencyKey: email.idempotencyKey,
          ok: false,
          retryable: false,
          error: item.message,
        };
      }

      if (item && typeof item.error === 'string' && item.error.length > 0) {
        return {
          idempotencyKey: email.idempotencyKey,
          ok: false,
          retryable: false,
          error: item.error,
        };
      }

      return {
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: `Resend batch response missing item at index ${index}`,
      };
    });
  }

  async verifyAndParseWebhook(request: Request): Promise<ParsedWebhookResult> {
    if (!this.webhookSecret) {
      throw new Error('ResendTransport webhookSecret is required to verify webhooks');
    }

    const rawBody = await request.text();
    const svixId = request.headers.get('svix-id') ?? '';
    const svixTimestamp = request.headers.get('svix-timestamp') ?? '';
    const svixSignature = request.headers.get('svix-signature') ?? '';

    await verifySvixSignature({
      rawBody,
      svixId,
      svixTimestamp,
      svixSignature,
      secret: this.webhookSecret,
      nowMs: this.now(),
      toleranceSeconds: this.webhookToleranceSeconds,
    });

    let payload: ResendWebhookPayload;
    try {
      payload = JSON.parse(rawBody) as ResendWebhookPayload;
    } catch {
      throw new Error('Invalid JSON in Resend webhook payload');
    }

    const eventType = mapResendEventType(payload);
    if (!eventType) {
      return { kind: 'ignore' };
    }

    const providerMessageId =
      typeof payload.data?.email_id === 'string' && payload.data.email_id.length > 0
        ? payload.data.email_id
        : undefined;

    const recipients = extractResendRecipients(payload.data?.to);

    if (recipients.length <= 1) {
      const event: NormalizedWebhookEvent = {
        provider: 'resend',
        providerEventId: svixId,
        eventType,
        providerMessageId,
        recipientEmail: recipients[0],
        rawPayload: payload,
      };
      return { kind: 'events', events: [event] };
    }

    const events: NormalizedWebhookEvent[] = recipients.map((recipientEmail) => ({
      provider: 'resend',
      providerEventId: `${svixId}:${recipientEmail}`,
      eventType,
      providerMessageId,
      recipientEmail,
      rawPayload: payload,
    }));

    return { kind: 'events', events };
  }
}
