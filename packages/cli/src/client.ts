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

export interface SubscriberImportRow {
  email: string;
  status: SubscriberStatus;
  tags: string[];
  metadata: Record<string, string>;
  source?: string;
  createdAt?: string;
}

export interface ListSubscribersParams {
  status?: SubscriberStatus;
  tag?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListSubscribersResponse {
  subscribers: Subscriber[];
  total?: number;
  limit?: number;
  offset?: number;
}

export interface AddSubscriberInput {
  email: string;
  status?: 'active' | 'pending';
  tags?: string[];
  metadata?: Record<string, string>;
  source?: string;
  sendConfirmation?: boolean;
}

export interface AddSubscriberResponse {
  subscriber: Subscriber;
  confirmationSent?: boolean;
}

export interface PatchSubscriberInput {
  status?: SubscriberStatus;
  tags?: string[];
  metadata?: Record<string, string>;
  source?: string;
}

export interface PatchSubscriberResponse {
  subscriber: Subscriber;
}

export interface DeleteSubscriberResponse {
  ok: boolean;
  deleted?: boolean;
  id?: string;
}

export interface ImportSubscribersResponse {
  imported: number;
  updated: number;
  skipped: number;
  total?: number;
  errors?: Array<{ email: string; error: string }>;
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
export type SendMode = 'draft' | 'send' | 'schedule';

export interface SendDeliveryCounts {
  pending: number;
  sending: number;
  sent: number;
  failed: number;
  skipped: number;
  delivered?: number;
  bounced?: number;
  complained?: number;
  opened?: number;
  clicked?: number;
}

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

export interface SendSummary extends SendRecord {
  counts?: SendDeliveryCounts;
}

export interface ListSendsParams {
  status?: SendStatus;
  limit?: number;
  offset?: number;
}

export interface ListSendsResponse {
  sends: SendSummary[];
}

export interface CreateSendInput {
  subject: string;
  markdown?: string;
  html?: string;
  mode: SendMode;
  scheduledFor?: string;
  targetTags?: string[];
  canonicalUrl?: string;
  renderMode?: RenderMode;
}

export interface CreateSendResponse {
  send: SendRecord;
  enqueued?: number;
}

export interface SendDetailResponse {
  send: SendRecord;
  counts?: SendDeliveryCounts;
  deliveries?: Record<string, number>;
}

export interface TestSendInput {
  to?: string;
}

export interface TestSendResponse {
  ok: boolean;
  to?: string;
  providerMessageId?: string;
}

export interface SendActionResponse {
  ok?: boolean;
  send?: SendRecord;
  enqueued?: number;
  retried?: number;
}

export interface FeedStateInfo {
  id: string;
  url: string;
  mode: 'draft' | 'auto';
  renderMode?: RenderMode;
  etag?: string | null;
  lastModified?: string | null;
  seededAt?: string | null;
  lastPolledAt?: string | null;
  lastError?: string | null;
}

export interface ListFeedsResponse {
  feeds: FeedStateInfo[];
}

export interface PollFeedResult {
  feedId: string;
  seeded?: number;
  discovered?: number;
  queued?: number;
  skipped?: number;
  error?: string;
}

export interface PollFeedsResponse {
  ok?: boolean;
  results: PollFeedResult[];
}

export interface SeedFeedResponse {
  ok?: boolean;
  feedId: string;
  seeded: number;
}

export interface HealthResponse {
  ok: boolean;
  service?: string;
}

export type FetchLike = typeof fetch;

export interface Syndik8ClientOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: FetchLike;
}

export class Syndik8ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(`syndik8 API error (${status}): ${message}`);
    this.name = 'Syndik8ApiError';
    this.status = status;
    this.body = body;
  }
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export class Syndik8Client {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: Syndik8ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async send(path: string, init: RequestInit = {}): Promise<{ response: Response; text: string }> {
    const headers = new Headers(init.headers);
    if (this.apiKey) {
      headers.set('authorization', `Bearer ${this.apiKey}`);
    }
    if (init.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });

    const text = await response.text();

    if (!response.ok) {
      const parsed = text ? tryParseJson(text) : { ok: false as const };
      const body = parsed.ok ? parsed.value : text || null;
      let errorMessage = `${response.status} ${response.statusText}`.trim();
      if (parsed.ok && typeof parsed.value === 'object' && parsed.value !== null) {
        const record = parsed.value as Record<string, unknown>;
        if (typeof record.error === 'string' && record.error) {
          errorMessage = record.error;
        } else if (typeof record.message === 'string' && record.message) {
          errorMessage = record.message;
        }
      } else if (text.trim()) {
        errorMessage = text.trim().slice(0, 200);
      }
      throw new Syndik8ApiError(response.status, errorMessage, body);
    }

    return { response, text };
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const { text } = await this.send(path, init);
    if (!text) {
      return null as T;
    }
    const parsed = tryParseJson(text);
    if (!parsed.ok) {
      throw new Error(`Invalid JSON response from ${path}`);
    }
    return parsed.value as T;
  }

  async requestText(path: string, init: RequestInit = {}): Promise<string> {
    const { text } = await this.send(path, init);
    return text;
  }

  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/health', { method: 'GET' });
  }

  listSubscribers(params: ListSubscribersParams = {}): Promise<ListSubscribersResponse> {
    const qs = buildQuery({
      status: params.status,
      tag: params.tag,
      q: params.q,
      limit: params.limit,
      offset: params.offset,
    });
    return this.request<ListSubscribersResponse>(`/api/subscribers${qs}`, { method: 'GET' });
  }

  addSubscriber(input: AddSubscriberInput): Promise<AddSubscriberResponse> {
    return this.request<AddSubscriberResponse>('/api/subscribers', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  patchSubscriber(id: string, input: PatchSubscriberInput): Promise<PatchSubscriberResponse> {
    return this.request<PatchSubscriberResponse>(`/api/subscribers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }

  deleteSubscriber(id: string): Promise<DeleteSubscriberResponse> {
    return this.request<DeleteSubscriberResponse>(`/api/subscribers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  importSubscribers(subscribers: SubscriberImportRow[]): Promise<ImportSubscribersResponse> {
    return this.request<ImportSubscribersResponse>('/api/subscribers/import', {
      method: 'POST',
      body: JSON.stringify({ subscribers }),
    });
  }

  exportSubscribers(format: 'csv'): Promise<string>;
  exportSubscribers(format: 'json'): Promise<Subscriber[]>;
  exportSubscribers(format?: 'csv' | 'json'): Promise<string | Subscriber[]>;
  async exportSubscribers(format: 'csv' | 'json' = 'csv'): Promise<string | Subscriber[]> {
    const qs = buildQuery({ format });
    if (format === 'csv') {
      return this.requestText(`/api/subscribers/export${qs}`, {
        method: 'GET',
        headers: { accept: 'text/csv' },
      });
    }
    const data = await this.request<Subscriber[] | { subscribers: Subscriber[] }>(
      `/api/subscribers/export${qs}`,
      {
        method: 'GET',
        headers: { accept: 'application/json' },
      },
    );
    if (Array.isArray(data)) {
      return data;
    }
    if (data && typeof data === 'object' && Array.isArray(data.subscribers)) {
      return data.subscribers;
    }
    return [];
  }

  listSends(params: ListSendsParams = {}): Promise<ListSendsResponse> {
    const qs = buildQuery({
      status: params.status,
      limit: params.limit,
      offset: params.offset,
    });
    return this.request<ListSendsResponse>(`/api/sends${qs}`, { method: 'GET' });
  }

  createSend(input: CreateSendInput): Promise<CreateSendResponse> {
    return this.request<CreateSendResponse>('/api/sends', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  getSend(id: string): Promise<SendDetailResponse> {
    return this.request<SendDetailResponse>(`/api/sends/${encodeURIComponent(id)}`, {
      method: 'GET',
    });
  }

  testSend(id: string, input: TestSendInput = {}): Promise<TestSendResponse> {
    return this.request<TestSendResponse>(`/api/sends/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  approveSend(id: string): Promise<SendActionResponse> {
    return this.request<SendActionResponse>(`/api/sends/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
    });
  }

  cancelSend(id: string): Promise<SendActionResponse> {
    return this.request<SendActionResponse>(`/api/sends/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
    });
  }

  retrySend(id: string): Promise<SendActionResponse> {
    return this.request<SendActionResponse>(`/api/sends/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
    });
  }

  listFeeds(): Promise<ListFeedsResponse> {
    return this.request<ListFeedsResponse>('/api/feeds', { method: 'GET' });
  }

  pollFeeds(feedId?: string): Promise<PollFeedsResponse> {
    return this.request<PollFeedsResponse>('/api/feeds/poll', {
      method: 'POST',
      body: JSON.stringify(feedId ? { feedId } : {}),
    });
  }

  seedFeed(feedId: string): Promise<SeedFeedResponse> {
    return this.request<SeedFeedResponse>(`/api/feeds/${encodeURIComponent(feedId)}/seed`, {
      method: 'POST',
    });
  }
}
