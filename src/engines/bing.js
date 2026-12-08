'use strict';
/**
 * Bing engine.
 *
 * GET https://www.bing.com/search?q=<query>&count=<N>
 *
 * Result block: <li class="b_algo">
 *   <h2><a href="<url>">TITLE</a></h2>
 *   <div class="b_caption"><p>SNIPPET</p></div>
 * </li>
 *
 * Bing's bot filtering has tightened in 2024-25. TLS fidelity matters here too —
 * undici will get challenge interstitials within ~20 queries. stls (Chrome
 * cronet) handles it without issue.
 */

const { URL } = require('url');
const {
  EngineError, emptyResultSet, extractDomain,
  applyQueryModifiers, cleanText, classifyDomain,
} = require('./_base');
const ProxyPool = require('../proxy/ProxyPool');

const ENGINE_NAME = 'bing';
const ENDPOINT = 'https://www.bing.com/search';

const DEFAULT_HEADERS = {
  'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'upgrade-insecure-requests': '1',
};

async function search(httpClient, query, opts = {}) {
  const t0 = Date.now();
  const numResults = opts.numResults || 10;
  const queryStr = applyQueryModifiers(opts.query || query.query || query, opts);

  const url = new URL(ENDPOINT);
  url.searchParams.set('q', queryStr);
  url.searchParams.set('count', String(Math.min(numResults + 5, 30)));
  // Force English/US market — without this Bing IP-geolocates and serves
  // China/regional zhihu.com results that swamp the global organic set.
  url.searchParams.set('mkt', `${opts.language || 'en'}-${(opts.region || 'us').toUpperCase()}`);
  url.searchParams.set('setlang', opts.language || 'en-us');
  if (opts.region) url.searchParams.set('cc', opts.region);
  // timeRange: Bing uses `filters=ex1:"ez1|ez2|ez3"` (ez1=24h, ez2=week,
  // ez3=month). The `freshness=Day|Week|Month` param exists in Bing's REST
  // API but is ignored on the public web HTML endpoint as of 2026 — verified
  // by probe (top results unchanged across day/week/month). Year scope has
  // no first-class param.
  let yearWarning = false;
  if (opts.timeRange) {
    const ezMap = { day: 'ez1', week: 'ez2', month: 'ez3' };
    if (ezMap[opts.timeRange]) {
      url.searchParams.set('filters', `ex1:"${ezMap[opts.timeRange]}"`);
    } else if (opts.timeRange === 'year') {
      yearWarning = true;
    }
  }
  if (opts.safeSearch === 'off') url.searchParams.set('adlt', 'off');
  else if (opts.safeSearch === 'strict') url.searchParams.set('adlt', 'strict');

  const result = emptyResultSet(ENGINE_NAME, { query: queryStr });
  // Default to a US ISP pool proxy when caller didn't pass one — Bing IP-
  // geolocates and serves China/regional zhihu.com results without it.
  const effectiveProxy = opts.proxy || ProxyPool.getCurrent();
  let resp;
  try {
    resp = await httpClient.fetch(url.toString(), {
      method: 'GET',
      headers: DEFAULT_HEADERS,
      timeoutMs: opts.timeoutMs || 8000,
      proxy: effectiveProxy,
    });
  } catch (err) {
    throw new EngineError(`Bing fetch failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.fetchTimeMs = Date.now() - t0;
  result.rawResponseSize = resp.body.length;

  if (resp.status === 429) {
    throw new EngineError('Bing rate-limited (HTTP 429)', { engine: ENGINE_NAME, code: 'RATE_LIMITED' });
  }
  if (resp.status !== 200) {
    throw new EngineError(`Bing returned HTTP ${resp.status}`, { engine: ENGINE_NAME, code: 'BAD_STATUS' });
  }

  const parseStart = Date.now();
  const html = resp.text();

  if (/<title>[^<]*captcha|are you human|verify[^<]*<\/title>/i.test(html)) {
    // Rotate the pool proxy ONLY if we drew it from the pool (caller didn't
    // pass an explicit proxy) AND the current pool proxy is still the one we
    // used. compare-and-swap prevents double-rotate when startpage + bing both
    // fail on the same pinned proxy concurrently. Codex audit P3.2.
    if (!opts.proxy && effectiveProxy && ProxyPool.size() > 0) {
      ProxyPool.rotateIfCurrent(effectiveProxy);
    }
    throw new EngineError('Bing CAPTCHA wall', { engine: ENGINE_NAME, code: 'CAPTCHA' });
  }

  const results = parseResults(html, numResults);
  result.parseTimeMs = Date.now() - parseStart;
  if (yearWarning) {
    result.errors.push('Bing has no first-class year-range filter; results returned without time scope');
  }

  if (results.length === 0) {
    result.errors.push('Bing returned 0 parseable results — layout may have rotated');
  }
  result.results = results;
  result.partial = results.length < numResults;
  return result;
}

// Decode Bing's redirector URL: https://www.bing.com/ck/a?...&u=a1<base64>&...
// The real URL is base64-encoded in the `u` parameter, prefixed with "a1".
// Bing uses base64 with `_` and `-` substitutions and may strip padding.
function decodeBingRedirect(redirectUrl) {
  try {
    const m = /[?&]u=a1([A-Za-z0-9_-]+)/.exec(redirectUrl);
    if (!m) return null;
    let b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    if (/^https?:\/\//i.test(decoded)) return decoded;
    return null;
  } catch { return null; }
}

function parseResults(html, max) {
  const out = [];
  const seenUrls = new Set();

  // Position-locator: find each <li class="b_algo"> opening, then scan a
  // bounded window. Lazy regex with </li> close fails because b_algo blocks
  // contain nested <li> tags (sub-results, tables, etc.).
  const positions = [];
  const re = /<li[^>]*class="b_algo"[^>]*>/gi;
  let pm;
  while ((pm = re.exec(html)) !== null) positions.push(pm.index + pm[0].length);

  for (let i = 0; i < positions.length && out.length < max; i++) {
    const start = positions[i];
    const end = i + 1 < positions.length ? positions[i + 1] - 100 : Math.min(html.length, start + 8000);
    const block = html.slice(start, end);

    // Title anchor lives in <h2>; href is a Bing redirector to be decoded.
    const titleMatch =
      /<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!titleMatch) continue;
    const rawHref = titleMatch[1].replace(/&amp;/g, '&');
    const realUrl = decodeBingRedirect(rawHref) || rawHref;
    if (!/^https?:\/\//i.test(realUrl)) continue;
    if (seenUrls.has(realUrl)) continue;
    if (/(?:^|\.)bing\.com\//i.test(realUrl)) continue;

    const title = cleanText(stripTags(titleMatch[2]));
    if (!title) continue;

    // Snippet candidates (most → least specific):
    // - <p class="b_lineclamp...">  (modern descriptor paragraph)
    // - <div class="b_caption"> ... <p>
    // - any first <p> in block
    const snipMatch =
      /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
      /<div[^>]*class="[^"]*\bb_caption\b[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
      /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const snippet = snipMatch ? cleanText(stripTags(snipMatch[1])) : '';

    const domain = extractDomain(realUrl);
    seenUrls.add(realUrl);
    out.push({
      title, url: realUrl, snippet,
      engine: ENGINE_NAME,
      rank: out.length + 1,
      domain,
      contentType: classifyDomain(domain),
    });
  }
  return out;
}

function stripTags(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}

module.exports = {
  name: ENGINE_NAME,
  defaultCategories: ['general'],
  search,
  _internal: { parseResults, stripTags, decodeBingRedirect },
};
