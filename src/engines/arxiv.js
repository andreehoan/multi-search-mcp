'use strict';
/**
 * arXiv engine — direct API access to arxiv.org's preprint index.
 *
 * Why this matters: when researching ML/AI/CS topics, going through Google
 * (via startpage) returns arxiv hits ranked by Google's signals — citation
 * count, domain authority, SEO. arxiv's own API ranks by abstract-content
 * relevance and lets you filter by submission date and category, which is
 * what you actually want for "what's new in cs.LG this month."
 *
 *   GET http://export.arxiv.org/api/query
 *     ?search_query=<query>           e.g. all:"kv cache" AND cat:cs.LG
 *     &start=0
 *     &max_results=<N>
 *     &sortBy=relevance               or submittedDate
 *     &sortOrder=descending
 *
 * Returns Atom XML. Schema is small, stable, well-documented at
 * https://info.arxiv.org/help/api/user-manual.html so we hand-parse with
 * regex instead of pulling in fast-xml-parser. Rate limit: arxiv asks for
 * ≤1 query per 3s; we respect via TCP throttling rather than active sleep
 * (research-loop pace stays well under the limit).
 *
 * Like stackoverflow.js, this uses Node's built-in fetch instead of stls.
 * arxiv's API doesn't care about TLS fingerprint, and bypassing the proxy
 * pool keeps academic queries fast (no US ISP routing overhead needed).
 */

const { URL } = require('url');
const {
  EngineError, emptyResultSet, classifyDomain,
} = require('./_base');

const ENGINE_NAME = 'arxiv';
// arxiv's API supports HTTPS — use it for transport security. The HTTP
// endpoint redirects to HTTPS anyway, so this saves a round-trip.
const ENDPOINT = 'https://export.arxiv.org/api/query';

// arxiv categories follow `<archive>.<subgroup>` shape: cs.LG, math.AG,
// stat.ML, q-bio.NC, etc. Validate operator-supplied values against this
// pattern to prevent injection into the search_query string. Anything that
// doesn't match gets dropped silently rather than corrupting the query.
const ARXIV_CATEGORY_RE = /^[a-z]+(?:-[a-z]+)?\.[A-Za-z]{2,4}$/;
function sanitizeCategories(cats) {
  if (!Array.isArray(cats)) return [];
  return cats.filter(c => typeof c === 'string' && ARXIV_CATEGORY_RE.test(c.trim())).map(c => c.trim());
}

const DEFAULT_HEADERS = {
  'accept': 'application/atom+xml',
  'user-agent': 'multi-search-mcp/0.3',
};

// Build arxiv's search_query string from the user query plus optional opts.
// arxiv supports field-prefixed terms like `all:`, `ti:`, `abs:`, `au:`,
// `cat:`. AND multiple terms together via `all:foo AND all:bar` — this
// matches papers containing all the terms anywhere in title/abstract/etc,
// vs `all:"foo bar"` which would require the exact phrase. The latter is
// almost never what you want for natural-language ML research queries.
// If the user wraps part of their query in double quotes, we honor that as
// an exact phrase: `kv cache "MoE routing"` → `all:kv AND all:cache AND all:"MoE routing"`.
function buildSearchQuery(queryStr, opts) {
  const tokens = tokenizeQuery(queryStr);
  const baseTerms = tokens.map(t => t.includes(' ') ? `all:"${t}"` : `all:${t}`);
  const parts = baseTerms.length > 1
    ? [`(${baseTerms.join(' AND ')})`]
    : baseTerms;

  // Category filter — if provided, AND-restrict to one or more arxiv
  // categories like cs.LG, cs.CL, cs.AI. Multiple categories OR'd together.
  // Sanitize first to drop any operator-supplied values that don't match the
  // arxiv category shape (prevents injection into the search_query string).
  const safeCats = sanitizeCategories(opts.arxivCategories);
  if (safeCats.length > 0) {
    const cats = safeCats.map(c => `cat:${c}`).join(' OR ');
    parts.push(`(${cats})`);
  }

  return parts.join(' AND ');
}

// Split a query into search terms, preserving double-quoted phrases as
// single terms. e.g. `kv cache "MoE routing" attention` →
//   ['kv', 'cache', 'MoE routing', 'attention']
// Quotes themselves are stripped from the output. Empty terms are dropped.
function tokenizeQuery(queryStr) {
  const out = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(queryStr)) !== null) {
    const t = (m[1] || m[2] || '').trim();
    if (t) out.push(t);
  }
  return out;
}

// Map multi-search-mcp's timeRange to arxiv's sort behavior. arxiv has no
// direct date-range filter on the public API, but sortBy=submittedDate +
// client-side trim by date works for "papers in last week/month/year".
function mapSort(opts) {
  if (opts.timeRange) return { sortBy: 'submittedDate', sortOrder: 'descending' };
  if (opts.arxivSortBy === 'date') return { sortBy: 'submittedDate', sortOrder: 'descending' };
  return { sortBy: 'relevance', sortOrder: 'descending' };
}

// Compute the cutoff Date for a timeRange filter. Returns null for no filter.
function timeRangeCutoff(timeRange) {
  if (!timeRange) return null;
  const now = Date.now();
  const ms = { day: 86400e3, week: 7 * 86400e3, month: 30 * 86400e3, year: 365 * 86400e3 };
  const delta = ms[timeRange];
  return delta ? new Date(now - delta) : null;
}

// Decode XML entities that appear in arxiv's title/summary fields.
// arxiv encodes &, <, >, ', " — that's enough; no need for full HTML entity
// decoding since these are authored academic abstracts, not web HTML.
function decodeXmlEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"');
}

// Strip whitespace runs and collapse multi-line abstracts into a single line.
function flatten(s) {
  return s.replace(/\s+/g, ' ').trim();
}

// Pull a tag's inner text from an XML chunk. Non-greedy match; first hit only.
function tagText(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = xml.match(re);
  return m ? decodeXmlEntities(flatten(m[1])) : '';
}

// Pull all matches of a repeated tag.
function tagTextAll(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(decodeXmlEntities(flatten(m[1])));
  return out;
}

// Extract attribute from a self-closing or open tag.
function tagAttr(xml, tag, attr) {
  const re = new RegExp(`<${tag}\\s[^>]*\\b${attr}="([^"]*)"`, 'i');
  const m = xml.match(re);
  return m ? m[1] : '';
}

// arxiv links come as <link href="..." rel="alternate" type="text/html"/>
// for the abstract page and rel="related" type="application/pdf" for PDF.
function extractLinks(entryXml) {
  const links = { abstract: '', pdf: '' };
  const linkRe = /<link\s[^>]*\/>/gi;
  let m;
  while ((m = linkRe.exec(entryXml)) !== null) {
    const tag = m[0];
    const href = (tag.match(/href="([^"]+)"/) || [])[1] || '';
    const type = (tag.match(/type="([^"]+)"/) || [])[1] || '';
    const rel = (tag.match(/rel="([^"]+)"/) || [])[1] || '';
    if (type === 'application/pdf' || rel === 'related') links.pdf = href;
    else if (type === 'text/html' || rel === 'alternate') links.abstract = href;
  }
  return links;
}

// Parse all <entry>...</entry> blocks from the feed and map to result shape.
function parseEntries(xml, opts) {
  const cutoff = timeRangeCutoff(opts.timeRange);
  const entries = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
  let m;
  let rank = 0;
  while ((m = entryRe.exec(xml)) !== null) {
    const block = m[1];
    rank += 1;

    const title = tagText(block, 'title');
    const summary = tagText(block, 'summary');
    const published = tagText(block, 'published');
    const links = extractLinks(block);
    const url = links.abstract || tagText(block, 'id');
    const authors = tagTextAll(block, 'name'); // <author><name>X</name></author>
    const categoryTerms = [];
    const catRe = /<category\s[^>]*term="([^"]+)"/gi;
    let cm;
    while ((cm = catRe.exec(block)) !== null) categoryTerms.push(cm[1]);
    const primaryCategory = tagAttr(block, 'arxiv:primary_category', 'term') || categoryTerms[0] || '';

    if (!url || !title) continue;

    // Date filter — if a timeRange is set, drop entries older than the cutoff.
    let publishedAt;
    if (published) {
      const d = new Date(published);
      if (!isNaN(d.getTime())) {
        if (cutoff && d < cutoff) continue;
        publishedAt = d.toISOString();
      }
    }

    // Snippet = first ~300 chars of abstract, ending on word boundary.
    const snippet = summary.length > 320
      ? summary.slice(0, 300).replace(/\s+\S*$/, '') + '…'
      : summary;

    entries.push({
      title,
      url,
      snippet,
      engine: ENGINE_NAME,
      rank,
      domain: 'arxiv.org',
      contentType: classifyDomain('arxiv.org'),
      publishedAt,
      // arxiv-specific extras — present but not part of the strict
      // contract; consumers that don't know about them ignore them.
      authors: authors.length > 0 ? authors : undefined,
      categories: categoryTerms.length > 0 ? categoryTerms : undefined,
      primaryCategory: primaryCategory || undefined,
      pdfUrl: links.pdf || undefined,
    });
  }
  return entries;
}

async function search(httpClient, query, opts = {}) {
  const t0 = Date.now();
  const numResults = opts.numResults || 10;
  const queryStr = String(opts.query || query.query || query).trim();
  const result = emptyResultSet(ENGINE_NAME, { query: queryStr });
  if (!queryStr) return result;

  const url = new URL(ENDPOINT);
  url.searchParams.set('search_query', buildSearchQuery(queryStr, opts));
  url.searchParams.set('start', '0');
  // Over-fetch slightly when a date filter is active — entries older than
  // cutoff get dropped client-side, so we need headroom to still hit numResults.
  const fetchCount = opts.timeRange ? Math.min(numResults * 3, 50) : numResults;
  url.searchParams.set('max_results', String(Math.min(fetchCount, 50)));
  const sort = mapSort(opts);
  url.searchParams.set('sortBy', sort.sortBy);
  url.searchParams.set('sortOrder', sort.sortOrder);

  // Use Node fetch — arxiv API doesn't care about TLS fingerprint, and
  // bypassing the proxy pool keeps academic queries low-latency.
  let resp;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 8000);
    const r = await fetch(url.toString(), {
      method: 'GET',
      headers: DEFAULT_HEADERS,
      signal: ac.signal,
    });
    clearTimeout(timer);
    const buf = Buffer.from(await r.arrayBuffer());
    resp = { status: r.status, body: buf, text: () => buf.toString('utf-8') };
  } catch (err) {
    throw new EngineError(`arxiv fetch failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.fetchTimeMs = Date.now() - t0;
  result.rawResponseSize = resp.body.length;

  if (resp.status === 429 || resp.status === 503) {
    throw new EngineError(`arxiv throttled (HTTP ${resp.status})`, { engine: ENGINE_NAME, code: 'RATE_LIMITED' });
  }
  if (resp.status !== 200) {
    throw new EngineError(`arxiv returned HTTP ${resp.status}`, { engine: ENGINE_NAME, code: 'BAD_STATUS' });
  }

  const parseStart = Date.now();
  const xml = resp.text();
  let entries;
  try {
    entries = parseEntries(xml, opts);
  } catch (err) {
    throw new EngineError(`arxiv parse failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.parseTimeMs = Date.now() - parseStart;

  // Trim to numResults after client-side date filtering.
  result.results = entries.slice(0, numResults);
  result.partial = result.results.length < numResults;

  if (result.results.length === 0) {
    // arxiv returned 0 hits OR everything was filtered out by date.
    // The two cases look identical from the API's perspective.
    result.errors.push(opts.timeRange
      ? `arxiv returned 0 results matching "${queryStr}" within timeRange=${opts.timeRange}`
      : `arxiv returned 0 results matching "${queryStr}"`);
  }

  return result;
}

module.exports = {
  name: ENGINE_NAME,
  defaultCategories: ['general', 'academic'],
  search,
  // Exported for tests
  _internal: { buildSearchQuery, parseEntries, timeRangeCutoff, sanitizeCategories },
};
