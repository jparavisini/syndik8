import { describe, expect, it } from 'vitest';
import type { Syndik8Config } from '../src/config.js';
import { decodeEntities, matchesFeedCategoryFilter, parseFeed } from '../src/content/feed.js';
import {
  escapeHtml,
  markdownToHtml,
  parseFrontmatter,
  sanitizeEmailHtml,
} from '../src/content/markdown.js';
import {
  buildUnsubscribeHeaders,
  extractExcerpt,
  htmlToPlainText,
  interpolateTemplate,
  renderCampaignEmailForSubscriber,
  renderConfirmationEmail,
  renderEmail,
  renderFeedItemContent,
  renderOwnerPreviewEmail,
  renderWelcomeEmail,
  resolveRelativeUrls,
} from '../src/content/render.js';
import { requireDefined } from './helpers/assert.js';

const baseConfig: Syndik8Config = {
  publication: {
    name: 'Joe Paravisini',
    siteUrl: 'https://joeparavisini.com',
    publicBaseUrl: 'https://joeparavisini.com/newsletter',
    basePath: '/newsletter',
    fromName: 'Joe Paravisini',
    fromEmail: 'newsletter@joeparavisini.com',
    replyTo: 'joe@joeparavisini.com',
    ownerEmail: 'joe@joeparavisini.com',
  },
  transport: {
    provider: 'resend',
  },
  welcomeEmail: {
    enabled: true,
    subject: 'Welcome, {{metadata.first_name | friend}}!',
    markdown:
      'Thanks for joining, **{{metadata.first_name | there}}**.\n\nVisit [the archive](/writing).',
  },
  template: {
    accentColor: '#2563eb',
    physicalAddress: '123 Main St, Austin, TX 78701',
  },
};

describe('feed parser (RSS 2.0 & Atom)', () => {
  it('parses RSS 2.0 with content:encoded, CDATA, categories, and entities', () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>Joe&#39;s Writing &amp; Notes</title>
    <link>https://joeparavisini.com/writing</link>
    <!-- <item><title>Commented Out</title><guid>skip</guid></item> -->
    <item>
      <guid isPermaLink="true">https://joeparavisini.com/writing/workers-d1</guid>
      <link>https://joeparavisini.com/writing/workers-d1?ref=rss&amp;v=1</link>
      <title>Cloudflare Workers &amp; D1 &#x2014; A Guide</title>
      <pubDate>Tue, 10 Mar 2026 14:30:00 GMT</pubDate>
      <description>&lt;p&gt;Short &quot;summary&quot; about D1 &amp;amp; SQLite.&lt;/p&gt;</description>
      <media:description>Ignore media description</media:description>
      <content:encoded><![CDATA[<h1>Full Post</h1><p>Body with <a href="/about">link</a> &amp; code: &lt;div&gt;.</p>]]></content:encoded>
      <category>Engineering</category>
      <category><![CDATA[Cloudflare]]></category>
      <category>engineering</category>
    </item>
    <item>
      <guid>post-2</guid>
      <link>https://joeparavisini.com/writing/summary-only</link>
      <title>Summary Only &#169; 2026</title>
      <pubDate>Wed, 11 Mar 2026 09:00:00 GMT</pubDate>
      <description>Just a plain summary.</description>
    </item>
  </channel>
</rss>`;

    const feed = parseFeed(rss);
    expect(feed.format).toBe('rss');
    expect(feed.title).toBe("Joe's Writing & Notes");
    expect(feed.siteUrl).toBe('https://joeparavisini.com/writing');
    expect(feed.items).toHaveLength(2);

    const first = requireDefined(feed.items[0], 'feed.items[0]');
    expect(first.guid).toBe('https://joeparavisini.com/writing/workers-d1');
    expect(first.url).toBe('https://joeparavisini.com/writing/workers-d1?ref=rss&v=1');
    expect(first.title).toBe('Cloudflare Workers & D1 \u2014 A Guide');
    expect(first.publishedAt).toBe('2026-03-10T14:30:00.000Z');
    // Single-pass decoding: &amp;amp; -> &amp;, &lt;p&gt; -> <p>
    expect(first.summaryHtml).toBe('<p>Short "summary" about D1 &amp; SQLite.</p>');
    // CDATA kept verbatim (entities inside CDATA preserved as HTML)
    expect(first.contentHtml).toBe(
      '<h1>Full Post</h1><p>Body with <a href="/about">link</a> &amp; code: &lt;div&gt;.</p>',
    );
    // Deduplicated case-insensitively
    expect(first.categories).toEqual(['Engineering', 'Cloudflare']);

    const second = requireDefined(feed.items[1], 'feed.items[1]');
    expect(second.title).toBe('Summary Only \u00a9 2026');
    expect(second.contentHtml).toBeNull();
    expect(second.summaryHtml).toBe('Just a plain summary.');
  });

  it('parses Atom 1.0 feeds with alternate links, HTML/XHTML content, and term categories', () => {
    const atom = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Personal Site</title>
  <link href="https://example.com/atom.xml" rel="self" />
  <link href="https://example.com/" rel="alternate" />
  <entry>
    <id>urn:uuid:1234-5678</id>
    <title>Atom Entry &amp; Friends</title>
    <link rel="self" href="https://example.com/entries/1.xml" />
    <link rel="alternate" href="https://example.com/posts/atom-entry?a=1&amp;b=2" />
    <published>2026-04-01T12:00:00Z</published>
    <summary type="html">&lt;p&gt;Brief intro.&lt;/p&gt;</summary>
    <content type="html"><![CDATA[<p>Full Atom content with <img src="/img/chart.png" alt="Chart" /></p>]]></content>
    <category term="newsletter" />
    <category term="Essays" label="Essays" />
  </entry>
  <entry>
    <id>urn:uuid:9999</id>
    <title>XHTML Entry</title>
    <link href="https://example.com/posts/xhtml" />
    <updated>2026-04-02T08:15:00Z</updated>
    <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Direct <strong>XHTML</strong>.</p></div></content>
  </entry>
</feed>`;

    const feed = parseFeed(atom);
    expect(feed.format).toBe('atom');
    expect(feed.title).toBe('Personal Site');
    expect(feed.siteUrl).toBe('https://example.com/');
    expect(feed.items).toHaveLength(2);

    const first = requireDefined(feed.items[0], 'feed.items[0]');
    expect(first.guid).toBe('urn:uuid:1234-5678');
    expect(first.url).toBe('https://example.com/posts/atom-entry?a=1&b=2');
    expect(first.title).toBe('Atom Entry & Friends');
    expect(first.publishedAt).toBe('2026-04-01T12:00:00.000Z');
    expect(first.summaryHtml).toBe('<p>Brief intro.</p>');
    expect(first.contentHtml).toBe(
      '<p>Full Atom content with <img src="/img/chart.png" alt="Chart" /></p>',
    );
    expect(first.categories).toEqual(['newsletter', 'Essays']);

    const second = requireDefined(feed.items[1], 'feed.items[1]');
    expect(second.url).toBe('https://example.com/posts/xhtml');
    expect(second.publishedAt).toBe('2026-04-02T08:15:00.000Z');
    expect(second.contentHtml).toBe('<p>Direct <strong>XHTML</strong>.</p>');
  });

  it('decodes numeric and named entities without double-decoding', () => {
    expect(decodeEntities('&amp;lt;script&amp;gt; &#39;ok&#39; &#x1F680;')).toBe(
      "&lt;script&gt; 'ok' \u{1F680}",
    );
  });

  it('evaluates case-insensitive includeCategories and excludeCategories filters', () => {
    expect(matchesFeedCategoryFilter(['Engineering', 'Cloudflare'], {})).toBe(true);
    expect(
      matchesFeedCategoryFilter(['Engineering', 'Cloudflare'], {
        includeCategories: ['cloudflare'],
      }),
    ).toBe(true);
    expect(
      matchesFeedCategoryFilter(['Design'], {
        includeCategories: ['engineering', 'cloudflare'],
      }),
    ).toBe(false);
    expect(
      matchesFeedCategoryFilter(['Engineering', 'Linklog'], {
        includeCategories: ['engineering'],
        excludeCategories: ['LINKLOG'],
      }),
    ).toBe(false);
    expect(
      matchesFeedCategoryFilter([], {
        includeCategories: ['newsletter'],
      }),
    ).toBe(false);
    expect(
      matchesFeedCategoryFilter([], {
        excludeCategories: ['linklog'],
      }),
    ).toBe(true);
  });
});

describe('markdown, frontmatter, and XSS sanitization', () => {
  it('parses YAML frontmatter with inline and block tags', () => {
    const raw = `---
title: "Hello: World"
subject: 'Custom Subject''s Line'
description: A short summary
canonical_url: https://joeparavisini.com/writing/hello
tags:
  - engineering
  - "cloudflare workers"
---

# Body Heading

Hello world.`;

    const parsed = parseFrontmatter(raw);
    expect(parsed.frontmatter.title).toBe('Hello: World');
    expect(parsed.frontmatter.subject).toBe("Custom Subject's Line");
    expect(parsed.frontmatter.description).toBe('A short summary');
    expect(parsed.frontmatter.canonicalUrl).toBe('https://joeparavisini.com/writing/hello');
    expect(parsed.frontmatter.tags).toEqual(['engineering', 'cloudflare workers']);
    expect(parsed.body.trim()).toBe('# Body Heading\n\nHello world.');

    const inlineTags = parseFrontmatter(
      '---\nurl: https://example.com/a\ntags: [one, two]\n---\nBody',
    );
    expect(inlineTags.frontmatter.url).toBe('https://example.com/a');
    expect(inlineTags.frontmatter.tags).toEqual(['one', 'two']);

    const noFm = parseFrontmatter('# Plain Markdown\n\nNo frontmatter.');
    expect(noFm.frontmatter.tags).toEqual([]);
    expect(noFm.body).toBe('# Plain Markdown\n\nNo frontmatter.');
  });

  it('converts Markdown elements to clean email-safe HTML', () => {
    const md = `# Main Title

## Subheading

Hello {{metadata.first_name | there}}, this has **bold**, *italic*, ***both***, ~~strike~~, and \`inline <code/>\`.
Also keep snake_case_identifiers and [\`code\` link](https://en.wikipedia.org/wiki/Foo_(bar) "Wiki").

![Diagram](/images/arch.png)

> A thoughtful quote
> spanning two lines.

- First bullet
- Second bullet
  - Nested bullet

1. Step one
2. Step two

---

\`\`\`ts
const x = 1 < 2 && "<script>";
\`\`\``;

    const html = markdownToHtml(md);
    expect(html).toContain('<h1>Main Title</h1>');
    expect(html).toContain('<h2>Subheading</h2>');
    expect(html).toContain('{{metadata.first_name | there}}');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<strong><em>both</em></strong>');
    expect(html).toContain('<del>strike</del>');
    expect(html).toContain('<code>inline &lt;code/&gt;</code>');
    expect(html).toContain('snake_case_identifiers');
    expect(html).not.toContain('<em>case</em>');
    expect(html).toContain(
      '<a href="https://en.wikipedia.org/wiki/Foo_(bar)" title="Wiki"><code>code</code> link</a>',
    );
    expect(html).toContain('<img src="/images/arch.png" alt="Diagram" />');
    expect(html).toContain(
      '<blockquote>\n<p>A thoughtful quote spanning two lines.</p>\n</blockquote>',
    );
    expect(html).toContain(
      '<ul>\n<li>First bullet</li>\n<li>Second bullet\n<ul>\n<li>Nested bullet</li>\n</ul></li>\n</ul>',
    );
    expect(html).toContain('<ol>\n<li>Step one</li>\n<li>Step two</li>\n</ol>');
    expect(html).toContain('<hr />');
    expect(html).toContain(
      '<pre><code class="language-ts">const x = 1 &lt; 2 &amp;&amp; &quot;&lt;script&gt;&quot;;</code></pre>',
    );
  });

  it('strips scripts, forms, event handlers, and unsafe URL schemes', () => {
    const dirty = `
      <p onclick="alert(1)" onmouseover='evil()'>Safe text</p>
      <script>alert("xss")</script>
      <scr<script></script>ipt>alert(2)</scr<script></script>ipt>
      <style>body { display: none; }</style>
      <iframe src="https://evil.example/frame">fallback</iframe>
      <object data="evil.swf"></object>
      <embed src="evil.swf" />
      <form action="https://phish.example"><input type="password" name="pw" /></form>
      <a href="javascript:alert(1)">Bad JS link</a>
      <a href="&#106;&#97;vascript:alert(2)">Encoded JS link</a>
      <a href="javascript&#58alert(3)">Semicolonless Dec JS</a>
      <a href="javascript&#x3aalert(4)">Semicolonless Hex JS</a>
      <a href="javascript&#x3a(alert(4))">Semicolonless Hex Paren JS</a>
      <a href="javascript&colon;alert(5)">Colon Entity JS</a>
      <a href="vbscript:msgbox(1)">Bad VBS</a>
      <a href="data:text/html,<script>alert(1)</script>">Bad Data</a>
      <a href="customscheme:payload">Unknown Scheme</a>
      <img src="x" onerror="alert(1)" />
      <img/onerror="alert(1)" src="y" />
      <img/onload="evil()"/src="z" />
      <img src="data:image/png;base64,AAAA" alt="Pixel" />
      <img src="data:image/svg+xml,<svg onload=alert(1)>" />
      <p style="background:url(javascript&#58alert(1))">Styled</p>
    `;

    const clean = sanitizeEmailHtml(dirty);
    expect(clean).toContain('<p>Safe text</p>');
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toContain('alert("xss")');
    expect(clean).not.toMatch(/<style/i);
    expect(clean).not.toMatch(/<iframe/i);
    expect(clean).not.toMatch(/<object/i);
    expect(clean).not.toMatch(/<embed/i);
    expect(clean).not.toMatch(/<form/i);
    expect(clean).not.toMatch(/<input/i);
    expect(clean).not.toMatch(/onclick|onmouseover|onerror|onload/i);
    expect(clean).not.toMatch(/javascript|vbscript|customscheme/i);
    expect(clean).not.toMatch(/data:text\/html/i);
    expect(clean).not.toMatch(/data:image\/svg/i);
    expect(clean).toContain('<img src="y" />');
    expect(clean).toContain('<img src="z" />');
    expect(clean).toContain('<img src="data:image/png;base64,AAAA" alt="Pixel" />');
    expect(clean).toContain('<a>Bad JS link</a>');
    expect(clean).toContain('<a>Semicolonless Dec JS</a>');
    expect(clean).toContain('<a>Semicolonless Hex JS</a>');
    expect(clean).toContain('<a>Colon Entity JS</a>');
    expect(clean).toContain('<a>Unknown Scheme</a>');
    expect(clean).toContain('<p>Styled</p>');
  });

  it('blocks javascript: URLs inside Markdown links and images', () => {
    const html = markdownToHtml('[Click](javascript:alert(1)) and ![Alt](data:text/html,evil)');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
    expect(html).toContain('Click');
  });
});

describe('URL rewriting, plain-text rendering, excerpt, and template interpolation', () => {
  it('resolves relative href/src URLs while keeping http(s), mailto, anchors, and templates intact', () => {
    const html = [
      '<a href="/writing/post-1">Post</a>',
      '<a href="notes/local.html">Relative</a>',
      '<img src="/img/photo.jpg" alt="Photo" />',
      '<img src="//cdn.example.com/a.png" alt="CDN" />',
      '<a href="https://other.example/page">External</a>',
      '<a href="mailto:joe@joeparavisini.com">Email</a>',
      '<a href="#section-2">Jump</a>',
      '<a href="{{unsubscribe_url}}">Unsub</a>',
    ].join('\n');

    const resolved = resolveRelativeUrls(html, 'https://joeparavisini.com');
    expect(resolved).toContain('href="https://joeparavisini.com/writing/post-1"');
    expect(resolved).toContain('href="https://joeparavisini.com/notes/local.html"');
    expect(resolved).toContain('src="https://joeparavisini.com/img/photo.jpg"');
    expect(resolved).toContain('src="https://cdn.example.com/a.png"');
    expect(resolved).toContain('href="https://other.example/page"');
    expect(resolved).toContain('href="mailto:joe@joeparavisini.com"');
    expect(resolved).toContain('href="#section-2"');
    expect(resolved).toContain('href="{{unsubscribe_url}}"');
  });

  it('converts HTML to readable plain text preserving headings, lists, code blocks, and inline links', () => {
    const html = `
      <h1>Newsletter Issue</h1>
      <p>Read <a href="https://joeparavisini.com/writing">the blog</a> or visit <a href="https://example.com">https://example.com</a>.</p>
      <ul>
        <li>Item <strong>one</strong></li>
        <li>Item two</li>
      </ul>
      <ol>
        <li>First step</li>
        <li>Second step</li>
      </ol>
      <blockquote><p>Quoted wisdom</p></blockquote>
      <pre><code>function hi() {\n  return "ok";\n}</code></pre>
    `;

    const text = htmlToPlainText(html);
    expect(text).toContain('# Newsletter Issue');
    expect(text).toContain(
      'Read the blog (https://joeparavisini.com/writing) or visit https://example.com.',
    );
    expect(text).toContain('- Item one\n- Item two');
    expect(text).toContain('1. First step\n2. Second step');
    expect(text).toContain('> Quoted wisdom');
    expect(text).toContain('```\nfunction hi() {\n  return "ok";\n}\n```');
  });

  it('extracts clean word-boundary excerpts', () => {
    const html =
      '<p>This is a fairly long paragraph with <strong>multiple</strong> words that should be trimmed cleanly at a word boundary without cutting mid-word.</p>';
    const excerpt = extractExcerpt(html, 60);
    expect(excerpt.length).toBeLessThanOrEqual(60);
    expect(excerpt.endsWith('\u2026')).toBe(true);
    expect(excerpt).not.toContain('<strong>');
  });

  it('interpolates templates with defaults and HTML-escapes XSS when escapeHtml is true', () => {
    const tpl =
      'Hi {{metadata.first_name | there}}! Unsub: {{unsubscribe_url}} | Web: {{canonical_url}} | Unknown: {{keep_me}}';

    const withFallback = interpolateTemplate(
      tpl,
      {
        metadata: {},
        unsubscribeUrl: 'https://joeparavisini.com/newsletter/unsubscribe?t=1&x=2',
        canonicalUrl: 'https://joeparavisini.com/writing/post',
      },
      false,
    );
    expect(withFallback).toBe(
      'Hi there! Unsub: https://joeparavisini.com/newsletter/unsubscribe?t=1&x=2 | Web: https://joeparavisini.com/writing/post | Unknown: {{keep_me}}',
    );

    const escaped = interpolateTemplate(
      '<p>Hi {{metadata.first_name | there}}!</p><a href="{{unsubscribe_url}}">Unsub</a>',
      {
        metadata: { first_name: '<script>alert("x")</script>' },
        unsubscribeUrl: 'https://joeparavisini.com/unsub?a=1&b=2',
      },
      true,
    );
    expect(escaped).toContain(`<p>Hi ${escapeHtml('<script>alert("x")</script>')}!</p>`);
    expect(escaped).toContain('href="https://joeparavisini.com/unsub?a=1&amp;b=2"');
    expect(escaped).not.toContain('<script>');
  });
});

describe('email builders & full vs excerpt feed rendering', () => {
  it('renders full vs excerpt feed content and falls back to excerpt when full body is absent', () => {
    const fullItem = {
      guid: 'g1',
      url: '/writing/deep-dive',
      title: 'Deep Dive',
      publishedAt: '2026-03-10T00:00:00.000Z',
      contentHtml: '<p>Full body with <img src="/pic.png" alt="Pic" /><script>bad()</script></p>',
      summaryHtml: '<p>Short summary of the post.</p>',
      categories: ['engineering'],
    };

    const fullRendered = renderFeedItemContent(
      fullItem,
      { renderMode: 'full' },
      'https://joeparavisini.com',
    );
    expect(fullRendered.renderMode).toBe('full');
    expect(fullRendered.canonicalUrl).toBe('https://joeparavisini.com/writing/deep-dive');
    expect(fullRendered.bodyHtml).toContain('src="https://joeparavisini.com/pic.png"');
    expect(fullRendered.bodyHtml).not.toContain('<script>');
    expect(fullRendered.bodyText).toContain('Full body');

    const excerptRendered = renderFeedItemContent(
      fullItem,
      { renderMode: 'excerpt' },
      'https://joeparavisini.com',
    );
    expect(excerptRendered.renderMode).toBe('excerpt');
    expect(excerptRendered.bodyHtml).toContain('Short summary of the post.');
    expect(excerptRendered.bodyHtml).toContain(
      'href="https://joeparavisini.com/writing/deep-dive"',
    );
    expect(excerptRendered.bodyHtml).toContain('Read on site');
    expect(excerptRendered.bodyHtml).not.toContain('Full body');

    const summaryOnlyItem = {
      ...fullItem,
      contentHtml: null,
    };
    const fallbackRendered = renderFeedItemContent(
      summaryOnlyItem,
      { renderMode: 'full' },
      'https://joeparavisini.com',
    );
    expect(fallbackRendered.renderMode).toBe('excerpt');
    expect(fallbackRendered.bodyHtml).toContain('Read on site');
  });

  it('renders default shell with accent color, footer, address, canonical link, unsubscribe, and supports customShell', () => {
    const rendered = renderEmail({
      config: {
        ...baseConfig,
        template: {
          ...baseConfig.template,
          headerHtml: '<p>Custom Header</p>',
          footerHtml: '<p>Thanks for reading!</p>',
        },
      },
      subject: 'Hello {{metadata.first_name | there}}',
      bodyHtml: '<p>Hi {{metadata.first_name | there}}, check <a href="/writing">writing</a>.</p>',
      canonicalUrl: 'https://joeparavisini.com/writing/hello',
      unsubscribeUrl: 'https://joeparavisini.com/newsletter/unsubscribe?token=abc',
      metadata: { first_name: 'Ada' },
    });

    expect(rendered.subject).toBe('Hello Ada');
    expect(rendered.html).toContain('#2563eb');
    expect(rendered.html).toContain('Custom Header');
    expect(rendered.html).toContain('Thanks for reading!');
    expect(rendered.html).toContain('123 Main St, Austin, TX 78701');
    expect(rendered.html).toContain('https://joeparavisini.com/writing');
    expect(rendered.html).toContain('Read on the web');
    expect(rendered.html).toContain('Unsubscribe');
    expect(rendered.text).toContain('Hi Ada, check writing (https://joeparavisini.com/writing).');
    expect(rendered.text).toContain('Read on the web: https://joeparavisini.com/writing/hello');
    expect(rendered.text).toContain(
      'Unsubscribe: https://joeparavisini.com/newsletter/unsubscribe?token=abc',
    );

    const customRendered = renderEmail({
      config: {
        ...baseConfig,
        template: {
          customShell: (ctx) =>
            `<custom data-pub="${ctx.publicationName}">${ctx.bodyHtml}</custom>`,
        },
      },
      subject: 'Custom',
      bodyHtml: '<p>Body</p>',
      unsubscribeUrl: 'https://joeparavisini.com/newsletter/unsubscribe?token=xyz',
    });
    expect(customRendered.html).toBe('<custom data-pub="Joe Paravisini"><p>Body</p></custom>');
  });

  it('renders confirmation, welcome, owner preview, and campaign subscriber emails', () => {
    const confirm = renderConfirmationEmail({
      config: baseConfig,
      confirmUrl: 'https://joeparavisini.com/newsletter/confirm?token=tok1',
      metadata: { first_name: 'Ada' },
    });
    expect(confirm.subject).toBe('Confirm your subscription to Joe Paravisini');
    expect(confirm.html).toContain('Hi Ada,');
    expect(confirm.html).toContain('https://joeparavisini.com/newsletter/confirm?token=tok1');
    expect(confirm.html).not.toContain('>Unsubscribe<');

    const welcome = requireDefined(
      renderWelcomeEmail({
        config: baseConfig,
        unsubscribeUrl: 'https://joeparavisini.com/newsletter/unsubscribe?token=u1',
        metadata: { first_name: 'Ada' },
      }),
      'welcome email',
    );
    expect(welcome.subject).toBe('Welcome, Ada!');
    expect(welcome.html).toContain('<strong>Ada</strong>');
    expect(welcome.html).toContain('https://joeparavisini.com/writing');
    expect(welcome.headers).toEqual({
      'List-Unsubscribe': '<https://joeparavisini.com/newsletter/unsubscribe?token=u1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });

    const disabledWelcome = renderWelcomeEmail({
      config: { ...baseConfig, welcomeEmail: { enabled: false, subject: 'x', markdown: 'y' } },
      unsubscribeUrl: 'https://joeparavisini.com/newsletter/unsubscribe?token=u1',
    });
    expect(disabledWelcome).toBeNull();

    const preview = renderOwnerPreviewEmail({
      config: baseConfig,
      send: {
        id: 'send-1',
        subject: 'New Post',
        bodyHtml: '<p>Post content</p>',
        bodyText: 'Post content',
        canonicalUrl: 'https://joeparavisini.com/writing/new-post',
        status: 'draft',
        scheduledFor: null,
      },
      recipientCount: 42,
      approveUrl: 'https://joeparavisini.com/newsletter/owner/sends/send-1/approve?token=a',
      cancelUrl: 'https://joeparavisini.com/newsletter/owner/sends/send-1/cancel?token=c',
    });
    expect(preview.subject).toBe('[Preview] New Post');
    expect(preview.html).toContain('Approve &amp; Send');
    expect(preview.html).toContain('Cancel Send');
    expect(preview.html).toContain('42');
    expect(preview.text).toContain(
      'Approve & Send: https://joeparavisini.com/newsletter/owner/sends/send-1/approve?token=a',
    );

    const campaign = renderCampaignEmailForSubscriber({
      config: baseConfig,
      send: {
        id: 'send-1',
        subject: 'Hey {{metadata.first_name | there}}',
        bodyHtml: '<p>Hello {{metadata.first_name | there}}!</p>',
        bodyText: 'Hello {{metadata.first_name | there}}!',
        canonicalUrl: 'https://joeparavisini.com/writing/new-post',
      },
      subscriber: {
        id: 'sub-1',
        email: 'ada@example.com',
        metadata: { first_name: '<b>Ada</b>' },
      },
      unsubscribeUrl: 'https://joeparavisini.com/newsletter/unsubscribe?token=sub1',
    });
    expect(campaign.subject).toBe('Hey <b>Ada</b>');
    expect(campaign.html).toContain('Hello &lt;b&gt;Ada&lt;/b&gt;!');
    expect(campaign.text).toContain('Hello <b>Ada</b>!');
    expect(campaign.headers).toEqual(
      buildUnsubscribeHeaders('https://joeparavisini.com/newsletter/unsubscribe?token=sub1', true),
    );
    expect(campaign.headers.Precedence).toBe('bulk');
  });
});
