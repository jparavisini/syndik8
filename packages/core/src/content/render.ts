import type { FeedConfig, Syndik8Config } from '../config.js';
import type { EmailShellContext, RenderMode, SendRecord, Subscriber } from '../types.js';
import { type ParsedFeedItem, decodeEntities } from './feed.js';
import { escapeHtml, isSafeEmailUrl, markdownToHtml, sanitizeEmailHtml } from './markdown.js';

export interface TemplateVars {
  metadata?: Record<string, string>;
  unsubscribeUrl?: string;
  canonicalUrl?: string;
}

export interface RenderEmailInput {
  config: Syndik8Config;
  subject: string;
  bodyHtml: string;
  bodyText?: string;
  canonicalUrl?: string;
  unsubscribeUrl?: string;
  metadata?: Record<string, string>;
  includeUnsubscribe?: boolean;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface RenderedFeedItemContent {
  subject: string;
  canonicalUrl: string;
  bodyHtml: string;
  bodyText: string;
  excerpt: string;
  renderMode: RenderMode;
}

function normalizeSiteBase(siteUrl: string): string {
  const trimmed = siteUrl.trim();
  if (!trimmed) {
    return trimmed;
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function resolveSingleUrl(rawUrl: string, siteUrl: string): string {
  const trimmed = decodeEntities(rawUrl).trim();
  if (!trimmed) {
    return rawUrl;
  }
  // Keep anchors, absolute HTTP(S), mailto/tel/sms, data URIs, and template expressions untouched
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('{{') ||
    /^(?:https?:|mailto:|tel:|sms:|data:)/i.test(trimmed)
  ) {
    return trimmed;
  }
  if (!isSafeEmailUrl(trimmed)) {
    return '';
  }
  try {
    return new URL(trimmed, normalizeSiteBase(siteUrl)).toString();
  } catch {
    return trimmed;
  }
}

/**
 * Resolves relative `href` and `src` attribute values against `siteUrl`,
 * preserving `http(s):`, `mailto:`, `tel:`, `data:`, `#` fragments, and `{{...}}` placeholders.
 */
export function resolveRelativeUrls(html: string, siteUrl: string): string {
  if (!siteUrl.trim()) {
    return html;
  }

  return html.replace(
    /<([a-zA-Z][a-zA-Z0-9:-]*)((?:(?:[\s]+|\/(?!>))(?:"[^"]*"|'[^']*'|[^<>"'/]|\/(?!>))*)?)\s*(\/)?>/g,
    (_full, tagName: string, attrsRaw: string, slash: string | undefined) => {
      if (!attrsRaw || !/\b(?:href|src)\s*=/i.test(attrsRaw)) {
        return _full;
      }

      const rewrittenAttrs = attrsRaw.replace(
        /\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
        (
          attrFull,
          attrName: string,
          dq: string | undefined,
          sq: string | undefined,
          bare: string | undefined,
        ) => {
          const val = dq ?? sq ?? bare ?? '';
          const resolved = resolveSingleUrl(val, siteUrl);
          if (resolved === val) {
            return attrFull;
          }
          if (!resolved) {
            return '';
          }
          return `${attrName}="${escapeHtml(resolved)}"`;
        },
      );

      return `<${tagName}${rewrittenAttrs.trimEnd()}${slash ? ' /' : ''}>`;
    },
  );
}

function stripTagsToText(fragment: string): string {
  // Replace <img alt="..."> with its alt text if present
  const withImgAlt = fragment.replace(
    /<img\b[^>]*\balt\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi,
    (_m, dq: string | undefined, sq: string | undefined) => {
      const alt = (dq ?? sq ?? '').trim();
      return alt ? `[${alt}]` : '';
    },
  );
  return decodeEntities(withImgAlt.replace(/<[^>]+>/g, ''));
}

function htmlToPlainTextInner(html: string, preBlocks: string[]): string {
  const stashPre = (content: string): string => {
    const idx = preBlocks.length;
    preBlocks.push(content);
    return `\n\n\uE000PRE${idx}\uE000\n\n`;
  };

  let text = html.replace(/\r\n/g, '\n');

  // Remove non-content blocks and comments
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/<(script|style|head|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');

  // Preserve <pre> code blocks verbatim before collapsing whitespace
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_m, inner: string) => {
    const stripped = decodeEntities(inner.replace(/<[^>]+>/g, '')).replace(/^\n+|\n+$/g, '');
    return stashPre(`\`\`\`\n${stripped}\n\`\`\``);
  });

  // Inline code
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_m, inner: string) => {
    const code = decodeEntities(inner.replace(/<[^>]+>/g, ''));
    return `\`${code}\``;
  });

  // Links: preserve URL inline as `Link text (https://...)`
  text = text.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_m, attrs: string, inner: string) => {
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const href = decodeEntities(hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim();
    const label = stripTagsToText(inner).replace(/\s+/g, ' ').trim();

    if (!href || href.startsWith('#') || !isSafeEmailUrl(href)) {
      return label;
    }
    if (!label) {
      return href;
    }
    const normalizedHref = href.replace(/^mailto:/i, '');
    if (label === href || label === normalizedHref) {
      return label;
    }
    return `${label} (${href})`;
  });

  // Images with alt text
  text = text.replace(/<img\b([^>]*)>/gi, (_m, attrs: string) => {
    const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const alt = decodeEntities(altMatch?.[1] ?? altMatch?.[2] ?? '').trim();
    return alt ? `[${alt}]` : '';
  });

  // Headings h1..h6
  text = text.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi,
    (_m, levelStr: string, inner: string) => {
      const level = Number.parseInt(levelStr, 10);
      const headingText = stripTagsToText(inner).replace(/\s+/g, ' ').trim();
      if (!headingText) {
        return '';
      }
      return `\n\n${'#'.repeat(level)} ${headingText}\n\n`;
    },
  );

  // Horizontal rules
  text = text.replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n');

  // Blockquotes (handle iteratively from innermost outward, sharing preBlocks)
  let prevQuote = '';
  while (text !== prevQuote && /<blockquote\b/i.test(text)) {
    prevQuote = text;
    text = text.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote\s*>/gi, (_m, inner: string) => {
      const innerPlain = htmlToPlainTextInner(inner, preBlocks);
      if (!innerPlain) {
        return '';
      }
      const quoted = innerPlain
        .split('\n')
        .map((line) => (line.trim() ? `> ${line}` : '>'))
        .join('\n');
      return `\n\n${quoted}\n\n`;
    });
  }

  // Ordered lists
  text = text.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol\s*>/gi, (_m, inner: string) => {
    const items: string[] = [];
    const liRegex = /<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi;
    let idx = 1;
    for (let liMatch = liRegex.exec(inner); liMatch !== null; liMatch = liRegex.exec(inner)) {
      const itemText = stripTagsToText(liMatch[1] ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      items.push(`${idx++}. ${itemText}`);
    }
    return items.length > 0 ? `\n\n${items.join('\n')}\n\n` : '';
  });

  // Unordered lists
  text = text.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul\s*>/gi, (_m, inner: string) => {
    const items: string[] = [];
    const liRegex = /<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi;
    for (let liMatch = liRegex.exec(inner); liMatch !== null; liMatch = liRegex.exec(inner)) {
      const itemText = stripTagsToText(liMatch[1] ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      items.push(`- ${itemText}`);
    }
    return items.length > 0 ? `\n\n${items.join('\n')}\n\n` : '';
  });

  // Fallback for standalone <li>
  text = text.replace(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi, (_m, inner: string) => {
    const itemText = stripTagsToText(inner).replace(/\s+/g, ' ').trim();
    return `\n- ${itemText}`;
  });

  // Line breaks and block-level boundaries
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(
    /<\/(?:p|div|section|article|header|footer|tr|table|figure|figcaption)\s*>/gi,
    '\n\n',
  );
  text = text.replace(
    /<(?:p|div|section|article|header|footer|tr|table|figure|figcaption)\b[^>]*>/gi,
    '\n\n',
  );
  text = text.replace(/<\/(?:td|th)\s*>/gi, '  ');

  // Strip remaining HTML tags and decode entities
  text = decodeEntities(text.replace(/<[^>]+>/g, ''));

  // Normalize whitespace line-by-line (while placeholders protect <pre> blocks)
  const lines = text.split('\n').map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim());
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Converts HTML into clean, readable `text/plain` for multipart email delivery.
 * Preserves headings, paragraphs, list bullets/numbers, blockquotes, code blocks,
 * and inline link URLs (`Link text (https://...)`).
 */
export function htmlToPlainText(html: string): string {
  const preBlocks: string[] = [];
  const normalized = htmlToPlainTextInner(html, preBlocks);
  if (preBlocks.length === 0) {
    return normalized;
  }

  // Restore verbatim <pre> blocks (also prefixing lines with `> ` if inside a blockquote line)
  const restored = normalized.replace(
    /(^|\n)(> )*\uE000PRE(\d+)\uE000/g,
    (_m, lead: string, quotePrefix: string | undefined, num: string) => {
      const block = preBlocks[Number.parseInt(num, 10)] ?? '';
      if (!quotePrefix) {
        return `${lead}${block}`;
      }
      return `${lead}${block
        .split('\n')
        .map((l) => `${quotePrefix}${l}`)
        .join('\n')}`;
    },
  );

  return restored.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Extracts a clean plain-text excerpt truncated cleanly at a word boundary.
 */
export function extractExcerpt(html: string, maxChars = 280): string {
  const sanitized = sanitizeEmailHtml(html);
  // Strip tags cleanly with spacing around block tags so words don't glue together
  const spaced = sanitized
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?(?:p|div|h[1-6]|li|blockquote|pre|tr|section|article)\b[^>]*>/gi, ' ');
  const plain = decodeEntities(spaced.replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();

  if (!plain || plain.length <= maxChars) {
    return plain;
  }

  if (maxChars <= 1) {
    return plain.slice(0, Math.max(0, maxChars));
  }

  const budget = maxChars - 1; // Reserve 1 char for '…'
  const slice = plain.slice(0, budget);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > Math.floor(budget * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\s-]+$/, '')}…`;
}

/**
 * Interpolates template variables:
 * - `{{metadata.first_name | there}}`
 * - `{{metadata.first_name}}`
 * - `{{unsubscribe_url}}`
 * - `{{canonical_url}}`
 *
 * When `shouldEscapeHtml` is true, substituted values are HTML-escaped to prevent XSS.
 */
export function interpolateTemplate(
  template: string,
  vars: TemplateVars,
  shouldEscapeHtml: boolean,
): string {
  const format = (value: string): string => (shouldEscapeHtml ? escapeHtml(value) : value);

  return template.replace(
    /\{\{\s*(metadata\.([a-zA-Z0-9_.-]+)|unsubscribe_url|canonical_url)(?:\s*\|\s*([^{}]*?))?\s*\}\}/g,
    (_full, expr: string, metaKey: string | undefined, fallbackRaw: string | undefined) => {
      const fallback = (fallbackRaw ?? '').trim();
      let resolved: string | undefined;

      if (expr === 'unsubscribe_url') {
        resolved = vars.unsubscribeUrl;
      } else if (expr === 'canonical_url') {
        resolved = vars.canonicalUrl;
      } else if (metaKey) {
        resolved = vars.metadata?.[metaKey];
      }

      const finalValue = resolved && resolved.trim().length > 0 ? resolved : fallback;
      return format(finalValue);
    },
  );
}

function sanitizeAccentColor(color?: string): string {
  const candidate = (color ?? '').trim();
  if (!candidate) {
    return '#111111';
  }
  if (
    /^#[0-9a-fA-F]{3,8}$/.test(candidate) ||
    /^(?:rgb|hsl)a?\(\s*[0-9.,%\s/]+\s*\)$/i.test(candidate) ||
    /^[a-zA-Z]{3,24}$/.test(candidate)
  ) {
    return candidate;
  }
  return '#111111';
}

function safeHttpUrl(url?: string): string | undefined {
  if (!url) {
    return undefined;
  }
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

/**
 * Minimal, typography-first personal-letter HTML email shell inspired by Buttondown's
 * understated layout. Works cleanly across Apple Mail, Gmail, Fastmail, and Outlook.
 */
export function defaultEmailShell(ctx: EmailShellContext): string {
  const accent = sanitizeAccentColor(ctx.accentColor);
  const safeSiteUrl = safeHttpUrl(ctx.siteUrl);
  const safeCanonical = safeHttpUrl(ctx.canonicalUrl);
  const safeUnsubscribe = safeHttpUrl(ctx.unsubscribeUrl);

  const headerSection = ctx.headerHtml
    ? `<div class="syndik8-header" style="margin:0 0 24px 0;">${ctx.headerHtml}</div>`
    : `<div class="syndik8-header" style="margin:0 0 24px 0;font-size:14px;color:#6b7280;">${
        safeSiteUrl
          ? `<a href="${escapeHtml(safeSiteUrl)}" style="color:#6b7280;text-decoration:none;font-weight:600;">${escapeHtml(ctx.publicationName)}</a>`
          : `<span style="font-weight:600;">${escapeHtml(ctx.publicationName)}</span>`
      }${
        safeCanonical
          ? ` &middot; <a href="${escapeHtml(safeCanonical)}" style="color:${accent};text-decoration:underline;">Read on the web</a>`
          : ''
      }</div>`;

  const footerParts: string[] = [];
  if (ctx.footerHtml) {
    footerParts.push(
      `<div class="syndik8-custom-footer" style="margin:0 0 12px 0;">${ctx.footerHtml}</div>`,
    );
  }

  const metaLineParts: string[] = [];
  if (safeCanonical) {
    metaLineParts.push(
      `<a href="${escapeHtml(safeCanonical)}" style="color:#6b7280;text-decoration:underline;">Read on the web</a>`,
    );
  }
  if (safeUnsubscribe) {
    metaLineParts.push(
      `<a href="${escapeHtml(safeUnsubscribe)}" style="color:#6b7280;text-decoration:underline;">Unsubscribe</a>`,
    );
  }
  if (metaLineParts.length > 0) {
    footerParts.push(`<p style="margin:0 0 6px 0;">${metaLineParts.join(' &middot; ')}</p>`);
  }
  if (ctx.physicalAddress?.trim()) {
    footerParts.push(
      `<p style="margin:0;color:#9ca3af;">${escapeHtml(ctx.physicalAddress.trim())}</p>`,
    );
  }

  const footerSection =
    footerParts.length > 0
      ? `<hr style="border:0;border-top:1px solid #e5e7eb;margin:32px 0 20px 0;" />
<div class="syndik8-footer" style="font-size:13px;line-height:1.5;color:#6b7280;">
${footerParts.join('\n')}
</div>`
      : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(ctx.subject)}</title>
<style>
  body { margin: 0; padding: 0; background-color: #ffffff; color: #1f2328; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; font-size: 16px; line-height: 1.65; -webkit-font-smoothing: antialiased; }
  a { color: ${accent}; }
  h1, h2, h3, h4 { color: #111827; line-height: 1.3; margin: 1.5em 0 0.6em; }
  h1 { font-size: 24px; }
  h2 { font-size: 20px; }
  h3 { font-size: 17px; }
  p { margin: 0 0 1em; }
  ul, ol { margin: 0 0 1em; padding-left: 1.4em; }
  li { margin: 0.3em 0; }
  blockquote { margin: 1.2em 0; padding: 0.2em 0 0.2em 1em; border-left: 3px solid #d1d5db; color: #4b5563; }
  pre { margin: 1.2em 0; padding: 14px 16px; background: #f6f8fa; border-radius: 6px; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 14px; line-height: 1.5; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 0.9em; background: #f6f8fa; padding: 0.15em 0.35em; border-radius: 4px; }
  pre code { background: transparent; padding: 0; font-size: inherit; }
  img { max-width: 100%; height: auto; border-radius: 4px; }
  hr { border: 0; border-top: 1px solid #e5e7eb; margin: 24px 0; }
</style>
</head>
<body style="margin:0;padding:0;background-color:#ffffff;color:#1f2328;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.65;">
<div class="syndik8-container" style="max-width:600px;margin:0 auto;padding:32px 20px;">
${headerSection}
<div class="syndik8-body">
${ctx.bodyHtml}
</div>
${footerSection}
</div>
</body>
</html>`;
}

/**
 * Renders a complete multipart email (`subject`, `html`, `text`) with sanitization,
 * relative URL resolution, template variable interpolation, and HTML shell wrapping.
 */
export function renderEmail(input: RenderEmailInput): RenderedEmail {
  const { config } = input;
  const includeUnsubscribe = input.includeUnsubscribe ?? Boolean(input.unsubscribeUrl);
  const safeCanonical = safeHttpUrl(input.canonicalUrl);
  const safeUnsubscribe = includeUnsubscribe ? (safeHttpUrl(input.unsubscribeUrl) ?? '') : '';

  const templateVars: TemplateVars = {
    metadata: input.metadata,
    unsubscribeUrl: safeUnsubscribe || undefined,
    canonicalUrl: safeCanonical,
  };

  const renderedSubject = interpolateTemplate(input.subject, templateVars, false);

  const sanitizedBody = sanitizeEmailHtml(input.bodyHtml);
  const resolvedBody = resolveRelativeUrls(sanitizedBody, config.publication.siteUrl);
  const interpolatedBodyHtml = interpolateTemplate(resolvedBody, templateVars, true);

  const rawTextBase = input.bodyText !== undefined ? input.bodyText : htmlToPlainText(resolvedBody);
  const interpolatedTextBody = interpolateTemplate(rawTextBase, templateVars, false);

  const headerHtml = config.template?.headerHtml
    ? interpolateTemplate(
        resolveRelativeUrls(
          sanitizeEmailHtml(config.template.headerHtml),
          config.publication.siteUrl,
        ),
        templateVars,
        true,
      )
    : undefined;

  const footerHtml = config.template?.footerHtml
    ? interpolateTemplate(
        resolveRelativeUrls(
          sanitizeEmailHtml(config.template.footerHtml),
          config.publication.siteUrl,
        ),
        templateVars,
        true,
      )
    : undefined;

  const shellCtx: EmailShellContext = {
    publicationName: config.publication.name,
    siteUrl: config.publication.siteUrl,
    subject: renderedSubject,
    bodyHtml: interpolatedBodyHtml,
    canonicalUrl: safeCanonical,
    unsubscribeUrl: safeUnsubscribe,
    accentColor: sanitizeAccentColor(config.template?.accentColor),
    headerHtml,
    footerHtml,
    physicalAddress: config.template?.physicalAddress,
  };

  const html = config.template?.customShell
    ? config.template.customShell(shellCtx)
    : defaultEmailShell(shellCtx);

  const textFooterLines: string[] = [];
  if (safeCanonical && !interpolatedTextBody.includes(safeCanonical)) {
    textFooterLines.push(`Read on the web: ${safeCanonical}`);
  }
  if (safeUnsubscribe) {
    textFooterLines.push(`Unsubscribe: ${safeUnsubscribe}`);
  }
  if (config.template?.physicalAddress?.trim()) {
    textFooterLines.push(config.template.physicalAddress.trim());
  }

  const text =
    textFooterLines.length > 0
      ? `${interpolatedTextBody}\n\n---\n${textFooterLines.join('\n')}`
      : interpolatedTextBody;

  return {
    subject: renderedSubject,
    html,
    text,
  };
}

/**
 * Builds RFC 8058 one-click unsubscribe headers (plus `Precedence: bulk` for campaigns).
 */
export function buildUnsubscribeHeaders(
  unsubscribeUrl: string,
  isCampaign = true,
): Record<string, string> {
  const headers: Record<string, string> = {
    'List-Unsubscribe': `<${unsubscribeUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
  if (isCampaign) {
    headers.Precedence = 'bulk';
  }
  return headers;
}

/**
 * Renders the double opt-in confirmation email (transactional, no unsubscribe footer).
 */
export function renderConfirmationEmail(params: {
  config: Syndik8Config;
  confirmUrl: string;
  metadata?: Record<string, string>;
}): RenderedEmail {
  const { config, confirmUrl, metadata } = params;
  const accent = sanitizeAccentColor(config.template?.accentColor);
  const pubName = escapeHtml(config.publication.name);
  const safeConfirmUrl = escapeHtml(confirmUrl);

  const bodyHtml = [
    '<p>Hi {{metadata.first_name | there}},</p>',
    `<p>Please confirm your subscription to <strong>${pubName}</strong> by clicking the link below:</p>`,
    `<p style="margin:24px 0;"><a href="${safeConfirmUrl}" style="display:inline-block;padding:10px 18px;background-color:${accent};color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">Confirm subscription</a></p>`,
    `<p style="font-size:14px;color:#6b7280;">Or copy and paste this URL into your browser:<br /><a href="${safeConfirmUrl}">${safeConfirmUrl}</a></p>`,
    `<p style="font-size:14px;color:#6b7280;">If you didn't request this, you can safely ignore this email.</p>`,
  ].join('\n');

  const bodyText = [
    'Hi {{metadata.first_name | there}},',
    '',
    `Please confirm your subscription to ${config.publication.name} by opening this link:`,
    confirmUrl,
    '',
    "If you didn't request this, you can safely ignore this email.",
  ].join('\n');

  return renderEmail({
    config,
    subject: `Confirm your subscription to ${config.publication.name}`,
    bodyHtml,
    bodyText,
    metadata,
    includeUnsubscribe: false,
  });
}

/**
 * Renders the optional welcome email sent after double opt-in confirmation.
 * Returns `null` when `config.welcomeEmail` is missing or disabled.
 */
export function renderWelcomeEmail(params: {
  config: Syndik8Config;
  unsubscribeUrl: string;
  metadata?: Record<string, string>;
}): (RenderedEmail & { headers: Record<string, string> }) | null {
  const { config, unsubscribeUrl, metadata } = params;
  if (!config.welcomeEmail?.enabled) {
    return null;
  }

  const bodyHtml = markdownToHtml(config.welcomeEmail.markdown);
  const rendered = renderEmail({
    config,
    subject: config.welcomeEmail.subject,
    bodyHtml,
    unsubscribeUrl,
    metadata,
    includeUnsubscribe: true,
  });

  return {
    ...rendered,
    headers: buildUnsubscribeHeaders(unsubscribeUrl, false),
  };
}

/**
 * Renders an owner preview email for `draft` approval or `auto` grace-window notice.
 */
export function renderOwnerPreviewEmail(params: {
  config: Syndik8Config;
  send: Pick<
    SendRecord,
    'id' | 'subject' | 'bodyHtml' | 'bodyText' | 'canonicalUrl' | 'status' | 'scheduledFor'
  >;
  recipientCount: number;
  approveUrl?: string;
  cancelUrl?: string;
}): RenderedEmail {
  const { config, send, recipientCount, approveUrl, cancelUrl } = params;
  const accent = sanitizeAccentColor(config.template?.accentColor);
  const isScheduled = send.status === 'scheduled' && Boolean(send.scheduledFor);
  const subjectPrefix = isScheduled ? '[Scheduled]' : '[Preview]';

  const statusLine = isScheduled
    ? `Scheduled to send automatically at <strong>${escapeHtml(send.scheduledFor ?? '')}</strong>.`
    : 'Draft awaiting your approval before sending.';

  const actionsHtml: string[] = [];
  if (approveUrl) {
    actionsHtml.push(
      `<a href="${escapeHtml(approveUrl)}" style="display:inline-block;padding:8px 14px;background-color:${accent};color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;margin-right:10px;">Approve &amp; Send</a>`,
    );
  }
  if (cancelUrl) {
    actionsHtml.push(
      `<a href="${escapeHtml(cancelUrl)}" style="display:inline-block;padding:8px 14px;border:1px solid #d1d5db;color:#374151;text-decoration:none;border-radius:6px;font-weight:600;">Cancel Send</a>`,
    );
  }

  const bannerHtml = `<div style="padding:16px;margin:0 0 24px 0;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;font-size:14px;">
<p style="margin:0 0 6px 0;"><strong>${escapeHtml(config.publication.name)} &mdash; Owner Preview</strong></p>
<p style="margin:0 0 6px 0;">${statusLine}</p>
<p style="margin:0 0 12px 0;color:#4b5563;">Send ID: <code>${escapeHtml(send.id)}</code> &middot; Recipients: <strong>${recipientCount}</strong></p>
${actionsHtml.length > 0 ? `<p style="margin:0;">${actionsHtml.join(' ')}</p>` : ''}
</div>
<hr />`;

  const bannerTextLines = [
    `${config.publication.name} — Owner Preview`,
    isScheduled
      ? `Status: Scheduled for ${send.scheduledFor}`
      : 'Status: Draft awaiting your approval',
    `Send ID: ${send.id} | Recipients: ${recipientCount}`,
  ];
  if (approveUrl) {
    bannerTextLines.push(`Approve & Send: ${approveUrl}`);
  }
  if (cancelUrl) {
    bannerTextLines.push(`Cancel Send: ${cancelUrl}`);
  }
  bannerTextLines.push('---', '');

  return renderEmail({
    config,
    subject: `${subjectPrefix} ${send.subject}`,
    bodyHtml: `${bannerHtml}\n${send.bodyHtml}`,
    bodyText: `${bannerTextLines.join('\n')}${send.bodyText}`,
    canonicalUrl: send.canonicalUrl ?? undefined,
    includeUnsubscribe: false,
  });
}

/**
 * Renders a personalized campaign email for a single active subscriber along with
 * RFC 8058 one-click unsubscribe and `Precedence: bulk` headers.
 */
export function renderCampaignEmailForSubscriber(params: {
  config: Syndik8Config;
  send: Pick<SendRecord, 'id' | 'subject' | 'bodyHtml' | 'bodyText' | 'canonicalUrl'>;
  subscriber: Pick<Subscriber, 'id' | 'email' | 'metadata'>;
  unsubscribeUrl: string;
}): RenderedEmail & { headers: Record<string, string> } {
  const { config, send, subscriber, unsubscribeUrl } = params;

  const rendered = renderEmail({
    config,
    subject: send.subject,
    bodyHtml: send.bodyHtml,
    bodyText: send.bodyText,
    canonicalUrl: send.canonicalUrl ?? undefined,
    unsubscribeUrl,
    metadata: subscriber.metadata,
    includeUnsubscribe: true,
  });

  return {
    ...rendered,
    headers: buildUnsubscribeHeaders(unsubscribeUrl, true),
  };
}

/**
 * Renders a parsed RSS/Atom feed item into sanitized HTML, plain text, and excerpt
 * respecting `feedConfig.renderMode` (`'full'` or `'excerpt'`, falling back to
 * `'excerpt'` when the feed lacks a full `<content:encoded>` / `<content>` body).
 */
export function renderFeedItemContent(
  item: ParsedFeedItem,
  feedConfig: Pick<FeedConfig, 'renderMode'>,
  siteUrl: string,
): RenderedFeedItemContent {
  const requestedMode: RenderMode = feedConfig.renderMode ?? 'full';
  const resolvedItemUrl = item.url ? resolveSingleUrl(item.url, siteUrl) : '';
  const canonicalUrl = safeHttpUrl(resolvedItemUrl) ?? '';

  const hasFullContent = Boolean(item.contentHtml && item.contentHtml.trim().length > 0);

  if (requestedMode === 'full' && hasFullContent) {
    const sanitized = sanitizeEmailHtml(item.contentHtml ?? '');
    const bodyHtml = resolveRelativeUrls(sanitized, siteUrl).trim();
    const bodyText = htmlToPlainText(bodyHtml);
    const excerpt = extractExcerpt(bodyHtml);

    return {
      subject: item.title,
      canonicalUrl,
      bodyHtml,
      bodyText,
      excerpt,
      renderMode: 'full',
    };
  }

  // Excerpt mode or fallback when feed lacks full body
  const sourceHtml = item.summaryHtml?.trim() || item.contentHtml?.trim() || '';
  const sanitizedSource = resolveRelativeUrls(sanitizeEmailHtml(sourceHtml), siteUrl);
  const excerpt = extractExcerpt(sanitizedSource, 320);

  const parts: string[] = [];
  if (excerpt) {
    parts.push(`<p>${escapeHtml(excerpt)}</p>`);
  }
  if (canonicalUrl) {
    parts.push(`<p><a href="${escapeHtml(canonicalUrl)}">Read on site &rarr;</a></p>`);
  }

  const bodyHtml = parts.join('\n');
  const bodyText = htmlToPlainText(bodyHtml);

  return {
    subject: item.title,
    canonicalUrl,
    bodyHtml,
    bodyText,
    excerpt,
    renderMode: 'excerpt',
  };
}
