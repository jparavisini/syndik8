import { describe, expect, it, vi } from 'vitest';
import type { Syndik8Config, Syndik8Env } from '../src/config.js';
import { createTransport } from '../src/transports/factory.js';
import type { OutboundEmail } from '../src/transports/interface.js';
import { ResendTransport } from '../src/transports/resend.js';
import {
  SesTransport,
  type SnsMessage,
  buildRawMimeMessage,
  buildSnsCanonicalString,
  extractSpkiFromPem,
  signAwsV4Request,
} from '../src/transports/ses.js';
import { requireDefined } from './helpers/assert.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function computeSvixSignature(params: {
  secret: string;
  svixId: string;
  svixTimestamp: string;
  rawBody: string;
}): Promise<string> {
  const secretRaw = params.secret.startsWith('whsec_')
    ? params.secret.slice('whsec_'.length)
    : params.secret;
  const keyBytes = base64ToBytes(secretRaw);
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signed = `${params.svixId}.${params.svixTimestamp}.${params.rawBody}`;
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(signed));
  return `v1,${bytesToBase64(new Uint8Array(sig))}`;
}

function derEncodeLength(len: number): Uint8Array {
  if (len < 0x80) {
    return new Uint8Array([len]);
  }
  const bytes: number[] = [];
  let remaining = len;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Uint8Array): Uint8Array {
  const len = derEncodeLength(content.length);
  const out = new Uint8Array(1 + len.length + content.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(content, 1 + len.length);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function buildMinimalX509PemFromSpki(spkiDer: Uint8Array, includeV3Version = true): string {
  const versionField = includeV3Version
    ? derTag(0xa0, derTag(0x02, new Uint8Array([0x02]))) // [0] INTEGER 2 (v3)
    : new Uint8Array(0);
  const serialNumber = derTag(0x02, new Uint8Array([0x01]));
  const sigAlg = derTag(0x30, new Uint8Array([0x05, 0x00]));
  const issuer = derTag(0x30, new Uint8Array(0));
  const validity = derTag(0x30, new Uint8Array(0));
  const subject = derTag(0x30, new Uint8Array(0));

  const tbsCertificate = derTag(
    0x30,
    concatBytes(versionField, serialNumber, sigAlg, issuer, validity, subject, spkiDer),
  );
  const signatureValue = derTag(0x03, new Uint8Array([0x00, 0x01]));
  const certDer = derTag(0x30, concatBytes(tbsCertificate, sigAlg, signatureValue));
  const b64 = bytesToBase64(certDer);
  const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64;
  return `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`;
}

function makeSampleEmail(overrides: Partial<OutboundEmail> = {}): OutboundEmail {
  return {
    idempotencyKey: 'deliv-123',
    from: 'Joe Paravisini <newsletter@joeparavisini.com>',
    to: 'ada@example.com',
    replyTo: 'joe@joeparavisini.com',
    subject: 'Issue #1: Building syndik8',
    html: '<p>Hello <strong>Ada</strong></p>',
    text: 'Hello Ada',
    headers: {
      'List-Unsubscribe': '<https://joeparavisini.com/newsletter/unsubscribe?token=tok1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      Precedence: 'bulk',
    },
    tags: {
      send_id: 'send-1',
      subscriber_id: 'sub-1',
    },
    ...overrides,
  };
}

function makeBaseConfig(provider: 'resend' | 'ses'): Syndik8Config {
  return {
    publication: {
      name: 'Joe Paravisini',
      siteUrl: 'https://joeparavisini.com',
      publicBaseUrl: 'https://joeparavisini.com/newsletter',
      fromName: 'Joe Paravisini',
      fromEmail: 'newsletter@joeparavisini.com',
      ownerEmail: 'joe@joeparavisini.com',
    },
    transport: {
      provider,
    },
  };
}

function makeBaseEnv(overrides: Partial<Syndik8Env> = {}): Syndik8Env {
  return {
    DB: {} as D1Database,
    ADMIN_API_KEY: 'admin-key',
    SIGNING_SECRET: 'signing-secret-at-least-32-bytes-long',
    ...overrides,
  };
}

describe('ResendTransport', () => {
  it('sendSingle sends POST /emails with auth, idempotency key, reply_to, headers, and tags', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: 're_msg_001' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const transport = new ResendTransport({
      apiKey: 're_test_key',
      fetchImpl: fetchMock,
    });

    const result = await transport.sendSingle(makeSampleEmail());
    expect(result).toEqual({
      idempotencyKey: 'deliv-123',
      ok: true,
      providerMessageId: 're_msg_001',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = requireDefined(fetchMock.mock.calls[0], 'fetchMock.mock.calls[0]');
    expect(url).toBe('https://api.resend.com/emails');
    expect(init?.method).toBe('POST');
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer re_test_key');
    expect(headers['Idempotency-Key']).toBe('deliv-123');

    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.from).toBe('Joe Paravisini <newsletter@joeparavisini.com>');
    expect(body.to).toEqual(['ada@example.com']);
    expect(body.reply_to).toBe('joe@joeparavisini.com');
    expect(body.headers).toEqual({
      'List-Unsubscribe': '<https://joeparavisini.com/newsletter/unsubscribe?token=tok1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      Precedence: 'bulk',
    });
    expect(body.tags).toEqual([
      { name: 'send_id', value: 'send-1' },
      { name: 'subscriber_id', value: 'sub-1' },
    ]);
  });

  it('sendSingle classifies 429/5xx/network as retryable and 4xx validation as non-retryable', async () => {
    const cases: Array<{ status?: number; throwErr?: boolean; expectedRetryable: boolean }> = [
      { status: 429, expectedRetryable: true },
      { status: 500, expectedRetryable: true },
      { status: 503, expectedRetryable: true },
      { throwErr: true, expectedRetryable: true },
      { status: 400, expectedRetryable: false },
      { status: 401, expectedRetryable: false },
      { status: 422, expectedRetryable: false },
    ];

    for (const testCase of cases) {
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
        if (testCase.throwErr) {
          throw new Error('socket hang up');
        }
        return new Response(JSON.stringify({ message: `err ${testCase.status}` }), {
          status: testCase.status,
          headers: { 'content-type': 'application/json' },
        });
      });

      const transport = new ResendTransport({ apiKey: 're_test_key', fetchImpl: fetchMock });
      const res = await transport.sendSingle(makeSampleEmail());
      expect(res.ok).toBe(false);
      expect(res.retryable).toBe(testCase.expectedRetryable);
      expect(res.error).toBeTruthy();
    }
  });

  it('sendBatch chunks >100 emails, preserves per-email headers, and maps IDs and errors', async () => {
    const calls: Array<{ url: string; count: number; items: Array<Record<string, unknown>> }> = [];

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const items = JSON.parse(String(init?.body)) as Array<Record<string, unknown>>;
      const batchIdx = calls.length;
      calls.push({ url: String(input), count: items.length, items });

      if (batchIdx === 2) {
        // Simulate partial validation error on item index 1 in the final chunk
        return new Response(
          JSON.stringify({
            data: items.map((_, i) => (i === 1 ? {} : { id: `re_b${batchIdx}_${i}` })),
            errors: [{ index: 1, message: 'Invalid recipient email' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          data: items.map((_, i) => ({ id: `re_b${batchIdx}_${i}` })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const emails = Array.from({ length: 205 }, (_, i) =>
      makeSampleEmail({
        idempotencyKey: `key-${i}`,
        to: `user${i}@example.com`,
        headers: {
          'List-Unsubscribe': `<https://joeparavisini.com/newsletter/unsubscribe?token=u${i}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
    );

    const transport = new ResendTransport({ apiKey: 're_test_key', fetchImpl: fetchMock });
    const results = await transport.sendBatch(emails);

    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.count)).toEqual([100, 100, 5]);
    const firstCall = requireDefined(calls[0], 'calls[0]');
    expect(firstCall.url).toBe('https://api.resend.com/emails/batch');
    const firstItem = requireDefined(firstCall.items[0], 'calls[0].items[0]');
    expect((firstItem.headers as Record<string, string>)['List-Unsubscribe']).toBe(
      '<https://joeparavisini.com/newsletter/unsubscribe?token=u0>',
    );
    const item42 = requireDefined(firstCall.items[42], 'calls[0].items[42]');
    expect((item42.headers as Record<string, string>)['List-Unsubscribe']).toBe(
      '<https://joeparavisini.com/newsletter/unsubscribe?token=u42>',
    );

    expect(results).toHaveLength(205);
    expect(results[0]).toEqual({
      idempotencyKey: 'key-0',
      ok: true,
      providerMessageId: 're_b0_0',
    });
    expect(results[200]).toEqual({
      idempotencyKey: 'key-200',
      ok: true,
      providerMessageId: 're_b2_0',
    });
    expect(results[201]).toEqual({
      idempotencyKey: 'key-201',
      ok: false,
      retryable: false,
      error: 'Invalid recipient email',
    });
    expect(results[204]).toEqual({
      idempotencyKey: 'key-204',
      ok: true,
      providerMessageId: 're_b2_4',
    });
  });

  it('sendBatch classifies chunk-level 429 as retryable and 422 as non-retryable', async () => {
    const emails = [
      makeSampleEmail({ idempotencyKey: 'k1' }),
      makeSampleEmail({ idempotencyKey: 'k2' }),
    ];

    const rateLimited = new ResendTransport({
      apiKey: 're_test',
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ message: 'rate limit' }), { status: 429 }),
        ),
    });
    const res429 = await rateLimited.sendBatch(emails);
    expect(res429.every((r) => !r.ok && r.retryable === true)).toBe(true);

    const invalid = new ResendTransport({
      apiKey: 're_test',
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ message: 'validation error' }), { status: 422 }),
        ),
    });
    const res422 = await invalid.sendBatch(emails);
    expect(res422.every((r) => !r.ok && r.retryable === false)).toBe(true);
  });

  it('verifyAndParseWebhook verifies Svix HMAC-SHA256 (including rotated keys) and maps events', async () => {
    const secretBytes = encoder.encode('super-secret-svix-signing-key-32b');
    const webhookSecret = `whsec_${bytesToBase64(secretBytes)}`;
    const nowMs = 1_700_000_000_000;
    const svixTimestamp = String(Math.floor(nowMs / 1000) - 30);

    const transport = new ResendTransport({
      apiKey: 're_test',
      webhookSecret,
      now: () => nowMs,
    });

    const eventCases: Array<{
      resendType: string;
      bounceType?: string;
      expectedType: string | 'ignore';
    }> = [
      { resendType: 'email.delivered', expectedType: 'delivered' },
      { resendType: 'email.bounced', bounceType: 'Permanent', expectedType: 'bounced_hard' },
      { resendType: 'email.bounced', bounceType: 'Transient', expectedType: 'bounced_soft' },
      { resendType: 'email.bounced', bounceType: 'soft', expectedType: 'bounced_soft' },
      { resendType: 'email.bounced', expectedType: 'bounced_hard' },
      { resendType: 'email.complained', expectedType: 'complained' },
      { resendType: 'email.opened', expectedType: 'opened' },
      { resendType: 'email.clicked', expectedType: 'clicked' },
      { resendType: 'email.sent', expectedType: 'ignore' },
    ];

    for (const [i, tc] of eventCases.entries()) {
      const svixId = `msg_svix_${i}`;
      const payload = {
        type: tc.resendType,
        created_at: '2026-01-01T00:00:00Z',
        data: {
          email_id: `re_email_${i}`,
          to: ['ADA@Example.COM'],
          ...(tc.bounceType ? { bounce: { type: tc.bounceType } } : {}),
        },
      };
      const rawBody = JSON.stringify(payload);
      const validSig = await computeSvixSignature({
        secret: webhookSecret,
        svixId,
        svixTimestamp,
        rawBody,
      });

      // Include a stale rotated signature before the valid signature
      const request = new Request('https://example.com/webhooks/resend', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'svix-id': svixId,
          'svix-timestamp': svixTimestamp,
          'svix-signature': `v1,aW52YWxpZHNpZw== ${validSig} v2,ignored`,
        },
        body: rawBody,
      });

      const parsed = await transport.verifyAndParseWebhook(request);
      if (tc.expectedType === 'ignore') {
        expect(parsed).toEqual({ kind: 'ignore' });
      } else {
        expect(parsed.kind).toBe('events');
        if (parsed.kind === 'events') {
          expect(parsed.events).toHaveLength(1);
          expect(parsed.events[0]).toMatchObject({
            provider: 'resend',
            providerEventId: svixId,
            eventType: tc.expectedType,
            providerMessageId: `re_email_${i}`,
            recipientEmail: 'ada@example.com',
          });
        }
      }
    }
  });

  it('verifyAndParseWebhook rejects invalid, tampered, missing, and expired Svix signatures', async () => {
    const webhookSecret = `whsec_${bytesToBase64(encoder.encode('test-secret-key-bytes-123456'))}`;
    const nowMs = 1_700_000_000_000;
    const transport = new ResendTransport({
      apiKey: 're_test',
      webhookSecret,
      now: () => nowMs,
    });

    const rawBody = JSON.stringify({
      type: 'email.delivered',
      data: { email_id: 're_1', to: ['ada@example.com'] },
    });

    const goodTs = String(Math.floor(nowMs / 1000));
    const goodSig = await computeSvixSignature({
      secret: webhookSecret,
      svixId: 'msg_1',
      svixTimestamp: goodTs,
      rawBody,
    });

    // Invalid signature
    await expect(
      transport.verifyAndParseWebhook(
        new Request('https://example.com/webhooks/resend', {
          method: 'POST',
          headers: {
            'svix-id': 'msg_1',
            'svix-timestamp': goodTs,
            'svix-signature': 'v1,ZmFrZXNpZ25hdHVyZQ==',
          },
          body: rawBody,
        }),
      ),
    ).rejects.toThrow(/Invalid Svix webhook signature/);

    // Tampered body with previously valid signature
    await expect(
      transport.verifyAndParseWebhook(
        new Request('https://example.com/webhooks/resend', {
          method: 'POST',
          headers: {
            'svix-id': 'msg_1',
            'svix-timestamp': goodTs,
            'svix-signature': goodSig,
          },
          body: rawBody.replace('ada@example.com', 'evil@example.com'),
        }),
      ),
    ).rejects.toThrow(/Invalid Svix webhook signature/);

    // Expired timestamp (> 5 minutes old)
    const expiredTs = String(Math.floor(nowMs / 1000) - 301);
    const expiredSig = await computeSvixSignature({
      secret: webhookSecret,
      svixId: 'msg_old',
      svixTimestamp: expiredTs,
      rawBody,
    });
    await expect(
      transport.verifyAndParseWebhook(
        new Request('https://example.com/webhooks/resend', {
          method: 'POST',
          headers: {
            'svix-id': 'msg_old',
            'svix-timestamp': expiredTs,
            'svix-signature': expiredSig,
          },
          body: rawBody,
        }),
      ),
    ).rejects.toThrow(/replay tolerance window/);

    // Future timestamp (> 5 minutes ahead)
    const futureTs = String(Math.floor(nowMs / 1000) + 305);
    const futureSig = await computeSvixSignature({
      secret: webhookSecret,
      svixId: 'msg_future',
      svixTimestamp: futureTs,
      rawBody,
    });
    await expect(
      transport.verifyAndParseWebhook(
        new Request('https://example.com/webhooks/resend', {
          method: 'POST',
          headers: {
            'svix-id': 'msg_future',
            'svix-timestamp': futureTs,
            'svix-signature': futureSig,
          },
          body: rawBody,
        }),
      ),
    ).rejects.toThrow(/replay tolerance window/);

    // Missing headers
    await expect(
      transport.verifyAndParseWebhook(
        new Request('https://example.com/webhooks/resend', {
          method: 'POST',
          body: rawBody,
        }),
      ),
    ).rejects.toThrow(/Missing required Svix/);
  });
});

describe('SesTransport', () => {
  it('signAwsV4Request matches the official AWS Signature Version 4 test vector', async () => {
    const signed = await signAwsV4Request({
      method: 'GET',
      url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        Host: 'iam.amazonaws.com',
      },
      body: '',
      region: 'us-east-1',
      service: 'iam',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      date: new Date('2015-08-30T12:36:00Z'),
      includePayloadHashHeader: false,
    });

    expect(signed.amzDate).toBe('20150830T123600Z');
    expect(signed.signedHeaders).toBe('content-type;host;x-amz-date');
    expect(signed.signature).toBe(
      '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    );
    expect(signed.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    );
  });

  it('buildRawMimeMessage creates RFC 5322 multipart/alternative MIME with UTF-8 encoding and header injection defense', () => {
    const email = makeSampleEmail({
      from: 'José García <newsletter@joeparavisini.com>',
      subject: 'Café & 日本語 🚀 — Issue #2\r\nBcc: attacker@evil.com',
      text: 'Plain text body — café 🚀',
      html: '<p>HTML body — café 🚀</p>',
      headers: {
        'List-Unsubscribe':
          '<https://joeparavisini.com/newsletter/unsubscribe?token=abc>\r\nX-Injected: bad',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        Precedence: 'bulk',
        'Content-Type': 'text/evil', // must be ignored (reserved)
      },
    });

    const mime = buildRawMimeMessage(email, 'test_boundary_123');

    // No injected Bcc or X-Injected header line
    expect(mime).not.toContain('\r\nBcc:');
    expect(mime).not.toContain('\r\nX-Injected:');
    expect(mime).not.toContain('Content-Type: text/evil');

    // Non-ASCII From display name & Subject RFC 2047 encoded
    expect(mime).toContain('From: =?UTF-8?B?');
    expect(mime).toContain('<newsletter@joeparavisini.com>');
    expect(mime).toContain('To: ada@example.com');
    expect(mime).toContain('Reply-To: joe@joeparavisini.com');
    expect(mime).toContain('Subject: =?UTF-8?B?');
    expect(mime).toContain('MIME-Version: 1.0');
    expect(mime).toContain(
      'List-Unsubscribe: <https://joeparavisini.com/newsletter/unsubscribe?token=abc>',
    );
    expect(mime).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    expect(mime).toContain('Precedence: bulk');
    expect(mime).toContain('Content-Type: multipart/alternative; boundary="test_boundary_123"');

    // Decode text/plain and text/html parts and verify exact UTF-8 round-trip
    const parts = mime.split('--test_boundary_123');
    expect(parts.length).toBeGreaterThanOrEqual(3);
    const plainPart = requireDefined(parts[1], 'plainPart');
    const htmlPart = requireDefined(parts[2], 'htmlPart');

    const plainBodyB64 = requireDefined(plainPart.split('\r\n\r\n')[1], 'plainBodyB64').trim();
    const htmlBodyB64 = requireDefined(htmlPart.split('\r\n\r\n')[1], 'htmlBodyB64').trim();

    expect(decoder.decode(base64ToBytes(plainBodyB64))).toBe('Plain text body — café 🚀');
    expect(decoder.decode(base64ToBytes(htmlBodyB64))).toBe('<p>HTML body — café 🚀</p>');
  });

  it('sendSingle calls SES v2 REST API with SigV4 headers, Raw MIME, ConfigurationSetName, and EmailTags', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ MessageId: 'ses-msg-999' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const transport = new SesTransport({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      snsTopicArn: 'arn:aws:sns:us-east-1:123456789012:ses-events',
      configurationSetName: 'syndik8-config-set',
      fetchImpl: fetchMock,
      now: () => new Date('2026-05-01T10:00:00Z'),
    });

    const result = await transport.sendSingle(makeSampleEmail());
    expect(result).toEqual({
      idempotencyKey: 'deliv-123',
      ok: true,
      providerMessageId: 'ses-msg-999',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = requireDefined(fetchMock.mock.calls[0], 'fetchMock.mock.calls[0]');
    expect(url).toBe('https://email.us-east-1.amazonaws.com/v2/email/outbound-emails');
    expect(init?.method).toBe('POST');

    const headers = init?.headers as Record<string, string>;
    expect(headers.host).toBe('email.us-east-1.amazonaws.com');
    expect(headers['x-amz-date']).toBe('20260501T100000Z');
    expect(headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20260501\/us-east-1\/ses\/aws4_request, SignedHeaders=.*, Signature=[0-9a-f]{64}$/,
    );

    const payload = JSON.parse(String(init?.body)) as {
      FromEmailAddress: string;
      Destination: { ToAddresses: string[] };
      Content: { Raw: { Data: string } };
      ConfigurationSetName: string;
      EmailTags: Array<{ Name: string; Value: string }>;
    };
    expect(payload.FromEmailAddress).toBe('Joe Paravisini <newsletter@joeparavisini.com>');
    expect(payload.Destination.ToAddresses).toEqual(['ada@example.com']);
    expect(payload.ConfigurationSetName).toBe('syndik8-config-set');
    expect(payload.EmailTags).toEqual([
      { Name: 'send_id', Value: 'send-1' },
      { Name: 'subscriber_id', Value: 'sub-1' },
    ]);

    const decodedMime = decoder.decode(base64ToBytes(payload.Content.Raw.Data));
    expect(decodedMime).toContain(
      'List-Unsubscribe: <https://joeparavisini.com/newsletter/unsubscribe?token=tok1>',
    );
    expect(decodedMime).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
  });

  it('sendSingle classifies SES 429/5xx/Throttling/network as retryable and 4xx validation/rejection as non-retryable', async () => {
    const cases: Array<{
      status?: number;
      body?: string;
      throwErr?: boolean;
      expectedRetryable: boolean;
    }> = [
      {
        status: 429,
        body: JSON.stringify({ message: 'TooManyRequestsException' }),
        expectedRetryable: true,
      },
      {
        status: 500,
        body: JSON.stringify({ message: 'InternalFailure' }),
        expectedRetryable: true,
      },
      {
        status: 400,
        body: JSON.stringify({ message: 'Throttling: Maximum sending rate exceeded' }),
        expectedRetryable: true,
      },
      { throwErr: true, expectedRetryable: true },
      {
        status: 400,
        body: JSON.stringify({ message: 'MessageRejected: Email address is not verified' }),
        expectedRetryable: false,
      },
      {
        status: 403,
        body: JSON.stringify({ message: 'InvalidSignatureException' }),
        expectedRetryable: false,
      },
    ];

    for (const tc of cases) {
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
        if (tc.throwErr) {
          throw new Error('ECONNRESET');
        }
        return new Response(tc.body ?? '', {
          status: tc.status,
          headers: { 'content-type': 'application/json' },
        });
      });

      const transport = new SesTransport({
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        region: 'us-east-1',
        fetchImpl: fetchMock,
      });

      const res = await transport.sendSingle(makeSampleEmail());
      expect(res.ok).toBe(false);
      expect(res.retryable).toBe(tc.expectedRetryable);
      expect(res.error).toBeTruthy();
    }
  });

  it('sendBatch executes bounded concurrent sendSingle calls (<= 5) and preserves order', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const seenUnsubHeaders = new Map<string, string>();

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);

      // Small async yield to let concurrent workers overlap
      await new Promise((resolve) => setTimeout(resolve, 10));

      const body = JSON.parse(String(init?.body)) as {
        Destination: { ToAddresses: string[] };
        Content: { Raw: { Data: string } };
      };
      const to = requireDefined(body.Destination.ToAddresses[0], 'ToAddresses[0]');
      const mime = decoder.decode(base64ToBytes(body.Content.Raw.Data));
      const match = /List-Unsubscribe: ([^\r\n]+)/.exec(mime);
      if (match?.[1]) {
        seenUnsubHeaders.set(to, match[1]);
      }

      inFlight -= 1;
      return new Response(JSON.stringify({ MessageId: `ses-${to}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const transport = new SesTransport({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      maxConcurrency: 20, // Must still be capped at 5
      fetchImpl: fetchMock,
    });

    const emails = Array.from({ length: 12 }, (_, i) =>
      makeSampleEmail({
        idempotencyKey: `ses-key-${i}`,
        to: `r${i}@example.com`,
        headers: {
          'List-Unsubscribe': `<https://joeparavisini.com/newsletter/unsubscribe?token=t${i}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
    );

    const results = await transport.sendBatch(emails);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(results).toHaveLength(12);
    for (let i = 0; i < 12; i += 1) {
      expect(results[i]).toEqual({
        idempotencyKey: `ses-key-${i}`,
        ok: true,
        providerMessageId: `ses-r${i}@example.com`,
      });
      expect(seenUnsubHeaders.get(`r${i}@example.com`)).toBe(
        `<https://joeparavisini.com/newsletter/unsubscribe?token=t${i}>`,
      );
    }
  });

  it('verifyAndParseWebhook verifies real RSA-SHA256 X.509 PEM signatures, rejects RSA-SHA1 v1, caches certs, and parses all SES events', async () => {
    const topicArn = 'arn:aws:sns:us-east-1:123456789012:syndik8-ses';
    const certUrl = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test123.pem';

    // Generate two real RSA keypairs: one for SignatureVersion 2 (SHA-256) and one for SignatureVersion 1 (SHA-1)
    const keyPairSha256 = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    );
    const spki256 = new Uint8Array(await crypto.subtle.exportKey('spki', keyPairSha256.publicKey));
    const certPem256 = buildMinimalX509PemFromSpki(spki256, true);

    // Also test X.509 v1 cert parsing (no optional [0] version tag)
    const certPemV1 = buildMinimalX509PemFromSpki(spki256, false);
    expect(extractSpkiFromPem(certPemV1)).toEqual(spki256);

    const keyPairSha1 = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-1',
      },
      true,
      ['sign', 'verify'],
    );
    const spkiSha1 = new Uint8Array(await crypto.subtle.exportKey('spki', keyPairSha1.publicKey));
    const certUrlSha1 = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-sha1.pem';
    const certPemSha1 = buildMinimalX509PemFromSpki(spkiSha1, true);

    const certFetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url === certUrl) {
        return new Response(certPem256, { status: 200 });
      }
      if (url === certUrlSha1) {
        return new Response(certPemSha1, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const transport = new SesTransport({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      snsTopicArn: topicArn,
      fetchImpl: certFetchMock,
    });

    async function signSns(
      partial: Omit<SnsMessage, 'Signature'>,
      version: '1' | '2' = '2',
    ): Promise<Request> {
      const msg: SnsMessage = { ...partial, Signature: '' };
      const canonical = buildSnsCanonicalString(msg);
      const privKey = version === '2' ? keyPairSha256.privateKey : keyPairSha1.privateKey;
      const sigBuf = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        privKey,
        encoder.encode(canonical),
      );
      msg.Signature = bytesToBase64(new Uint8Array(sigBuf));
      return new Request('https://example.com/webhooks/ses', {
        method: 'POST',
        headers: { 'content-type': 'text/plain; charset=UTF-8' },
        body: JSON.stringify(msg),
      });
    }

    // 1. Reject SignatureVersion 1 (RSA-SHA1, disallowed)
    const subReqV1 = await signSns(
      {
        Type: 'SubscriptionConfirmation',
        MessageId: 'sns-sub-v1',
        Token: 'confirm-token-v1',
        TopicArn: topicArn,
        Message: 'You have chosen to subscribe to the topic',
        SubscribeURL:
          'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=test&Token=confirm-token-v1',
        Timestamp: '2026-05-01T10:00:00.000Z',
        SignatureVersion: '1',
        SigningCertURL: certUrlSha1,
      },
      '1',
    );
    await expect(transport.verifyAndParseWebhook(subReqV1)).rejects.toThrow(
      'Unsupported SNS SignatureVersion: 1',
    );

    // 1b. SubscriptionConfirmation (RSA-SHA256, SignatureVersion 2)
    const subReq = await signSns(
      {
        Type: 'SubscriptionConfirmation',
        MessageId: 'sns-sub-1',
        Token: 'confirm-token-abc',
        TopicArn: topicArn,
        Message: 'You have chosen to subscribe to the topic',
        SubscribeURL:
          'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=test&Token=confirm-token-abc',
        Timestamp: '2026-05-01T10:00:00.000Z',
        SignatureVersion: '2',
        SigningCertURL: certUrl,
      },
      '2',
    );
    const subRes = await transport.verifyAndParseWebhook(subReq);
    expect(subRes).toEqual({
      kind: 'confirm_subscription',
      subscribeUrl:
        'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=test&Token=confirm-token-abc',
    });

    // 2. All SES Notification event types (RSA-SHA256, SignatureVersion 2)
    const sesCases: Array<{
      id: string;
      sesPayload: Record<string, unknown>;
      expectedType: string | 'ignore';
      expectedEmail?: string;
    }> = [
      {
        id: 'sns-bounce-hard',
        sesPayload: {
          notificationType: 'Bounce',
          mail: { messageId: 'ses-m1', destination: ['hard@example.com'] },
          bounce: {
            bounceType: 'Permanent',
            bouncedRecipients: [{ emailAddress: 'HARD@Example.com' }],
          },
        },
        expectedType: 'bounced_hard',
        expectedEmail: 'hard@example.com',
      },
      {
        id: 'sns-bounce-soft',
        sesPayload: {
          eventType: 'Bounce',
          mail: { messageId: 'ses-m2', destination: ['soft@example.com'] },
          bounce: {
            bounceType: 'Transient',
            bouncedRecipients: [{ emailAddress: 'soft@example.com' }],
          },
        },
        expectedType: 'bounced_soft',
        expectedEmail: 'soft@example.com',
      },
      {
        id: 'sns-bounce-undetermined',
        sesPayload: {
          eventType: 'Bounce',
          mail: { messageId: 'ses-m3', destination: ['undet@example.com'] },
          bounce: {
            bounceType: 'Undetermined',
            bouncedRecipients: [{ emailAddress: 'undet@example.com' }],
          },
        },
        expectedType: 'bounced_soft',
        expectedEmail: 'undet@example.com',
      },
      {
        id: 'sns-complaint',
        sesPayload: {
          eventType: 'Complaint',
          mail: { messageId: 'ses-m4', destination: ['comp@example.com'] },
          complaint: {
            complainedRecipients: [{ emailAddress: 'comp@example.com' }],
          },
        },
        expectedType: 'complained',
        expectedEmail: 'comp@example.com',
      },
      {
        id: 'sns-delivery',
        sesPayload: {
          eventType: 'Delivery',
          mail: { messageId: 'ses-m5', destination: ['deliv@example.com'] },
          delivery: { recipients: ['deliv@example.com'] },
        },
        expectedType: 'delivered',
        expectedEmail: 'deliv@example.com',
      },
      {
        id: 'sns-open',
        sesPayload: {
          eventType: 'Open',
          mail: { messageId: 'ses-m6', destination: ['open@example.com'] },
        },
        expectedType: 'opened',
        expectedEmail: 'open@example.com',
      },
      {
        id: 'sns-click',
        sesPayload: {
          eventType: 'Click',
          mail: { messageId: 'ses-m7', destination: ['click@example.com'] },
        },
        expectedType: 'clicked',
        expectedEmail: 'click@example.com',
      },
      {
        id: 'sns-send-ignored',
        sesPayload: {
          eventType: 'Send',
          mail: { messageId: 'ses-m8', destination: ['send@example.com'] },
        },
        expectedType: 'ignore',
      },
    ];

    for (const tc of sesCases) {
      const req = await signSns(
        {
          Type: 'Notification',
          MessageId: tc.id,
          TopicArn: topicArn,
          Subject: 'Amazon SES Email Event Notification',
          Message: JSON.stringify(tc.sesPayload),
          Timestamp: '2026-05-01T10:01:00.000Z',
          SignatureVersion: '2',
          SigningCertURL: certUrl,
        },
        '2',
      );
      const parsed = await transport.verifyAndParseWebhook(req);
      if (tc.expectedType === 'ignore') {
        expect(parsed).toEqual({ kind: 'ignore' });
      } else {
        expect(parsed.kind).toBe('events');
        if (parsed.kind === 'events') {
          expect(parsed.events).toHaveLength(1);
          expect(parsed.events[0]).toMatchObject({
            provider: 'ses',
            providerEventId: tc.id,
            eventType: tc.expectedType,
            recipientEmail: tc.expectedEmail,
          });
        }
      }
    }

    // Verify cert caching: only certUrl (v2) fetched once; v1 rejected before fetching certUrlSha1
    expect(certFetchMock).toHaveBeenCalledTimes(1);

    // 3. Multi-recipient bounce emits one normalized event per recipient with unique providerEventId
    const multiBounceReq = await signSns(
      {
        Type: 'Notification',
        MessageId: 'sns-multi-bounce',
        TopicArn: topicArn,
        Message: JSON.stringify({
          eventType: 'Bounce',
          mail: { messageId: 'ses-m-multi', destination: ['a@example.com', 'b@example.com'] },
          bounce: {
            bounceType: 'Permanent',
            bouncedRecipients: [
              { emailAddress: 'A@Example.com' },
              { emailAddress: 'B@Example.com' },
            ],
          },
        }),
        Timestamp: '2026-05-01T10:02:00.000Z',
        SignatureVersion: '2',
        SigningCertURL: certUrl,
      },
      '2',
    );
    const multiBounceRes = await transport.verifyAndParseWebhook(multiBounceReq);
    expect(multiBounceRes.kind).toBe('events');
    if (multiBounceRes.kind === 'events') {
      expect(multiBounceRes.events).toHaveLength(2);
      expect(multiBounceRes.events.map((e) => e.providerEventId)).toEqual([
        'sns-multi-bounce:a@example.com',
        'sns-multi-bounce:b@example.com',
      ]);
      expect(multiBounceRes.events.every((e) => e.eventType === 'bounced_hard')).toBe(true);
    }

    // 4. UnsubscribeConfirmation returns ignore
    const unsubConfReq = await signSns(
      {
        Type: 'UnsubscribeConfirmation',
        MessageId: 'sns-unsub-1',
        Token: 'tok-unsub',
        TopicArn: topicArn,
        Message: 'You have chosen to deactivate subscription',
        SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription',
        Timestamp: '2026-05-01T10:03:00.000Z',
        SignatureVersion: '2',
        SigningCertURL: certUrl,
      },
      '2',
    );
    expect(await transport.verifyAndParseWebhook(unsubConfReq)).toEqual({ kind: 'ignore' });
    // Still only 1 cert fetch!
    expect(certFetchMock).toHaveBeenCalledTimes(1);
  });

  it('verifyAndParseWebhook rejects spoofed TopicArn, untrusted SigningCertURL, tampered signatures, and untrusted SubscribeURL', async () => {
    const topicArn = 'arn:aws:sns:us-east-1:123456789012:syndik8-ses';
    const validVerifier = vi.fn().mockResolvedValue(true);

    const transport = new SesTransport({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      snsTopicArn: topicArn,
      verifySnsSignature: validVerifier,
    });

    const baseNotification: SnsMessage = {
      Type: 'Notification',
      MessageId: 'sns-sec-1',
      TopicArn: topicArn,
      Message: JSON.stringify({
        eventType: 'Delivery',
        mail: { messageId: 'm1', destination: ['ada@example.com'] },
      }),
      Timestamp: '2026-05-01T10:00:00.000Z',
      SignatureVersion: '2',
      Signature: 'ZmFrZQ==',
      SigningCertURL: 'https://sns.us-east-1.amazonaws.com/cert.pem',
    };

    const sendPayload = (msg: SnsMessage) =>
      transport.verifyAndParseWebhook(
        new Request('https://example.com/webhooks/ses', {
          method: 'POST',
          body: JSON.stringify(msg),
        }),
      );

    // Spoofed TopicArn
    await expect(
      sendPayload({
        ...baseNotification,
        TopicArn: 'arn:aws:sns:us-east-1:999999999999:attacker-topic',
      }),
    ).rejects.toThrow(/TopicArn/);

    // HTTP (non-HTTPS) SigningCertURL
    await expect(
      sendPayload({
        ...baseNotification,
        SigningCertURL: 'http://sns.us-east-1.amazonaws.com/cert.pem',
      }),
    ).rejects.toThrow(/HTTPS/);

    // Attacker domain
    await expect(
      sendPayload({
        ...baseNotification,
        SigningCertURL: 'https://evil.com/sns.us-east-1.amazonaws.com/cert.pem',
      }),
    ).rejects.toThrow(/Untrusted SNS SigningCertURL host/);

    // Suffix-spoofed domain
    await expect(
      sendPayload({
        ...baseNotification,
        SigningCertURL: 'https://sns.us-east-1.amazonaws.com.evil.com/cert.pem',
      }),
    ).rejects.toThrow(/Untrusted SNS SigningCertURL host/);

    // Cross-region SigningCertURL mismatch against TopicArn region
    await expect(
      sendPayload({
        ...baseNotification,
        SigningCertURL: 'https://sns.eu-west-1.amazonaws.com/cert.pem',
      }),
    ).rejects.toThrow(/Untrusted SNS SigningCertURL host/);

    // Non-.pem extension
    await expect(
      sendPayload({
        ...baseNotification,
        SigningCertURL: 'https://sns.us-east-1.amazonaws.com/cert.txt',
      }),
    ).rejects.toThrow(/\.pem/);

    // Path traversal
    await expect(
      sendPayload({
        ...baseNotification,
        SigningCertURL: 'https://sns.us-east-1.amazonaws.com/a/../cert.pem',
      }),
    ).rejects.toThrow(/\.pem/);

    // Untrusted SubscribeURL host
    await expect(
      sendPayload({
        ...baseNotification,
        Type: 'SubscriptionConfirmation',
        Token: 'tok',
        SubscribeURL: 'https://attacker.example.com/ssrf',
      }),
    ).rejects.toThrow(/Untrusted SNS SubscribeURL host/);

    // Invalid signature rejected
    const failingTransport = new SesTransport({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      snsTopicArn: topicArn,
      verifySnsSignature: async () => false,
    });
    await expect(
      failingTransport.verifyAndParseWebhook(
        new Request('https://example.com/webhooks/ses', {
          method: 'POST',
          body: JSON.stringify(baseNotification),
        }),
      ),
    ).rejects.toThrow(/Invalid SNS webhook signature/);
  });
});

describe('createTransport factory', () => {
  it('creates ResendTransport when provider is resend and required secrets are present', () => {
    const transport = createTransport(
      makeBaseConfig('resend'),
      makeBaseEnv({
        RESEND_API_KEY: 're_live_123',
        RESEND_WEBHOOK_SECRET: 'whsec_dGVzdA==',
      }),
    );
    expect(transport).toBeInstanceOf(ResendTransport);
    expect(transport.provider).toBe('resend');
  });

  it('creates SesTransport when provider is ses and required secrets are present', () => {
    const transport = createTransport(
      makeBaseConfig('ses'),
      makeBaseEnv({
        AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'secret',
        SES_REGION: 'us-east-1',
        SES_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:topic',
        SES_CONFIGURATION_SET: 'cfg-set',
      }),
    );
    expect(transport).toBeInstanceOf(SesTransport);
    expect(transport.provider).toBe('ses');
  });

  it('throws clear errors when required provider secrets are missing', () => {
    expect(() =>
      createTransport(
        makeBaseConfig('resend'),
        makeBaseEnv({ RESEND_WEBHOOK_SECRET: 'whsec_abc' }),
      ),
    ).toThrow(/RESEND_API_KEY/);

    expect(() =>
      createTransport(makeBaseConfig('resend'), makeBaseEnv({ RESEND_API_KEY: 're_123' })),
    ).toThrow(/RESEND_WEBHOOK_SECRET/);

    expect(() =>
      createTransport(
        makeBaseConfig('ses'),
        makeBaseEnv({
          AWS_SECRET_ACCESS_KEY: 'secret',
          SES_REGION: 'us-east-1',
          SES_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:topic',
        }),
      ),
    ).toThrow(/AWS_ACCESS_KEY_ID/);

    expect(() =>
      createTransport(
        makeBaseConfig('ses'),
        makeBaseEnv({
          AWS_ACCESS_KEY_ID: 'AKIA',
          SES_REGION: 'us-east-1',
          SES_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:topic',
        }),
      ),
    ).toThrow(/AWS_SECRET_ACCESS_KEY/);

    expect(() =>
      createTransport(
        makeBaseConfig('ses'),
        makeBaseEnv({
          AWS_ACCESS_KEY_ID: 'AKIA',
          AWS_SECRET_ACCESS_KEY: 'secret',
          SES_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:topic',
        }),
      ),
    ).toThrow(/SES_REGION/);

    expect(() =>
      createTransport(
        makeBaseConfig('ses'),
        makeBaseEnv({
          AWS_ACCESS_KEY_ID: 'AKIA',
          AWS_SECRET_ACCESS_KEY: 'secret',
          SES_REGION: 'us-east-1',
        }),
      ),
    ).toThrow(/SES_SNS_TOPIC_ARN/);
  });
});
