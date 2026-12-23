export interface SyndicationItem {
  sendId: string;
  title: string;
  canonicalUrl?: string;
  markdown?: string;
  html: string;
  text: string;
  excerpt: string;
  tags: string[];
}

export interface ChannelContext {
  db: D1Database;
  now: Date;
}

export interface ChannelAdapter {
  readonly id: string;
  publish(item: SyndicationItem, ctx: ChannelContext): Promise<void>;
}
