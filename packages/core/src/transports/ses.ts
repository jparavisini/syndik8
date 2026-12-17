import type {
  EmailTransport,
  NormalizedWebhookEvent,
  OutboundEmail,
  ParsedWebhookResult,
  SendResult,
} from './interface.js';

const DEFAULT_MAX_CONCURRENCY = 5;
const HARD_MAX_CONCURRENCY = 5;
const MAX_CERT_CACHE_SIZE = 32;

const textEncoder = new TextEncoder();

export interface AwsSigV4SignParams {
  method: string;
  url: string | URL;
  headers?: Record<string, string>;
  body: string | Uint8Array;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  date?: Date;
  includePayloadHashHeader?: boolean;
}

export interface AwsSigV4SignedResult {
  headers: Record<string, string>;
  authorization: string;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  amzDate: string;
  signedHeaders: string;
}

export interface SnsMessage {
  Type: string;
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: string;
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  SubscribeURL?: string;
  Token?: string;
  UnsubscribeURL?: string;
}

export interface SesTransportOptions {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  snsTopicArn?: string;
  configurationSetName?: string;
  sessionToken?: string;
  fetchImpl?: typeof fetch;
  endpoint?: string;
  maxConcurrency?: number;
  now?: () => Date;
  verifySnsSignature?: (params: {
    message: SnsMessage;
    canonicalString: string;
    certUrl: string;
  }) => Promise<boolean>;
}

interface SesNotificationPayload {
  eventType?: string;
  notificationType?: string;
  mail?: {
    messageId?: string;
    destination?: string[];
  };
  bounce?: {
    bounceType?: string;
    bounceSubType?: string;
    bouncedRecipients?: Array<{ emailAddress?: string }>;
  };
  complaint?: {
    complainedRecipients?: Array<{ emailAddress?: string }>;
  };
  delivery?: {
    recipients?: string[];
  };
}

function toBytes(input: string | Uint8Array): Uint8Array {
  return typeof input === 'string' ? textEncoder.encode(input) : input;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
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

function decodeBase64(input: string): Uint8Array {
  const cleaned = input.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function wrapBase64(b64: string, lineLength = 76): string {
  if (b64.length <= lineLength) {
    return b64;
  }
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += lineLength) {
    lines.push(b64.slice(i, i + lineLength));
  }
  return lines.join('\r\n');
}

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toBytes(data));
  return bytesToHex(new Uint8Array(digest));
}

async function hmacSha256(key: Uint8Array, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, textEncoder.encode(data));
  return new Uint8Array(signature);
}

function awsUriEncode(value: string, encodeSlash: boolean): string {
  const bytes = textEncoder.encode(value);
  let encoded = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    const isUnreserved =
      (byte >= 0x41 && byte <= 0x5a) || // A-Z
      (byte >= 0x61 && byte <= 0x7a) || // a-z
      (byte >= 0x30 && byte <= 0x39) || // 0-9
      byte === 0x2d || // -
      byte === 0x5f || // _
      byte === 0x2e || // .
      byte === 0x7e; // ~

    if (isUnreserved || (!encodeSlash && byte === 0x2f)) {
      encoded += String.fromCharCode(byte);
    } else {
      encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return encoded;
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
}

function canonicalizeUri(pathname: string): string {
  if (!pathname || pathname === '/') {
    return '/';
  }
  return pathname
    .split('/')
    .map((segment) => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        // Keep raw segment if malformed percent-encoding
      }
      return awsUriEncode(decoded, true);
    })
    .join('/');
}

function canonicalizeQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  searchParams.forEach((value, key) => {
    pairs.push([awsUriEncode(key, true), awsUriEncode(value, true)]);
  });
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) {
      return a[0] < b[0] ? -1 : 1;
    }
    if (a[1] !== b[1]) {
      return a[1] < b[1] ? -1 : 1;
    }
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export async function signAwsV4Request(params: AwsSigV4SignParams): Promise<AwsSigV4SignedResult> {
  const url = typeof params.url === 'string' ? new URL(params.url) : params.url;
  const method = params.method.toUpperCase();
  const date = params.date ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(date);
  const payloadHash = await sha256Hex(params.body);

  const normalizedHeaders = new Map<string, string>();
  if (params.headers) {
    for (const [rawKey, rawValue] of Object.entries(params.headers)) {
      const key = rawKey.trim().toLowerCase();
      if (!key) {
        continue;
      }
      normalizedHeaders.set(key, normalizeHeaderValue(rawValue));
    }
  }

  if (!normalizedHeaders.has('host')) {
    normalizedHeaders.set('host', url.host);
  }
  normalizedHeaders.set('x-amz-date', amzDate);
  if (params.includePayloadHashHeader) {
    normalizedHeaders.set('x-amz-content-sha256', payloadHash);
  }
  if (params.sessionToken) {
    normalizedHeaders.set('x-amz-security-token', normalizeHeaderValue(params.sessionToken));
  }

  const sortedKeys = Array.from(normalizedHeaders.keys()).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const canonicalHeaders = sortedKeys
    .map((key) => `${key}:${normalizedHeaders.get(key) ?? ''}\n`)
    .join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalUri = canonicalizeUri(url.pathname);
  const canonicalQueryString = canonicalizeQueryString(url.searchParams);

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const hashedCanonicalRequest = await sha256Hex(canonicalRequest);
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    hashedCanonicalRequest,
  ].join('\n');

  const kDate = await hmacSha256(textEncoder.encode(`AWS4${params.secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, params.region);
  const kService = await hmacSha256(kRegion, params.service);
  const kSigning = await hmacSha256(kService, 'aws4_request');
  const signatureBytes = await hmacSha256(kSigning, stringToSign);
  const signature = bytesToHex(signatureBytes);

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outputHeaders: Record<string, string> = {};
  for (const key of sortedKeys) {
    outputHeaders[key] = normalizedHeaders.get(key) ?? '';
  }
  outputHeaders['authorization'] = authorization;

  return {
    headers: outputHeaders,
    authorization,
    canonicalRequest,
    stringToSign,
    signature,
    amzDate,
    signedHeaders,
  };
}

function stripCrLf(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function isAsciiPrintable(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return false;
    }
  }
  return true;
}

function encodeRfc2047Utf8(value: string): string {
  const cleaned = stripCrLf(value);
  if (isAsciiPrintable(cleaned)) {
    return cleaned;
  }

  // Max encoded-word length is 75 chars: "=?UTF-8?B?" (10) + base64 (<= 60, i.e. <= 45 UTF-8 bytes) + "?=" (2) = 72
  const maxChunkBytes = 45;
  const words: string[] = [];
  let currentBytes: number[] = [];

  for (const ch of cleaned) {
    const chBytes = textEncoder.encode(ch);
    if (currentBytes.length + chBytes.length > maxChunkBytes && currentBytes.length > 0) {
      words.push(`=?UTF-8?B?${encodeBase64(new Uint8Array(currentBytes))}?=`);
      currentBytes = [];
    }
    for (let i = 0; i < chBytes.length; i += 1) {
      currentBytes.push(chBytes[i] ?? 0);
    }
  }

  if (currentBytes.length > 0) {
    words.push(`=?UTF-8?B?${encodeBase64(new Uint8Array(currentBytes))}?=`);
  }

  return words.join('\r\n ');
}

function encodeAddressHeader(address: string): string {
  const cleaned = stripCrLf(address);
  if (isAsciiPrintable(cleaned)) {
    return cleaned;
  }
  const match = /^(.*?)<([^<>]+)>$/.exec(cleaned);
  if (match) {
    const displayName = (match[1] ?? '').trim().replace(/^"(.*)"$/, '$1');
    const emailAddr = (match[2] ?? '').trim();
    if (!displayName) {
      return `<${emailAddr}>`;
    }
    return `${encodeRfc2047Utf8(displayName)} <${emailAddr}>`;
  }
  return encodeRfc2047Utf8(cleaned);
}

function extractEmailAddress(address: string): string {
  const cleaned = stripCrLf(address);
  const match = /<([^<>]+)>/.exec(cleaned);
  if (match && match[1]) {
    return match[1].trim();
  }
  return cleaned;
}

function sanitizeSesTag(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256);
  return cleaned.length > 0 ? cleaned : '_';
}

const RESERVED_MIME_HEADERS = new Set([
  'from',
  'to',
  'reply-to',
  'subject',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
]);

function isValidHeaderName(name: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name);
}

function generateBoundary(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `syndik8_${bytesToHex(bytes)}`;
}

export function buildRawMimeMessage(email: OutboundEmail, boundary?: string): string {
  const mimeBoundary = boundary ? stripCrLf(boundary) : generateBoundary();
  const lines: string[] = [
    `From: ${encodeAddressHeader(email.from)}`,
    `To: ${encodeAddressHeader(email.to)}`,
  ];

  if (email.replyTo && email.replyTo.trim().length > 0) {
    lines.push(`Reply-To: ${encodeAddressHeader(email.replyTo)}`);
  }

  lines.push(`Subject: ${encodeRfc2047Utf8(email.subject)}`);
  lines.push('MIME-Version: 1.0');

  if (email.headers) {
    for (const [rawName, rawValue] of Object.entries(email.headers)) {
      const name = stripCrLf(rawName);
      if (!name || !isValidHeaderName(name)) {
        continue;
      }
      if (RESERVED_MIME_HEADERS.has(name.toLowerCase())) {
        continue;
      }
      const value = stripCrLf(rawValue);
      lines.push(`${name}: ${value}`);
    }
  }

  lines.push(`Content-Type: multipart/alternative; boundary="${mimeBoundary}"`);
  lines.push('');

  const textB64 = wrapBase64(encodeBase64(textEncoder.encode(email.text)));
  const htmlB64 = wrapBase64(encodeBase64(textEncoder.encode(email.html)));

  lines.push(`--${mimeBoundary}`);
  lines.push('Content-Type: text/plain; charset=UTF-8');
  lines.push('Content-Transfer-Encoding: base64');
  lines.push('');
  lines.push(textB64);
  lines.push(`--${mimeBoundary}`);
  lines.push('Content-Type: text/html; charset=UTF-8');
  lines.push('Content-Transfer-Encoding: base64');
  lines.push('');
  lines.push(htmlB64);
  lines.push(`--${mimeBoundary}--`);
  lines.push('');

  return lines.join('\r\n');
}

interface DerElement {
  tag: number;
  start: number;
  contentStart: number;
  end: number;
}

function readDerElement(bytes: Uint8Array, offset: number, limit: number): DerElement {
  if (offset >= limit) {
    throw new Error('Unexpected end of ASN.1 DER data');
  }

  const start = offset;
  let pos = offset;
  const tag = bytes[pos++] ?? 0;

  if ((tag & 0x1f) === 0x1f) {
    // High-tag-number form
    while (pos < limit && ((bytes[pos] ?? 0) & 0x80) !== 0) {
      pos += 1;
    }
    pos += 1;
  }

  if (pos >= limit) {
    throw new Error('Truncated ASN.1 DER length');
  }

  const firstLen = bytes[pos++] ?? 0;
  let contentLength = 0;

  if (firstLen < 0x80) {
    contentLength = firstLen;
  } else {
    const numOctets = firstLen & 0x7f;
    if (numOctets === 0 || numOctets > 4 || pos + numOctets > limit) {
      throw new Error('Invalid ASN.1 DER length encoding');
    }
    for (let i = 0; i < numOctets; i += 1) {
      contentLength = (contentLength << 8) | (bytes[pos++] ?? 0);
    }
  }

  const contentStart = pos;
  const end = contentStart + contentLength;
  if (end > limit) {
    throw new Error('ASN.1 DER element exceeds bounds');
  }

  return { tag, start, contentStart, end };
}

export function extractSpkiFromPem(pem: string): Uint8Array {
  const publicKeyMatch = /-----BEGIN PUBLIC KEY-----([\s\S]*?)-----END PUBLIC KEY-----/.exec(pem);
  if (publicKeyMatch && publicKeyMatch[1]) {
    return decodeBase64(publicKeyMatch[1]);
  }

  const certMatch = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(pem);
  if (!certMatch || !certMatch[1]) {
    throw new Error('Invalid PEM certificate: missing BEGIN CERTIFICATE block');
  }

  const der = decodeBase64(certMatch[1]);
  const certSeq = readDerElement(der, 0, der.length);
  if (certSeq.tag !== 0x30) {
    throw new Error('Invalid X.509 certificate: outer element is not a SEQUENCE');
  }

  const tbsSeq = readDerElement(der, certSeq.contentStart, certSeq.end);
  if (tbsSeq.tag !== 0x30) {
    throw new Error('Invalid X.509 certificate: tbsCertificate is not a SEQUENCE');
  }

  let pos = tbsSeq.contentStart;
  let current = readDerElement(der, pos, tbsSeq.end);

  // Optional explicit [0] version tag (present in X.509 v2/v3)
  if (current.tag === 0xa0) {
    pos = current.end;
    current = readDerElement(der, pos, tbsSeq.end);
  }

  // Current element is serialNumber; skip serialNumber + signature + issuer + validity + subject (5 fields)
  pos = current.end;
  for (let i = 0; i < 4; i += 1) {
    const skipped = readDerElement(der, pos, tbsSeq.end);
    pos = skipped.end;
  }

  const spki = readDerElement(der, pos, tbsSeq.end);
  if (spki.tag !== 0x30) {
    throw new Error('Invalid X.509 certificate: subjectPublicKeyInfo is not a SEQUENCE');
  }

  return der.slice(spki.start, spki.end);
}

export function buildSnsCanonicalString(message: SnsMessage): string {
  const fields: Array<[string, string]> = [];

  if (message.Type === 'Notification') {
    fields.push(['Message', message.Message]);
    fields.push(['MessageId', message.MessageId]);
    if (typeof message.Subject === 'string') {
      fields.push(['Subject', message.Subject]);
    }
    fields.push(['Timestamp', message.Timestamp]);
    fields.push(['TopicArn', message.TopicArn]);
    fields.push(['Type', message.Type]);
  } else if (
    message.Type === 'SubscriptionConfirmation' ||
    message.Type === 'UnsubscribeConfirmation'
  ) {
    fields.push(['Message', message.Message]);
    fields.push(['MessageId', message.MessageId]);
    fields.push(['SubscribeURL', message.SubscribeURL ?? '']);
    fields.push(['Timestamp', message.Timestamp]);
    fields.push(['Token', message.Token ?? '']);
    fields.push(['TopicArn', message.TopicArn]);
    fields.push(['Type', message.Type]);
  } else {
    throw new Error(`Unsupported SNS message type: ${message.Type}`);
  }

  return fields.map(([key, value]) => `${key}\n${value}\n`).join('');
}

function extractRegionFromSnsTopicArn(topicArn: string): string | null {
  const match = /^arn:aws[^:]*:sns:([a-z0-9-]+):[^:]+:[^:]+$/.exec(topicArn);
  return match && match[1] ? match[1] : null;
}

export function validateSnsCertUrl(certUrl: string, expectedRegion?: string | null): URL {
  let parsed: URL;
  try {
    parsed = new URL(certUrl);
  } catch {
    throw new Error('Invalid SNS SigningCertURL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('SNS SigningCertURL must use HTTPS');
  }
  if (parsed.username || parsed.password || parsed.port !== '') {
    throw new Error('SNS SigningCertURL must not include credentials or custom port');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('SNS SigningCertURL must not include query or fragment');
  }

  const hostRegex = expectedRegion
    ? new RegExp(`^sns\\.${expectedRegion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.amazonaws\\.com$`)
    : /^sns\.[a-z0-9-]+\.amazonaws\.com$/;

  if (!hostRegex.test(parsed.hostname)) {
    throw new Error(`Untrusted SNS SigningCertURL host: ${parsed.hostname}`);
  }

  if (!parsed.pathname.endsWith('.pem') || parsed.pathname.includes('..') || certUrl.includes('..')) {
    throw new Error('SNS SigningCertURL path must end with .pem');
  }

  return parsed;
}

function validateSnsSubscribeUrl(subscribeUrl: string, expectedRegion?: string | null): string {
  let parsed: URL;
  try {
    parsed = new URL(subscribeUrl);
  } catch {
    throw new Error('Invalid SNS SubscribeURL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('SNS SubscribeURL must use HTTPS');
  }
  if (parsed.username || parsed.password || parsed.port !== '') {
    throw new Error('SNS SubscribeURL must not include credentials or custom port');
  }

  const hostRegex = expectedRegion
    ? new RegExp(`^sns\\.${expectedRegion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.amazonaws\\.com$`)
    : /^sns\.[a-z0-9-]+\.amazonaws\.com$/;

  if (!hostRegex.test(parsed.hostname)) {
    throw new Error(`Untrusted SNS SubscribeURL host: ${parsed.hostname}`);
  }

  return parsed.toString();
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function isRetryableSesError(status: number, bodyText: string): boolean {
  if (status === 408 || status === 429 || status >= 500) {
    return true;
  }
  if (status === 400 && /throttl|toomanyrequests|limitexceeded/i.test(bodyText)) {
    return true;
  }
  return false;
}

function parseSesNotificationEvents(
  snsMessageId: string,
  sesPayload: SesNotificationPayload,
): NormalizedWebhookEvent[] {
  const kind = sesPayload.eventType ?? sesPayload.notificationType;
  const providerMessageId =
    typeof sesPayload.mail?.messageId === 'string' && sesPayload.mail.messageId.length > 0
      ? sesPayload.mail.messageId
      : undefined;

  const fallbackDestinations = (sesPayload.mail?.destination ?? [])
    .filter((entry): entry is string => typeof entry === 'string')
    .map(normalizeEmail)
    .filter((entry) => entry.length > 0);

  const buildEvents = (
    eventType: NormalizedWebhookEvent['eventType'],
    recipients: string[],
  ): NormalizedWebhookEvent[] => {
    const resolved = recipients.length > 0 ? recipients : fallbackDestinations;
    if (resolved.length <= 1) {
      return [
        {
          provider: 'ses',
          providerEventId: snsMessageId,
          eventType,
          providerMessageId,
          recipientEmail: resolved[0],
          rawPayload: sesPayload,
        },
      ];
    }
    return resolved.map((recipientEmail) => ({
      provider: 'ses',
      providerEventId: `${snsMessageId}:${recipientEmail}`,
      eventType,
      providerMessageId,
      recipientEmail,
      rawPayload: sesPayload,
    }));
  };

  switch (kind) {
    case 'Bounce': {
      const bounceType = sesPayload.bounce?.bounceType?.trim().toLowerCase();
      const eventType = bounceType === 'permanent' ? 'bounced_hard' : 'bounced_soft';
      const recipients = (sesPayload.bounce?.bouncedRecipients ?? [])
        .map((r) => (typeof r.emailAddress === 'string' ? normalizeEmail(r.emailAddress) : ''))
        .filter((email) => email.length > 0);
      return buildEvents(eventType, recipients);
    }
    case 'Complaint': {
      const recipients = (sesPayload.complaint?.complainedRecipients ?? [])
        .map((r) => (typeof r.emailAddress === 'string' ? normalizeEmail(r.emailAddress) : ''))
        .filter((email) => email.length > 0);
      return buildEvents('complained', recipients);
    }
    case 'Delivery': {
      const recipients = (sesPayload.delivery?.recipients ?? [])
        .filter((entry): entry is string => typeof entry === 'string')
        .map(normalizeEmail)
        .filter((email) => email.length > 0);
      return buildEvents('delivered', recipients);
    }
    case 'Open':
      return buildEvents('opened', fallbackDestinations);
    case 'Click':
      return buildEvents('clicked', fallbackDestinations);
    default:
      return [];
  }
}

export class SesTransport implements EmailTransport {
  readonly provider = 'ses' as const;

  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly region: string;
  private readonly snsTopicArn?: string;
  private readonly configurationSetName?: string;
  private readonly sessionToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: string;
  private readonly maxConcurrency: number;
  private readonly now: () => Date;
  private readonly customVerifySnsSignature?: SesTransportOptions['verifySnsSignature'];
  private readonly certSpkiCache = new Map<string, Uint8Array>();

  constructor(options: SesTransportOptions) {
    if (!options.accessKeyId?.trim()) {
      throw new Error('SesTransport requires a non-empty accessKeyId');
    }
    if (!options.secretAccessKey?.trim()) {
      throw new Error('SesTransport requires a non-empty secretAccessKey');
    }
    if (!options.region?.trim()) {
      throw new Error('SesTransport requires a non-empty region');
    }

    this.accessKeyId = options.accessKeyId.trim();
    this.secretAccessKey = options.secretAccessKey.trim();
    this.region = options.region.trim();
    this.snsTopicArn = options.snsTopicArn?.trim() || undefined;
    this.configurationSetName = options.configurationSetName?.trim() || undefined;
    this.sessionToken = options.sessionToken?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.endpoint = (
      options.endpoint ?? `https://email.${this.region}.amazonaws.com`
    ).replace(/\/+$/, '');

    const requestedConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    this.maxConcurrency = Math.max(1, Math.min(requestedConcurrency, HARD_MAX_CONCURRENCY));
    this.now = options.now ?? (() => new Date());
    this.customVerifySnsSignature = options.verifySnsSignature;
  }

  async sendSingle(email: OutboundEmail): Promise<SendResult> {
    const rawMime = buildRawMimeMessage(email);
    const rawMimeBase64 = encodeBase64(textEncoder.encode(rawMime));

    const payload: Record<string, unknown> = {
      FromEmailAddress: email.from,
      Destination: {
        ToAddresses: [extractEmailAddress(email.to)],
      },
      Content: {
        Raw: {
          Data: rawMimeBase64,
        },
      },
    };

    if (this.configurationSetName) {
      payload['ConfigurationSetName'] = this.configurationSetName;
    }

    if (email.tags && Object.keys(email.tags).length > 0) {
      payload['EmailTags'] = Object.entries(email.tags).map(([Name, Value]) => ({
        Name: sanitizeSesTag(Name),
        Value: sanitizeSesTag(Value),
      }));
    }

    const url = `${this.endpoint}/v2/email/outbound-emails`;
    const body = JSON.stringify(payload);

    const signed = await signAwsV4Request({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
      },
      body,
      region: this.region,
      service: 'ses',
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      sessionToken: this.sessionToken,
      date: this.now(),
      includePayloadHashHeader: true,
    });

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: signed.headers,
        body,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: `SES network error: ${message}`,
      };
    }

    if (!response.ok) {
      let bodyText = '';
      try {
        bodyText = await response.text();
      } catch {
        // Ignore body read failure
      }
      let message = `SES API error (${response.status})`;
      if (bodyText) {
        try {
          const parsed = JSON.parse(bodyText) as { message?: unknown; Message?: unknown };
          const detail =
            typeof parsed.message === 'string'
              ? parsed.message
              : typeof parsed.Message === 'string'
                ? parsed.Message
                : bodyText.slice(0, 300);
          message = `SES API error (${response.status}): ${detail}`;
        } catch {
          message = `SES API error (${response.status}): ${bodyText.slice(0, 300)}`;
        }
      }

      return {
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: isRetryableSesError(response.status, bodyText),
        error: message,
      };
    }

    try {
      const data = (await response.json()) as { MessageId?: unknown };
      if (typeof data.MessageId === 'string' && data.MessageId.length > 0) {
        return {
          idempotencyKey: email.idempotencyKey,
          ok: true,
          providerMessageId: data.MessageId,
        };
      }
      return {
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: 'SES API returned 2xx without MessageId',
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        idempotencyKey: email.idempotencyKey,
        ok: false,
        retryable: true,
        error: `SES API returned invalid JSON: ${message}`,
      };
    }
  }

  async sendBatch(emails: OutboundEmail[]): Promise<SendResult[]> {
    if (emails.length === 0) {
      return [];
    }

    const results = new Array<SendResult>(emails.length);
    let nextIndex = 0;
    const workerCount = Math.min(this.maxConcurrency, emails.length);

    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        if (currentIndex >= emails.length) {
          return;
        }
        const email = emails[currentIndex];
        if (!email) {
          return;
        }
        results[currentIndex] = await this.sendSingle(email);
      }
    });

    await Promise.all(workers);
    return results;
  }

  private async fetchCertSpki(certUrl: string): Promise<Uint8Array> {
    const cached = this.certSpkiCache.get(certUrl);
    if (cached) {
      return cached;
    }

    const response = await this.fetchImpl(certUrl, { method: 'GET' });
    if (!response.ok) {
      throw new Error(`Failed to fetch SNS signing certificate (${response.status})`);
    }
    const pem = await response.text();
    const spki = extractSpkiFromPem(pem);

    if (this.certSpkiCache.size >= MAX_CERT_CACHE_SIZE) {
      const oldestKey = this.certSpkiCache.keys().next().value;
      if (typeof oldestKey === 'string') {
        this.certSpkiCache.delete(oldestKey);
      }
    }
    this.certSpkiCache.set(certUrl, spki);
    return spki;
  }

  private async verifySnsMessageSignature(
    message: SnsMessage,
    canonicalString: string,
    certUrl: string,
  ): Promise<boolean> {
    if (this.customVerifySnsSignature) {
      return this.customVerifySnsSignature({ message, canonicalString, certUrl });
    }

    let hashAlgorithm: 'SHA-1' | 'SHA-256';
    if (message.SignatureVersion === '1') {
      hashAlgorithm = 'SHA-1';
    } else if (message.SignatureVersion === '2') {
      hashAlgorithm = 'SHA-256';
    } else {
      throw new Error(`Unsupported SNS SignatureVersion: ${message.SignatureVersion}`);
    }

    const spki = await this.fetchCertSpki(certUrl);
    const publicKey = await crypto.subtle.importKey(
      'spki',
      spki,
      { name: 'RSASSA-PKCS1-v1_5', hash: hashAlgorithm },
      false,
      ['verify'],
    );

    let signatureBytes: Uint8Array;
    try {
      signatureBytes = decodeBase64(message.Signature);
    } catch {
      return false;
    }

    return crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      publicKey,
      signatureBytes,
      textEncoder.encode(canonicalString),
    );
  }

  async verifyAndParseWebhook(request: Request): Promise<ParsedWebhookResult> {
    if (!this.snsTopicArn) {
      throw new Error('SesTransport snsTopicArn is required to verify SNS webhooks');
    }

    const rawBody = await request.text();
    let message: SnsMessage;
    try {
      message = JSON.parse(rawBody) as SnsMessage;
    } catch {
      throw new Error('Invalid JSON in SNS webhook payload');
    }

    if (
      !message ||
      typeof message !== 'object' ||
      typeof message.Type !== 'string' ||
      typeof message.MessageId !== 'string' ||
      typeof message.TopicArn !== 'string' ||
      typeof message.Message !== 'string' ||
      typeof message.Timestamp !== 'string' ||
      typeof message.SignatureVersion !== 'string' ||
      typeof message.Signature !== 'string' ||
      typeof message.SigningCertURL !== 'string'
    ) {
      throw new Error('Missing required SNS envelope fields');
    }

    if (message.TopicArn !== this.snsTopicArn) {
      throw new Error('SNS TopicArn does not match configured SES_SNS_TOPIC_ARN');
    }

    const expectedRegion = extractRegionFromSnsTopicArn(this.snsTopicArn);
    const validatedCertUrl = validateSnsCertUrl(message.SigningCertURL, expectedRegion);
    const canonicalString = buildSnsCanonicalString(message);

    const valid = await this.verifySnsMessageSignature(
      message,
      canonicalString,
      validatedCertUrl.toString(),
    );
    if (!valid) {
      throw new Error('Invalid SNS webhook signature');
    }

    if (message.Type === 'SubscriptionConfirmation') {
      if (typeof message.SubscribeURL !== 'string' || !message.SubscribeURL.trim()) {
        throw new Error('SNS SubscriptionConfirmation missing SubscribeURL');
      }
      const subscribeUrl = validateSnsSubscribeUrl(message.SubscribeURL, expectedRegion);
      return { kind: 'confirm_subscription', subscribeUrl };
    }

    if (message.Type === 'UnsubscribeConfirmation') {
      return { kind: 'ignore' };
    }

    if (message.Type !== 'Notification') {
      return { kind: 'ignore' };
    }

    let sesPayload: SesNotificationPayload;
    try {
      sesPayload = JSON.parse(message.Message) as SesNotificationPayload;
    } catch {
      return { kind: 'ignore' };
    }

    const events = parseSesNotificationEvents(message.MessageId, sesPayload);
    if (events.length === 0) {
      return { kind: 'ignore' };
    }

    return { kind: 'events', events };
  }
}
