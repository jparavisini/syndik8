export type EmailProvider = 'resend' | 'ses';

export interface OutboundEmail {
  idempotencyKey: string;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
  tags?: Record<string, string>;
}

export interface SendResult {
  idempotencyKey: string;
  ok: boolean;
  providerMessageId?: string;
  retryable?: boolean;
  error?: string;
}

export type WebhookEventType =
  | 'delivered'
  | 'bounced_hard'
  | 'bounced_soft'
  | 'complained'
  | 'opened'
  | 'clicked';

export interface NormalizedWebhookEvent {
  provider: EmailProvider;
  providerEventId: string;
  eventType: WebhookEventType;
  providerMessageId?: string;
  recipientEmail?: string;
  rawPayload: unknown;
}

export type ParsedWebhookResult =
  | { kind: 'events'; events: NormalizedWebhookEvent[] }
  | { kind: 'confirm_subscription'; subscribeUrl: string }
  | { kind: 'ignore' };

export interface EmailTransport {
  readonly provider: EmailProvider;
  sendSingle(email: OutboundEmail): Promise<SendResult>;
  sendBatch(emails: OutboundEmail[]): Promise<SendResult[]>;
  verifyAndParseWebhook(request: Request): Promise<ParsedWebhookResult>;
}
