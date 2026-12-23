import { defineConfig } from 'syndik8';

export default defineConfig({
  publication: {
    name: 'Example Personal Blog',
    siteUrl: 'https://example.com',
    publicBaseUrl: 'https://example.com/newsletter',
    basePath: '/newsletter',
    fromName: 'Example Author',
    fromEmail: 'newsletter@example.com',
    replyTo: 'author@example.com',
    ownerEmail: 'author@example.com',
  },

  transport: {
    provider: 'resend',
    batchSize: 50,
    maxRetries: 5,
    softBounceThreshold: 3,
  },

  subscribe: {
    requireTurnstile: true,
    honeypotField: 'website',
    confirmationCooldownMinutes: 60,
    unconfirmedTtlDays: 7,
    allowedCustomFields: ['first_name'],
    maxCustomFieldLength: 200,
    redirects: {
      pending: 'https://example.com/newsletter/check-inbox',
      confirmed: 'https://example.com/newsletter/confirmed',
      alreadySubscribed: 'https://example.com/newsletter/confirmed',
      unsubscribed: 'https://example.com/newsletter/unsubscribed',
      error: 'https://example.com/newsletter/error',
    },
  },

  welcomeEmail: {
    enabled: true,
    subject: 'Welcome to the newsletter',
    markdown: `Hi {{metadata.first_name | there}},

Thanks for subscribing. You'll get new essays straight in your inbox whenever I publish.

Feel free to reply directly to any email — I read every one.`,
  },

  template: {
    accentColor: '#111111',
  },

  feeds: [
    {
      id: 'writing',
      url: 'https://example.com/writing/rss.xml',
      mode: 'draft',
      graceWindowMinutes: 30,
      renderMode: 'full',
      pollIntervalMinutes: 15,
      seedOnFirstPoll: true,
    },
  ],
});
