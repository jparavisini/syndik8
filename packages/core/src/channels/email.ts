import { enqueueDeliveriesForSend } from '../db/queries.js';
import type { ChannelAdapter, ChannelContext, SyndicationItem } from './interface.js';

/**
 * Built-in email delivery channel backed by the D1 transactional `deliveries` outbox.
 */
export class EmailChannel implements ChannelAdapter {
  readonly id = 'email';

  async enqueue(item: SyndicationItem, ctx: ChannelContext): Promise<number> {
    return enqueueDeliveriesForSend(ctx.db, item.sendId, {
      targetTags: item.tags,
      channel: this.id,
      now: ctx.now,
    });
  }

  async publish(item: SyndicationItem, ctx: ChannelContext): Promise<void> {
    await this.enqueue(item, ctx);
  }
}

export const emailChannel = new EmailChannel();
