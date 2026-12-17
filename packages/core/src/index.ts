export { createWorker, type CreateWorkerOptions } from './worker.js';
export {
  defineConfig,
  normalizeBasePath,
  validateConfig,
  type FeedConfig,
  type Syndik8Config,
  type Syndik8Env,
} from './config.js';
export { Router, jsonError, jsonResponse, type RouteHandler, type RouteParams } from './router.js';
export { EmailChannel, emailChannel } from './channels/email.js';
export { ResendTransport, type ResendTransportOptions } from './transports/resend.js';
export { SesTransport, type SesTransportOptions } from './transports/ses.js';
export { createTransport } from './transports/factory.js';
export { runCronTick, type CronTickDeps, type CronTickResult } from './jobs/cron.js';
export { publishSend, type PublishSendDeps, type PublishSendResult } from './jobs/publish.js';
export {
  pollFeeds,
  pollSingleFeed,
  promoteScheduledSends,
  seedFeed,
  type PollFeedResult,
  type PollFeedsDeps,
  type PromoteScheduledDeps,
  type PromoteScheduledResult,
  type SeedFeedResult,
} from './jobs/poll-feeds.js';
export {
  drainOutbox,
  type DrainOutboxDeps,
  type DrainOutboxResult,
} from './jobs/drain-outbox.js';
export { prunePendingSubscribers, type PruneResult } from './jobs/prune.js';
export type {
  DeliveryRecord,
  DeliveryStatus,
  EmailShellContext,
  RenderMode,
  SendRecord,
  SendSourceType,
  SendStatus,
  Subscriber,
  SubscriberStatus,
} from './types.js';
export type {
  EmailProvider,
  EmailTransport,
  NormalizedWebhookEvent,
  OutboundEmail,
  ParsedWebhookResult,
  SendResult,
  WebhookEventType,
} from './transports/interface.js';
export type {
  ChannelAdapter,
  ChannelContext,
  SyndicationItem,
} from './channels/interface.js';
