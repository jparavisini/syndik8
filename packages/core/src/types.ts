export type SubscriberStatus =
  | 'pending'
  | 'active'
  | 'unsubscribed'
  | 'bounced'
  | 'complained';

export interface Subscriber {
  id: string;
  email: string;
  status: SubscriberStatus;
  tags: string[];
  metadata: Record<string, string>;
  source: string | null;
  softBounceCount: number;
  confirmationSentAt: string | null;
  confirmedAt: string | null;
  unsubscribedAt: string | null;
  suppressedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SendStatus =
  | 'draft'
  | 'scheduled'
  | 'sending'
  | 'sent'
  | 'canceled'
  | 'failed';

export type SendSourceType = 'rss' | 'manual';
export type RenderMode = 'full' | 'excerpt';

export interface SendRecord {
  id: string;
  sourceType: SendSourceType;
  feedId: string | null;
  externalGuid: string | null;
  canonicalUrl: string | null;
  subject: string;
  bodyMarkdown: string | null;
  bodyHtml: string;
  bodyText: string;
  renderMode: RenderMode;
  targetTags: string[];
  status: SendStatus;
  scheduledFor: string | null;
  ownerNotifiedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type DeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped';

export interface DeliveryRecord {
  id: string;
  sendId: string;
  subscriberId: string;
  channel: string;
  status: DeliveryStatus;
  providerMessageId: string | null;
  attemptCount: number;
  nextAttemptAt: string;
  lastError: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EmailShellContext {
  publicationName: string;
  siteUrl: string;
  subject: string;
  bodyHtml: string;
  canonicalUrl?: string;
  unsubscribeUrl: string;
  accentColor: string;
  headerHtml?: string;
  footerHtml?: string;
  physicalAddress?: string;
}
