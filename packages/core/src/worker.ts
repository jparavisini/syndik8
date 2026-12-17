import { validateConfig, type Syndik8Config, type Syndik8Env } from './config.js';
import { registerAdminRoutes } from './handlers/admin.js';
import {
  handleOwnerApproveGet,
  handleOwnerApprovePost,
  handleOwnerCancelGet,
  handleOwnerCancelPost,
} from './handlers/owner.js';
import {
  handleConfirm,
  handleSubscribe,
  handleUnsubscribeGet,
  handleUnsubscribePost,
} from './handlers/public.js';
import { handleWebhook } from './handlers/webhooks.js';
import { runCronTick } from './jobs/cron.js';
import { pollFeeds, seedFeed } from './jobs/poll-feeds.js';
import { publishSend } from './jobs/publish.js';
import { jsonError, jsonResponse, Router } from './router.js';
import { createTransport } from './transports/factory.js';
import type { EmailTransport } from './transports/interface.js';

export interface CreateWorkerOptions {
  transport?: EmailTransport;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

function createLazyTransport(
  config: Syndik8Config,
  env: Syndik8Env,
  fetchImpl?: typeof fetch,
): EmailTransport {
  let instance: EmailTransport | null = null;
  const resolve = (): EmailTransport => {
    if (!instance) {
      instance = createTransport(config, env, fetchImpl);
    }
    return instance;
  };

  return {
    provider: config.transport.provider,
    sendSingle: (email) => resolve().sendSingle(email),
    sendBatch: (emails) => resolve().sendBatch(emails),
    verifyAndParseWebhook: (request) => resolve().verifyAndParseWebhook(request),
  };
}

export function createWorker(
  config: Syndik8Config,
  options: CreateWorkerOptions = {},
): ExportedHandler<Syndik8Env> {
  validateConfig(config);

  const getNow = (): Date => (options.now ? options.now() : new Date());
  const resolveTransport = (env: Syndik8Env): EmailTransport =>
    options.transport ?? createLazyTransport(config, env, options.fetchImpl);

  const router = new Router<Syndik8Env>(config.publication.basePath);

  // Health check
  router.get('/health', () => jsonResponse({ ok: true, service: 'syndik8' }));

  // Public routes (unauthenticated)
  router.post('/subscribe', (req, env) =>
    handleSubscribe(req, config, env, {
      transport: resolveTransport(env),
      fetchImpl: options.fetchImpl,
      now: options.now,
    }),
  );

  router.get('/confirm', (req, env) =>
    handleConfirm(req, config, env, {
      transport: resolveTransport(env),
      fetchImpl: options.fetchImpl,
      now: options.now,
    }),
  );

  router.get('/unsubscribe', (req, env) => handleUnsubscribeGet(req, config, env));

  router.post('/unsubscribe', (req, env) =>
    handleUnsubscribePost(req, config, env, {
      now: options.now,
    }),
  );

  // Signed owner action routes
  router.get('/owner/sends/:id/approve', (req, env, _ctx, params) =>
    handleOwnerApproveGet(req, params.id ?? '', config, env, {
      now: options.now,
    }),
  );

  router.post('/owner/sends/:id/approve', (req, env, _ctx, params) =>
    handleOwnerApprovePost(req, params.id ?? '', config, env, {
      publishSend: async (sendId) => {
        const res = await publishSend(sendId, {
          db: env.DB,
          config,
          now: getNow(),
        });
        return { send: res.send, enqueued: res.enqueued };
      },
      now: options.now,
    }),
  );

  router.get('/owner/sends/:id/cancel', (req, env, _ctx, params) =>
    handleOwnerCancelGet(req, params.id ?? '', config, env, {
      now: options.now,
    }),
  );

  router.post('/owner/sends/:id/cancel', (req, env, _ctx, params) =>
    handleOwnerCancelPost(req, params.id ?? '', config, env, {
      now: options.now,
    }),
  );

  // Provider webhook routes
  router.post('/webhooks/resend', (req, env) =>
    handleWebhook(req, 'resend', config, env, {
      transport: options.transport,
      fetchImpl: options.fetchImpl,
      now: options.now,
    }),
  );

  router.post('/webhooks/ses', (req, env) =>
    handleWebhook(req, 'ses', config, env, {
      transport: options.transport,
      fetchImpl: options.fetchImpl,
      now: options.now,
    }),
  );

  // Bearer-authenticated Admin API routes (/api/*)
  registerAdminRoutes(router, config, (env) => ({
    transport: resolveTransport(env),
    publishSend: async (sendId) => {
      const res = await publishSend(sendId, {
        db: env.DB,
        config,
        now: getNow(),
      });
      return { send: res.send, enqueued: res.enqueued };
    },
    pollFeeds: async (feedId) =>
      pollFeeds(config, env, {
        db: env.DB,
        transport: resolveTransport(env),
        fetchImpl: options.fetchImpl,
        now: getNow(),
        force: true,
        feedId,
      }),
    seedFeed: async (feedId) => {
      const feedConfig = (config.feeds ?? []).find((f) => f.id === feedId);
      if (!feedConfig) {
        throw new Error(`Feed not found: ${feedId}`);
      }
      const res = await seedFeed(feedConfig, env.DB, options.fetchImpl, getNow());
      return { feedId: res.feedId, seeded: res.seeded };
    },
    now: options.now,
  }));

  return {
    async fetch(request, env, ctx) {
      try {
        return await router.handle(request, env, ctx);
      } catch {
        return jsonError(500, 'Internal server error');
      }
    },

    async scheduled(controller, env) {
      const now = options.now
        ? options.now()
        : controller?.scheduledTime
          ? new Date(controller.scheduledTime)
          : new Date();
      await runCronTick(config, env, {
        db: env.DB,
        transport: resolveTransport(env),
        fetchImpl: options.fetchImpl,
        now,
      });
    },
  };
}
