import type { FeedConfig } from '../config.js';

export interface ParsedFeedItem {
  guid: string;
  url: string;
  title: string;
  publishedAt: string | null;
  contentHtml: string | null;
  summaryHtml: string | null;
  categories: string[];
}

export interface ParsedFeed {
  format: 'rss' | 'atom';
  title: string;
  siteUrl: string | null;
  items: ParsedFeedItem[];
}

const NAMED_XML_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  rarr: '\u2192',
  larr: '\u2190',
  bull: '\u2022',
  middot: '\u00b7',
};

/**
 * Single-pass XML/HTML entity decoder so `&amp;lt;` becomes `&lt;`, never `<`.
 */
export function decodeEntities(input: string): string {
  if (!input.includes('&')) {
    return input;
  }
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      return safeFromCodePoint(codePoint) ?? match;
    }
    if (entity.startsWith('#')) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      return safeFromCodePoint(codePoint) ?? match;
    }
    const mapped = NAMED_XML_HTML_ENTITIES[entity] ?? NAMED_XML_HTML_ENTITIES[entity.toLowerCase()];
    return mapped ?? match;
  });
}

function safeFromCodePoint(codePoint: number): string | null {
  if (
    !Number.isInteger(codePoint) ||
    codePoint <= 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return null;
  }
  return String.fromCodePoint(codePoint);
}

/**
 * Unwraps CDATA sections verbatim while decoding XML entities only in non-CDATA segments.
 */
function extractXmlText(raw: string): string {
  const cdataRegex = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let result = '';
  let lastIndex = 0;
  for (let match = cdataRegex.exec(raw); match !== null; match = cdataRegex.exec(raw)) {
    if (match.index > lastIndex) {
      result += decodeEntities(raw.slice(lastIndex, match.index));
    }
    result += match[1] ?? '';
    lastIndex = cdataRegex.lastIndex;
  }

  if (lastIndex < raw.length) {
    result += decodeEntities(raw.slice(lastIndex));
  }

  return result;
}

/**
 * Strips XML comments outside CDATA blocks so commented-out entries are ignored.
 */
function stripXmlComments(xml: string): string {
  const tokenRegex = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g;
  return xml.replace(tokenRegex, (token) => (token.startsWith('<!--') ? '' : token));
}

interface TagMatch {
  attrsRaw: string;
  inner: string;
  selfClosing: boolean;
}

/**
 * Finds all elements matching an exact tag name (case-insensitive) without matching
 * differently-prefixed tags like `<media:description>` when querying `description`.
 */
function findElements(xml: string, tagName: string): TagMatch[] {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const openTagRegex = new RegExp(
    `<${escaped}(?=[\\s/>])((?:"[^"]*"|'[^']*'|[^>"'])*?)(\\/)?>`,
    'gi',
  );
  const closeTagRegex = new RegExp(`</${escaped}\\s*>`, 'gi');
  const results: TagMatch[] = [];

  for (
    let openMatch = openTagRegex.exec(xml);
    openMatch !== null;
    openMatch = openTagRegex.exec(xml)
  ) {
    // Skip matches that fall inside an enclosing CDATA block.
    if (isInsideCdata(xml, openMatch.index)) {
      continue;
    }

    const attrsRaw = openMatch[1] ?? '';
    const selfClosing = openMatch[2] === '/';

    if (selfClosing) {
      results.push({ attrsRaw, inner: '', selfClosing: true });
      continue;
    }

    const contentStart = openTagRegex.lastIndex;
    closeTagRegex.lastIndex = contentStart;
    let closeMatch: RegExpExecArray | null = null;
    for (
      let candidate = closeTagRegex.exec(xml);
      candidate !== null;
      candidate = closeTagRegex.exec(xml)
    ) {
      if (!isInsideCdata(xml, candidate.index)) {
        closeMatch = candidate;
        break;
      }
    }

    if (!closeMatch) {
      continue;
    }

    const inner = xml.slice(contentStart, closeMatch.index);
    results.push({ attrsRaw, inner, selfClosing: false });
    openTagRegex.lastIndex = closeTagRegex.lastIndex;
  }

  return results;
}

function isInsideCdata(xml: string, index: number): boolean {
  const lastOpen = xml.lastIndexOf('<![CDATA[', index);
  if (lastOpen === -1) {
    return false;
  }
  const lastClose = xml.lastIndexOf(']]>', index);
  return lastClose < lastOpen;
}

function findFirstElement(xml: string, tagNames: string[]): TagMatch | null {
  for (const name of tagNames) {
    const matches = findElements(xml, name);
    const first = matches[0];
    if (first) {
      return first;
    }
  }
  return null;
}

function parseAttributes(attrsRaw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (let match = attrRegex.exec(attrsRaw); match !== null; match = attrRegex.exec(attrsRaw)) {
    const key = (match[1] ?? '').toLowerCase();
    const rawVal = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeEntities(rawVal);
  }
  return attrs;
}

function normalizeDate(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function extractAtomLink(xmlBlock: string): string {
  const links = findElements(xmlBlock, 'link');
  let alternateHref = '';
  let fallbackHref = '';
  let firstHref = '';

  for (const link of links) {
    const attrs = parseAttributes(link.attrsRaw);
    const href = (attrs.href ?? '').trim();
    if (!href) {
      continue;
    }
    if (!firstHref) {
      firstHref = href;
    }
    const rel = (attrs.rel ?? 'alternate').trim().toLowerCase();
    if (rel === 'alternate' && !alternateHref) {
      alternateHref = href;
    } else if (rel !== 'self' && rel !== 'hub' && !fallbackHref) {
      fallbackHref = href;
    }
  }

  return alternateHref || fallbackHref || firstHref;
}

function extractAtomHtmlOrText(el: TagMatch | null): string | null {
  if (!el || el.selfClosing) {
    return null;
  }
  const attrs = parseAttributes(el.attrsRaw);
  const type = (attrs.type ?? 'text').trim().toLowerCase();

  if (type === 'xhtml') {
    const trimmed = el.inner.trim();
    // Strip outer <div xmlns="http://www.w3.org/1999/xhtml"> wrapper if present
    const divMatch = /^<div\b[^>]*>([\s\S]*)<\/div>$/i.exec(trimmed);
    const body = (divMatch ? (divMatch[1] ?? '') : trimmed).trim();
    return body || null;
  }

  const extracted = extractXmlText(el.inner).trim();
  return extracted || null;
}

function parseAtomFeed(xml: string): ParsedFeed {
  const feedEl = findFirstElement(xml, ['feed']);
  const feedBody = feedEl ? feedEl.inner : xml;
  const entryElements = findElements(feedBody, 'entry');

  // Strip <entry>...</entry> sections to read feed-level metadata cleanly
  const firstEntryIdx = feedBody.search(/<entry(?=[\s/>])/i);
  const headerBlock = firstEntryIdx === -1 ? feedBody : feedBody.slice(0, firstEntryIdx);

  const feedTitleEl = findFirstElement(headerBlock, ['title']);
  const feedTitle = feedTitleEl ? extractXmlText(feedTitleEl.inner).trim() : '';
  const feedSiteUrl = extractAtomLink(headerBlock) || null;

  const items: ParsedFeedItem[] = [];

  for (const entry of entryElements) {
    const body = entry.inner;
    const titleEl = findFirstElement(body, ['title']);
    const title = titleEl ? extractXmlText(titleEl.inner).trim() : '';

    const url = extractAtomLink(body);
    const idEl = findFirstElement(body, ['id']);
    const idText = idEl ? extractXmlText(idEl.inner).trim() : '';
    const guid = idText || url || title;

    if (!guid) {
      continue;
    }

    const publishedEl = findFirstElement(body, ['published', 'updated']);
    const publishedAt = normalizeDate(publishedEl ? extractXmlText(publishedEl.inner) : null);

    const contentEl = findFirstElement(body, ['content']);
    const summaryEl = findFirstElement(body, ['summary']);

    const contentHtml = extractAtomHtmlOrText(contentEl);
    const summaryHtml = extractAtomHtmlOrText(summaryEl);

    const categoryEls = findElements(body, 'category');
    const rawCategories: string[] = [];
    for (const cat of categoryEls) {
      const attrs = parseAttributes(cat.attrsRaw);
      const val = (attrs.term ?? attrs.label ?? extractXmlText(cat.inner)).trim();
      if (val) {
        rawCategories.push(val);
      }
    }

    items.push({
      guid,
      url,
      title,
      publishedAt,
      contentHtml,
      summaryHtml,
      categories: dedupeStrings(rawCategories),
    });
  }

  return {
    format: 'atom',
    title: feedTitle,
    siteUrl: feedSiteUrl,
    items,
  };
}

function parseRssFeed(xml: string): ParsedFeed {
  const channelEl = findFirstElement(xml, ['channel']);
  const channelBody = channelEl ? channelEl.inner : xml;
  const itemElements = findElements(xml, 'item');

  const firstItemIdx = channelBody.search(/<item(?=[\s/>])/i);
  const headerBlock = firstItemIdx === -1 ? channelBody : channelBody.slice(0, firstItemIdx);

  const feedTitleEl = findFirstElement(headerBlock, ['title']);
  const feedTitle = feedTitleEl ? extractXmlText(feedTitleEl.inner).trim() : '';

  const feedLinkEl = findFirstElement(headerBlock, ['link']);
  const feedLinkText = feedLinkEl ? extractXmlText(feedLinkEl.inner).trim() : '';
  const feedSiteUrl = feedLinkText || extractAtomLink(headerBlock) || null;

  const items: ParsedFeedItem[] = [];

  for (const item of itemElements) {
    const body = item.inner;

    const titleEl = findFirstElement(body, ['title']);
    const title = titleEl ? extractXmlText(titleEl.inner).trim() : '';

    const linkEl = findFirstElement(body, ['link']);
    let url = linkEl ? extractXmlText(linkEl.inner).trim() : '';
    if (!url) {
      const atomLinkEl = findFirstElement(body, ['atom:link']);
      if (atomLinkEl) {
        const attrs = parseAttributes(atomLinkEl.attrsRaw);
        url = (attrs.href ?? '').trim();
      }
    }

    const guidEl = findFirstElement(body, ['guid']);
    const guidText = guidEl ? extractXmlText(guidEl.inner).trim() : '';
    if (!url && guidText && /^https?:\/\//i.test(guidText)) {
      url = guidText;
    }

    const guid = guidText || url || title;
    if (!guid) {
      continue;
    }

    const pubEl = findFirstElement(body, ['pubDate', 'dc:date', 'published', 'updated']);
    const publishedAt = normalizeDate(pubEl ? extractXmlText(pubEl.inner) : null);

    const contentEl = findFirstElement(body, ['content:encoded', 'encoded']);
    const descEl = findFirstElement(body, ['description']);

    const contentRaw = contentEl ? extractXmlText(contentEl.inner).trim() : '';
    const summaryRaw = descEl ? extractXmlText(descEl.inner).trim() : '';

    const categoryEls = findElements(body, 'category');
    const rawCategories: string[] = [];
    for (const cat of categoryEls) {
      const textVal = extractXmlText(cat.inner).trim();
      if (textVal) {
        rawCategories.push(textVal);
      } else {
        const attrs = parseAttributes(cat.attrsRaw);
        const attrVal = (attrs.term ?? attrs.label ?? '').trim();
        if (attrVal) {
          rawCategories.push(attrVal);
        }
      }
    }

    items.push({
      guid,
      url,
      title,
      publishedAt,
      contentHtml: contentRaw || null,
      summaryHtml: summaryRaw || null,
      categories: dedupeStrings(rawCategories),
    });
  }

  return {
    format: 'rss',
    title: feedTitle,
    siteUrl: feedSiteUrl,
    items,
  };
}

/**
 * Parses an RSS 2.0 (or RDF/RSS 1.0) or Atom 1.0 XML feed string into normalized items.
 */
export function parseFeed(xml: string): ParsedFeed {
  const cleaned = stripXmlComments(xml.replace(/^\uFEFF/, '')).trim();
  if (!cleaned) {
    throw new Error('Feed XML is empty');
  }

  // Detect Atom vs RSS by root element tag
  const isAtom = /<feed(?=[\s/>])/i.test(cleaned) && !/<rss(?=[\s/>])/i.test(cleaned);
  if (isAtom) {
    return parseAtomFeed(cleaned);
  }

  if (
    /<rss(?=[\s/>])/i.test(cleaned) ||
    /<channel(?=[\s/>])/i.test(cleaned) ||
    /<rdf:RDF(?=[\s/>])/i.test(cleaned)
  ) {
    return parseRssFeed(cleaned);
  }

  throw new Error('Unsupported feed format: expected RSS 2.0 or Atom XML');
}

/**
 * Evaluates case-insensitive include/exclude category filters for a feed item.
 * - If `excludeCategories` is non-empty and any category matches, returns false.
 * - If `includeCategories` is non-empty and no category matches, returns false.
 */
export function matchesFeedCategoryFilter(
  categories: string[],
  feedConfig: Pick<FeedConfig, 'includeCategories' | 'excludeCategories'>,
): boolean {
  const normalizedItemCats = new Set(categories.map((c) => c.trim().toLowerCase()).filter(Boolean));

  const exclude = (feedConfig.excludeCategories ?? [])
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  for (const ex of exclude) {
    if (normalizedItemCats.has(ex)) {
      return false;
    }
  }

  const include = (feedConfig.includeCategories ?? [])
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  if (include.length > 0) {
    let matched = false;
    for (const inc of include) {
      if (normalizedItemCats.has(inc)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return false;
    }
  }

  return true;
}
