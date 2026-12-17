import { decodeEntities } from './feed.js';

export interface Frontmatter {
  title?: string;
  subject?: string;
  description?: string;
  url?: string;
  canonicalUrl?: string;
  tags: string[];
  raw: Record<string, string | string[]>;
}

export interface ParsedMarkdown {
  frontmatter: Frontmatter;
  body: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function parseInlineYamlArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) {
    return [];
  }
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? '';
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        current += ch + (inner[i + 1] ?? '');
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      const val = unquoteYamlScalar(current);
      if (val) {
        items.push(val);
      }
      current = '';
    } else {
      current += ch;
    }
  }

  const lastVal = unquoteYamlScalar(current);
  if (lastVal) {
    items.push(lastVal);
  }
  return items;
}

/**
 * Parses optional YAML frontmatter (`--- ... ---`) at the top of a Markdown document.
 */
export function parseFrontmatter(raw: string): ParsedMarkdown {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);

  if (!match) {
    return {
      frontmatter: { tags: [], raw: {} },
      body: normalized,
    };
  }

  const yamlBlock = match[1] ?? '';
  const body = normalized.slice(match[0].length);
  const rawMap: Record<string, string | string[]> = {};
  const lines = yamlBlock.split('\n');

  let currentArrayKey: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    // YAML block sequence item: "  - value"
    const listMatch = /^[ \t]+-[ \t]+(.*)$/.exec(line);
    if (listMatch && currentArrayKey) {
      const existing = rawMap[currentArrayKey];
      const item = unquoteYamlScalar(listMatch[1] ?? '');
      if (Array.isArray(existing)) {
        if (item) {
          existing.push(item);
        }
      } else {
        rawMap[currentArrayKey] = item ? [item] : [];
      }
      continue;
    }

    currentArrayKey = null;
    const kvMatch = /^([a-zA-Z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!kvMatch) {
      continue;
    }

    const key = kvMatch[1] ?? '';
    const valPart = (kvMatch[2] ?? '').trim();

    if (!valPart) {
      rawMap[key] = [];
      currentArrayKey = key;
    } else if (valPart.startsWith('[') && valPart.endsWith(']')) {
      rawMap[key] = parseInlineYamlArray(valPart);
    } else {
      rawMap[key] = unquoteYamlScalar(valPart);
    }
  }

  const getString = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = rawMap[k];
      if (typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
    return undefined;
  };

  const rawTags = rawMap.tags;
  let tags: string[] = [];
  if (Array.isArray(rawTags)) {
    tags = rawTags.map((t) => t.trim()).filter(Boolean);
  } else if (typeof rawTags === 'string' && rawTags.trim()) {
    tags = rawTags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }

  const frontmatter: Frontmatter = {
    title: getString('title'),
    subject: getString('subject'),
    description: getString('description'),
    url: getString('url'),
    canonicalUrl: getString('canonicalUrl', 'canonical_url'),
    tags,
    raw: rawMap,
  };

  return { frontmatter, body };
}

/**
 * Decodes HTML entities leniently (including HTML5 semicolon-optional numeric entities
 * like `&#58`, `&#x3a`, and `&colon;`/`&tab;`/`&newline;`) for security URL/CSS inspection.
 */
function decodeSecurityEntities(raw: string): string {
  const preDecoded = raw
    .replace(/&#x([0-9a-fA-F]+);?/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return '';
      }
      return String.fromCodePoint(cp);
    })
    .replace(/&#([0-9]+);?/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return '';
      }
      return String.fromCodePoint(cp);
    })
    .replace(/&colon;?/gi, ':')
    .replace(/&tab;?/gi, '\t')
    .replace(/&newline;?/gi, '\n');

  return decodeEntities(preDecoded);
}

function isNormalizedSafeUrl(normalized: string): boolean {
  if (!normalized) {
    return true;
  }
  if (
    normalized.startsWith('#') ||
    normalized.startsWith('{{') ||
    normalized.startsWith('/') ||
    normalized.startsWith('./') ||
    normalized.startsWith('../') ||
    normalized.startsWith('?')
  ) {
    return true;
  }
  if (
    normalized.startsWith('http://') ||
    normalized.startsWith('https://') ||
    normalized.startsWith('mailto:') ||
    normalized.startsWith('tel:') ||
    normalized.startsWith('sms:')
  ) {
    return true;
  }
  if (normalized.startsWith('data:')) {
    // Allow only non-script raster image data URIs
    return /^data:image\/(png|jpe?g|gif|webp);/i.test(normalized);
  }
  // Scheme-less relative path: no ':' appears before the first '/', '?', or '#'
  const colonIdx = normalized.indexOf(':');
  if (colonIdx === -1) {
    return true;
  }
  const delimiterIdx = normalized.search(/[/?#]/);
  return delimiterIdx !== -1 && delimiterIdx < colonIdx;
}

/**
 * Allowlist check for URLs in email HTML attributes (`href`, `src`, etc.).
 * Permits only `http:`, `https:`, `mailto:`, `tel:`, `sms:`, safe raster `data:image/*;`,
 * `#` fragments, `{{...}}` template placeholders, and scheme-less relative URLs.
 * Rejects `javascript:`, `vbscript:`, `data:text/html`, `data:image/svg+xml`, and all
 * unknown schemes — even when obfuscated with semicolon-less numeric entities, `&colon;`,
 * control characters, or whitespace.
 */
function stripControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      out += input.charAt(i);
    }
  }
  return out;
}

export function isSafeEmailUrl(rawUrl: string): boolean {
  const decoded = decodeSecurityEntities(rawUrl);
  const normalized = stripControlChars(decoded).replace(/\s+/g, '').toLowerCase();
  if (!isNormalizedSafeUrl(normalized)) {
    return false;
  }

  // Also guard against quirk-mode 2-digit hex / decimal colon entities immediately followed
  // by hex/digit characters (e.g. `javascript&#x3aalert(1)` where `a` is a hex digit).
  if (/&#(?:x0*3a|0*58)/i.test(rawUrl)) {
    const colonForced = stripControlChars(
      decodeSecurityEntities(rawUrl.replace(/&#(?:x0*3a|0*58);?/gi, ':')),
    )
      .replace(/\s+/g, '')
      .toLowerCase();
    if (!isNormalizedSafeUrl(colonForced)) {
      return false;
    }
  }

  return true;
}

const URL_ATTRIBUTES = new Set([
  'href',
  'src',
  'action',
  'xlink:href',
  'poster',
  'background',
  'cite',
  'data',
]);

const STRIP_WITH_CONTENT_TAGS = [
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'applet',
  'form',
  'textarea',
  'select',
  'button',
];

const STRIP_SELF_TAGS = [
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'base',
  'meta',
  'link',
];

function sanitizeInlineStyle(styleValue: string): string {
  const decoded = decodeSecurityEntities(styleValue);
  const compact = stripControlChars(decoded);
  if (
    /expression\s*\(/i.test(compact) ||
    /behavior\s*:/i.test(compact) ||
    /-moz-binding\s*:/i.test(compact) ||
    /url\s*\(\s*['"]?\s*(?:javascript|vbscript|data\s*:\s*text\/html|data\s*:\s*image\/svg)/i.test(
      compact,
    )
  ) {
    return '';
  }
  return styleValue;
}

function sanitizeTagAttributes(tagName: string, attrsRaw: string, selfClosing: boolean): string {
  if (!attrsRaw.trim()) {
    return selfClosing ? `<${tagName} />` : `<${tagName}>`;
  }

  const kept: string[] = [];
  const attrRegex = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  for (let match = attrRegex.exec(attrsRaw); match !== null; match = attrRegex.exec(attrsRaw)) {
    const attrName = match[1] ?? '';
    const lowerName = attrName.toLowerCase();

    // Strip all event handlers (on*) and dangerous attributes
    if (lowerName.startsWith('on') || lowerName === 'srcdoc' || lowerName === 'formaction') {
      continue;
    }

    const hasValue = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined;
    if (!hasValue) {
      kept.push(attrName);
      continue;
    }

    const rawVal = match[2] ?? match[3] ?? match[4] ?? '';

    if (URL_ATTRIBUTES.has(lowerName)) {
      if (!isSafeEmailUrl(rawVal)) {
        continue;
      }
      kept.push(`${attrName}="${rawVal.replace(/"/g, '&quot;')}"`);
      continue;
    }

    if (lowerName === 'style') {
      const safeStyle = sanitizeInlineStyle(rawVal);
      if (safeStyle.trim()) {
        kept.push(`style="${safeStyle.replace(/"/g, '&quot;')}"`);
      }
      continue;
    }

    kept.push(`${attrName}="${rawVal.replace(/"/g, '&quot;')}"`);
  }

  const attrString = kept.length > 0 ? ` ${kept.join(' ')}` : '';
  return selfClosing ? `<${tagName}${attrString} />` : `<${tagName}${attrString}>`;
}

/**
 * Strips unsafe tags (`<script>`, `<style>`, `<iframe>`, `<object>`, `<embed>`, `<form>`,
 * `<input>`, etc.), `on*` event handler attributes, and `javascript:` / `vbscript:` /
 * `data:text/html` URLs from email HTML.
 */
export function sanitizeEmailHtml(html: string): string {
  let current = html;
  let previous = '';

  // Loop to fixed point so nested obfuscated tags like `<scr<script>ipt>` cannot reassemble.
  let iterations = 0;
  while (current !== previous && iterations < 10) {
    previous = current;
    iterations++;

    // Remove HTML comments
    current = current.replace(/<!--[\s\S]*?-->/g, '');

    // Remove paired dangerous tags and their entire contents
    for (const tag of STRIP_WITH_CONTENT_TAGS) {
      const pairedRegex = new RegExp(
        `<${tag}(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^<>"'])*>[\\s\\S]*?<\\/${tag}\\s*>`,
        'gi',
      );
      current = current.replace(pairedRegex, '');
    }

    // Remove standalone/self-closing/closing dangerous tags (except open script/style/iframe handled after paired loop)
    const stripTagGroup = STRIP_SELF_TAGS.filter(
      (t) => t !== 'script' && t !== 'style' && t !== 'iframe',
    ).join('|');
    const standaloneRegex = new RegExp(
      `<\\/?(?:${stripTagGroup})(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^<>"'])*\\/?>`,
      'gi',
    );
    current = current.replace(standaloneRegex, '');
  }

  // After all paired tags (including nested reassemblies) are stripped, remove any
  // genuinely unclosed trailing <script>, <style>, or <iframe> blocks and stray closing tags.
  for (const tag of ['script', 'style', 'iframe']) {
    const unclosedRegex = new RegExp(
      `<${tag}(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^<>"'])*>[\\s\\S]*$`,
      'gi',
    );
    current = current.replace(unclosedRegex, '');
    const strayRegex = new RegExp(`<\\/?${tag}(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^<>"'])*\\/?>`, 'gi');
    current = current.replace(strayRegex, '');
  }

  // Sanitize attributes on all remaining opening tags (including slash-separated attrs like `<img/onerror=...>`)
  return current.replace(
    /<([a-zA-Z][a-zA-Z0-9:-]*)((?:(?:[\s]+|\/(?!>))(?:"[^"]*"|'[^']*'|[^<>"'/]|\/(?!>))*)?)\s*(\/)?>/g,
    (_full, tagName: string, attrsRaw: string, slash: string | undefined) => {
      return sanitizeTagAttributes(tagName, attrsRaw ?? '', slash === '/');
    },
  );
}

interface MarkdownLinkResult {
  html: string;
  endIndex: number;
}

/**
 * Parses `[label](url "optional title")` or `![alt](url "optional title")` with balanced parens in URLs.
 */
function parseMarkdownLinkOrImage(
  input: string,
  startIndex: number,
  isImage: boolean,
  renderInlineText: (text: string) => string,
): MarkdownLinkResult | null {
  const bracketStart = isImage ? startIndex + 1 : startIndex;
  if (input[bracketStart] !== '[') {
    return null;
  }

  // Find matching ']' allowing nested brackets (e.g. [![img](src)](href))
  let depth = 0;
  let bracketEnd = -1;
  for (let i = bracketStart; i < input.length; i++) {
    const ch = input[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) {
        bracketEnd = i;
        break;
      }
    }
  }
  if (bracketEnd === -1 || input[bracketEnd + 1] !== '(') {
    return null;
  }

  // Parse destination inside (...) allowing one level of balanced parentheses
  let parenDepth = 0;
  let parenEnd = -1;
  let inQuote: '"' | "'" | null = null;
  for (let i = bracketEnd + 1; i < input.length; i++) {
    const ch = input[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        parenEnd = i;
        break;
      }
    }
  }
  if (parenEnd === -1) {
    return null;
  }

  const label = input.slice(bracketStart + 1, bracketEnd);
  const destRaw = input.slice(bracketEnd + 2, parenEnd).trim();

  let url = destRaw;
  let title: string | undefined;

  const titleMatch = /^(?:<([^>]+)>|(\S+))\s+(?:"([^"]*)"|'([^']*)')$/.exec(destRaw);
  if (titleMatch) {
    url = titleMatch[1] ?? titleMatch[2] ?? '';
    title = titleMatch[3] ?? titleMatch[4];
  } else if (destRaw.startsWith('<') && destRaw.endsWith('>')) {
    url = destRaw.slice(1, -1).trim();
  }

  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';

  if (isImage) {
    if (!url || !isSafeEmailUrl(url)) {
      return {
        html: escapeHtml(label),
        endIndex: parenEnd + 1,
      };
    }
    return {
      html: `<img src="${escapeHtml(url)}" alt="${escapeHtml(label)}"${titleAttr} />`,
      endIndex: parenEnd + 1,
    };
  }

  const renderedLabel = renderInlineText(label);
  if (!url || !isSafeEmailUrl(url)) {
    return {
      html: renderedLabel,
      endIndex: parenEnd + 1,
    };
  }

  return {
    html: `<a href="${escapeHtml(url)}"${titleAttr}>${renderedLabel}</a>`,
    endIndex: parenEnd + 1,
  };
}

function renderInlineInner(
  text: string,
  placeholders: string[],
  alreadyProtected: boolean,
): string {
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\uE000PH${idx}\uE000`;
  };

  let work = text;

  if (!alreadyProtected) {
    // 1. Protect inline code spans (supporting multi-backtick spans)
    work = work.replace(/(`+)([\s\S]*?)\1/g, (_m, _ticks: string, code: string) => {
      const trimmed =
        code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0
          ? code.slice(1, -1)
          : code;
      return stash(`<code>${escapeHtml(trimmed)}</code>`);
    });

    // 2. Protect template expressions {{...}} so underscores inside metadata.first_name aren't italicized
    work = work.replace(/\{\{[^{}]+\}\}/g, (expr) => stash(expr));

    // 3. Protect autolinks <https://...> and <mailto:...>
    work = work.replace(/<(https?:\/\/[^\s<>]+)>/gi, (_m, url: string) => {
      const safeUrl = escapeHtml(url);
      return stash(`<a href="${safeUrl}">${safeUrl}</a>`);
    });
    work = work.replace(/<mailto:([^\s<>]+)>/gi, (_m, addr: string) => {
      const safeAddr = escapeHtml(addr);
      return stash(`<a href="mailto:${safeAddr}">${safeAddr}</a>`);
    });
  }

  // 4. Parse images and links via balanced parser
  let linked = '';
  let idx = 0;
  const renderLabel = (label: string): string => renderInlineInner(label, placeholders, true);
  while (idx < work.length) {
    if (work[idx] === '\\' && idx + 1 < work.length) {
      const next = work[idx + 1] ?? '';
      if ('\\`*_{}[]()#+-.!~<>'.includes(next)) {
        linked += stash(escapeHtml(next));
        idx += 2;
        continue;
      }
    }

    if (work[idx] === '!' && work[idx + 1] === '[') {
      const parsed = parseMarkdownLinkOrImage(work, idx, true, renderLabel);
      if (parsed) {
        linked += stash(parsed.html);
        idx = parsed.endIndex;
        continue;
      }
    }

    if (work[idx] === '[') {
      const parsed = parseMarkdownLinkOrImage(work, idx, false, renderLabel);
      if (parsed) {
        linked += stash(parsed.html);
        idx = parsed.endIndex;
        continue;
      }
    }

    linked += work[idx] ?? '';
    idx++;
  }

  work = linked;

  // 5. Escape raw `<` that are not part of an HTML tag (e.g. `a < b`), while letting
  // raw HTML tags pass through to `sanitizeEmailHtml` so dangerous tags are stripped completely.
  work = work.replace(/&(?!#?[a-zA-Z0-9]+;)/g, '&amp;');
  work = work.replace(/<(?![/?!a-zA-Z])/g, '&lt;');

  // 6. Emphasis & strikethrough
  // Bold + italic
  work = work.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  work = work.replace(
    /(?<![a-zA-Z0-9])___(.+?)___(?![a-zA-Z0-9])/g,
    '<strong><em>$1</em></strong>',
  );

  // Bold
  work = work.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  work = work.replace(/(?<![a-zA-Z0-9])__(.+?)__(?![a-zA-Z0-9])/g, '<strong>$1</strong>');

  // Strikethrough
  work = work.replace(/~~(.+?)~~/g, '<del>$1</del>');

  // Italic (avoid intraword underscores like `first_name`)
  work = work.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<em>$1</em>');
  work = work.replace(/(?<![a-zA-Z0-9_])_([^_\n]+?)_(?![a-zA-Z0-9_])/g, '<em>$1</em>');

  // Hard line breaks (two trailing spaces before newline)
  work = work.replace(/ {2,}\n/g, '<br />\n');

  return work;
}

function renderInlineMarkdown(text: string): string {
  const placeholders: string[] = [];
  let restored = renderInlineInner(text, placeholders, false);
  for (let pass = 0; pass < 5 && restored.includes('\uE000PH'); pass++) {
    restored = restored.replace(/\uE000PH(\d+)\uE000/g, (_m, num: string) => {
      return placeholders[Number.parseInt(num, 10)] ?? '';
    });
  }
  return restored;
}

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim();
  return /^(?:[-*_][ \t]*){3,}$/.test(trimmed) && /^(?:-[ \t-]*|\*[ \t*]*|_[ \t_]*)$/.test(trimmed);
}

function isHeading(line: string): RegExpExecArray | null {
  return /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line.trim());
}

function isFenceStart(line: string): { char: string; length: number; lang: string } | null {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([a-zA-Z0-9_-]*).*$/.exec(line);
  if (!m) {
    return null;
  }
  const fence = m[1] ?? '';
  return {
    char: fence[0] ?? '`',
    length: fence.length,
    lang: m[2] ?? '',
  };
}

function isUnorderedListItem(line: string): RegExpExecArray | null {
  return /^([ \t]*)([-*+])[ \t]+(.*)$/.exec(line);
}

function isOrderedListItem(line: string): RegExpExecArray | null {
  return /^([ \t]*)(\d+)[.)][ \t]+(.*)$/.exec(line);
}

function isBlockStarter(line: string): boolean {
  if (!line.trim()) {
    return true;
  }
  return Boolean(
    isFenceStart(line) ||
      isHeading(line) ||
      isHorizontalRule(line) ||
      /^[ \t]{0,3}>/.test(line) ||
      isUnorderedListItem(line) ||
      isOrderedListItem(line),
  );
}

function parseListBlock(
  lines: string[],
  startIndex: number,
  ordered: boolean,
): { html: string; nextIndex: number } {
  const firstMatch = ordered
    ? isOrderedListItem(lines[startIndex] ?? '')
    : isUnorderedListItem(lines[startIndex] ?? '');
  const baseIndent = (firstMatch?.[1] ?? '').replace(/\t/g, '  ').length;

  const items: string[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const match = ordered ? isOrderedListItem(line) : isUnorderedListItem(line);
    if (!match) {
      break;
    }
    const indent = (match[1] ?? '').replace(/\t/g, '  ').length;
    if (indent < baseIndent) {
      break;
    }
    if (indent > baseIndent) {
      // Nested list belongs to previous item
      if (items.length > 0) {
        const nestedOrdered = Boolean(isOrderedListItem(line));
        const nested = parseListBlock(lines, i, nestedOrdered);
        const prevIdx = items.length - 1;
        const prevItem = items[prevIdx] ?? '';
        items[prevIdx] = prevItem.endsWith('</li>')
          ? `${prevItem.slice(0, -5)}\n${nested.html}</li>`
          : `${prevItem}\n${nested.html}`;
        i = nested.nextIndex;
        continue;
      }
      break;
    }

    const itemLines: string[] = [match[3] ?? ''];
    i++;

    // Gather continuation lines or nested lists for this list item
    while (i < lines.length) {
      const nextLine = lines[i] ?? '';
      if (!nextLine.trim()) {
        // Peek ahead: if next non-empty line is another list item at same indent or indented continuation
        if (i + 1 < lines.length) {
          const afterBlank = lines[i + 1] ?? '';
          const sameListMatch = ordered
            ? isOrderedListItem(afterBlank)
            : isUnorderedListItem(afterBlank);
          if (sameListMatch) {
            i++;
            break;
          }
          const afterIndent = (afterBlank.match(/^[ \t]*/) ?? [''])[0].replace(/\t/g, '  ').length;
          if (afterIndent > baseIndent && afterBlank.trim()) {
            i++;
            continue;
          }
        }
        break;
      }

      const nextListMatch = isUnorderedListItem(nextLine) ?? isOrderedListItem(nextLine);
      if (nextListMatch) {
        const nextIndent = (nextListMatch[1] ?? '').replace(/\t/g, '  ').length;
        if (nextIndent > baseIndent) {
          // Handle nested list below
          break;
        }
        break;
      }

      if (isFenceStart(nextLine) || isHeading(nextLine) || isHorizontalRule(nextLine)) {
        break;
      }

      itemLines.push(nextLine.trim());
      i++;
    }

    let itemHtml = renderInlineMarkdown(itemLines.join('\n'));

    // Attach immediately following nested list if present
    if (i < lines.length) {
      const peek = lines[i] ?? '';
      const peekUnordered = isUnorderedListItem(peek);
      const peekOrdered = isOrderedListItem(peek);
      const peekMatch = peekUnordered ?? peekOrdered;
      if (peekMatch) {
        const peekIndent = (peekMatch[1] ?? '').replace(/\t/g, '  ').length;
        if (peekIndent > baseIndent) {
          const nested = parseListBlock(lines, i, Boolean(peekOrdered));
          itemHtml += `\n${nested.html}`;
          i = nested.nextIndex;
        }
      }
    }

    items.push(`<li>${itemHtml}</li>`);
  }

  const tag = ordered ? 'ol' : 'ul';
  return {
    html: `<${tag}>\n${items.join('\n')}\n</${tag}>`,
    nextIndex: i,
  };
}

function renderBlocks(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = isFenceStart(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      const closeRegex = new RegExp(`^[ \\t]{0,3}${fence.char}{${fence.length},}[ \\t]*$`);
      while (i < lines.length && !closeRegex.test(lines[i] ?? '')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) {
        i++; // consume closing fence
      }
      const langClass = fence.lang ? ` class="language-${escapeHtml(fence.lang)}"` : '';
      blocks.push(`<pre><code${langClass}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Heading
    const heading = isHeading(line);
    if (heading) {
      const level = (heading[1] ?? '#').length;
      const content = renderInlineMarkdown(heading[2] ?? '');
      blocks.push(`<h${level}>${content}</h${level}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push('<hr />');
      i++;
      continue;
    }

    // Blockquote
    if (/^[ \t]{0,3}>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qLine = lines[i] ?? '';
        if (/^[ \t]{0,3}>/.test(qLine)) {
          quoteLines.push(qLine.replace(/^[ \t]{0,3}>[ \t]?/, ''));
          i++;
        } else if (qLine.trim() && quoteLines.length > 0 && !isBlockStarter(qLine)) {
          quoteLines.push(qLine);
          i++;
        } else {
          break;
        }
      }
      const innerHtml = renderBlocks(quoteLines.join('\n'));
      blocks.push(`<blockquote>\n${innerHtml}\n</blockquote>`);
      continue;
    }

    // Unordered list
    if (isUnorderedListItem(line)) {
      const list = parseListBlock(lines, i, false);
      blocks.push(list.html);
      i = list.nextIndex;
      continue;
    }

    // Ordered list
    if (isOrderedListItem(line)) {
      const list = parseListBlock(lines, i, true);
      blocks.push(list.html);
      i = list.nextIndex;
      continue;
    }

    // Paragraph (or raw standalone HTML block)
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length) {
      const nextLine = lines[i] ?? '';
      if (!nextLine.trim() || isBlockStarter(nextLine)) {
        break;
      }
      paraLines.push(nextLine);
      i++;
    }

    const joined = paraLines.join('\n').trim();
    // If paragraph is purely a block-level raw HTML tag (e.g. `<script>...</script>` or `<div>...</div>`),
    // render without wrapping in `<p>` so sanitization leaves clean output.
    if (/^<(?:script|style|iframe|object|embed|form|div|table|section|article)\b/i.test(joined)) {
      blocks.push(joined);
    } else {
      const rendered = renderInlineMarkdown(joined).replace(/(?<!<br \/>)\n/g, ' ');
      blocks.push(`<p>${rendered}</p>`);
    }
  }

  return blocks.join('\n');
}

/**
 * Converts Markdown into clean, sanitized, email-safe HTML.
 */
export function markdownToHtml(md: string): string {
  const rendered = renderBlocks(md);
  return sanitizeEmailHtml(rendered).trim();
}
