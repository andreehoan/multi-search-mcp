'use strict';
/**
 * DuckDuckGo engine.
 *
 * Uses html.duckduckgo.com (the JS-free HTML endpoint, originally for old
 * browsers / accessibility). DDG keeps this surface intentionally minimal +
 * stable — it's the most reliable scrape target in the engine roster and the
 * easiest parser to maintain.
 *
 * Endpoint: GET https://html.duckduckgo.com/html/?q=<query>
 * Result anchor pattern: <a class="result__a" href="...">title</a>
 *                       <a class="result__snippet">snippet</a>
 */

const { URL } = require('url');
const {
  EngineError,
  emptyResultSet,
  extractDomain,
  applyQueryModifiers,
  cleanText,
  classifyDomain,
} = require('./_base');

const ENGINE_NAME = 'ddg';
const ENDPOINT = 'https://html.duckduckgo.com/html/';

const DEFAULT_HEADERS = {
  'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
  'referer': 'https://duckduckgo.com/',
};

async function search(httpClient, query, opts = {}) {
  const t0 = Date.now();
  const numResults = opts.numResults || 10;
  const queryStr = applyQueryModifiers(opts.query || query.query || query, opts);

  const url = new URL(ENDPOINT);
  url.searchParams.set('q', queryStr);
  // DDG: kl is "region" (e.g. us-en, uk-en); kad is interface language.
  // If language given, build region-language code (e.g. "us-en"); else just region.
  if (opts.region && opts.language) {
    url.searchParams.set('kl', `${opts.region.toLowerCase()}-${opts.language.toLowerCase()}`);
  } else if (opts.region) {
    url.searchParams.set('kl', opts.region);
  }
  if (opts.language) url.searchParams.set('kad', `${opts.language.toLowerCase()}_${(opts.region || 'us').toUpperCase()}`);
  // timeRange: DDG uses df= with d/w/m/y values
  if (opts.timeRange) {
    const dfMap = { day: 'd', week: 'w', month: 'm', year: 'y' };
    if (dfMap[opts.timeRange]) url.searchParams.set('df', dfMap[opts.timeRange]);
  }
  // safeSearch: -2 off, -1 moderate, 1 strict
  if (opts.safeSearch === 'off') url.searchParams.set('kp', '-2');
  else if (opts.safeSearch === 'strict') url.searchParams.set('kp', '1');

  const result = emptyResultSet(ENGINE_NAME, { query: queryStr });
  let resp;
  try {
    resp = await httpClient.fetch(url.toString(), {
      method: 'POST',
      // DDG-html accepts the query in the POST body too — POST avoids some referer-based filtering
      headers: { ...DEFAULT_HEADERS, 'content-type': 'application/x-www-form-urlencoded' },
      body: `q=${encodeURIComponent(queryStr)}`,
      timeoutMs: opts.timeoutMs || 8000,
      proxy: opts.proxy,
    });
  } catch (err) {
    throw new EngineError(`DDG fetch failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.fetchTimeMs = Date.now() - t0;
  result.rawResponseSize = resp.body.length;

  if (resp.status !== 200) {
    throw new EngineError(`DDG returned HTTP ${resp.status}`, { engine: ENGINE_NAME, code: 'BAD_STATUS' });
  }

  const parseStart = Date.now();
  const html = resp.text();

  // DDG's HTML output is intentionally simple. Each result is wrapped in
  //   <div class="result results_links results_links_deep web-result">
  // with anchors result__a (title+url), result__snippet (snippet body).
  // We extract by sequential regex pass — no DOM parser needed for this shape.
  const results = parseResults(html, numResults);
  result.parseTimeMs = Date.now() - parseStart;

  if (results.length === 0) {
    // Empty results often indicates DDG's anti-abuse interstitial. Surface as warning, not throw.
    if (/anomaly|please confirm|robots|blocked/i.test(html)) {
      result.errors.push('DDG returned anti-abuse interstitial');
    } else {
      result.errors.push('DDG returned 0 parseable results');
    }
  }

  result.results = results;
  result.partial = results.length < numResults;
  return result;
}

function parseResults(html, max) {
  const out = [];

  // Match each result block. DDG's HTML uses <div class="result results_links results_links_deep web-result">
  // followed by <a class="result__a" href="..." rel="...">TITLE</a>
  // and <a class="result__snippet" href="...">SNIPPET</a> inside the same block.
  //
  // Practical: DDG sometimes redirects URLs through https://duckduckgo.com/l/?uddg=<encoded>&rut=...
  // We unwrap that to recover the real URL.

  const blockRe = /<div[^>]*class="[^"]*\bresult\b[^"]*"[\s\S]*?<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<div[^>]*class="[^"]*\bresult\b|<\/div>\s*<\/div>\s*<\/div>|$)/gi;

  let match;
  while ((match = blockRe.exec(html)) !== null && out.length < max) {
    const rawHref = match[1];
    const titleHtml = match[2];
    const tail = match[3];

    const url = unwrapDdgRedirect(rawHref);
    if (!url || !/^https?:\/\//i.test(url)) continue;
    // Skip DDG-served ads (y.js/d.js/r.js redirector links — `ad_domain`
    // / `ad_provider` / `iurl` markers identify sponsored placements).
    if (/duckduckgo\.com\/[ydr]\.js/i.test(url)) continue;
    if (/[?&](?:ad_domain|ad_provider|ad_type|iurl)=/i.test(url)) continue;

    const title = cleanText(stripTags(titleHtml));
    if (!title) continue;

    // Snippet lives inside <a class="result__snippet"> ... </a> within tail
    const snippetMatch = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(tail);
    const snippet = snippetMatch ? cleanText(stripTags(snippetMatch[1])) : '';

    const domain = extractDomain(url);
    out.push({
      title,
      url,
      snippet,
      engine: ENGINE_NAME,
      rank: out.length + 1,
      domain,
      contentType: classifyDomain(domain),
    });
  }

  return out;
}

function unwrapDdgRedirect(href) {
  // DDG-html sometimes returns href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F&rut=..."
  // or href="/l/?uddg=..."
  if (!href) return '';
  let h = href;
  if (h.startsWith('//')) h = 'https:' + h;
  try {
    if (h.includes('duckduckgo.com/l/') || h.startsWith('/l/?')) {
      const u = new URL(h, 'https://duckduckgo.com');
      const wrapped = u.searchParams.get('uddg');
      if (wrapped) return decodeURIComponent(wrapped);
    }
  } catch {
    /* fall through */
  }
  return h;
}

function stripTags(s) {
  return String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}

module.exports = {
  name: ENGINE_NAME,
  defaultCategories: ['general', 'tech'],
  search,
  // Exposed for unit tests
  _internal: { parseResults, unwrapDdgRedirect, stripTags },
};
