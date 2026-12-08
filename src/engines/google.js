'use strict';
/**
 * Google engine.
 *
 * GET https://www.google.com/search?q=<query>&num=<N>&hl=<lang>
 * Parses organic results identified by the `<a href><h3>...</h3></a>` anchor pattern
 * (Google places <h3> only inside organic-result anchors — the most stable signal).
 *
 * **TLS fidelity matters here.** Google rate-limits Python httpx within ~50
 * requests; with stls (real Chrome cronet ClientHello) we don't see rate
 * limiting in practice. The undici fallback may get 429s within ~30 queries
 * — that's expected, the smoke test covers it via DDG instead.
 */

const { URL } = require('url');
const {
  EngineError, emptyResultSet, extractDomain,
  applyQueryModifiers, cleanText, classifyDomain,
} = require('./_base');

const ENGINE_NAME = 'google';
const ENDPOINT = 'https://www.google.com/search';

const DEFAULT_HEADERS = {
  'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
};

async function search(httpClient, query, opts = {}) {
  const t0 = Date.now();
  const numResults = opts.numResults || 10;
  const queryStr = applyQueryModifiers(opts.query || query.query || query, opts);

  const url = new URL(ENDPOINT);
  url.searchParams.set('q', queryStr);
  url.searchParams.set('num', String(Math.min(numResults + 5, 30)));
  url.searchParams.set('hl', opts.language || 'en');
  url.searchParams.set('gl', opts.region || 'us');
  if (opts.timeRange) url.searchParams.set('tbs', timeRangeParam(opts.timeRange));
  if (opts.safeSearch === 'off') url.searchParams.set('safe', 'off');
  else if (opts.safeSearch === 'strict') url.searchParams.set('safe', 'active');

  const result = emptyResultSet(ENGINE_NAME, { query: queryStr });
  let resp;
  try {
    resp = await httpClient.fetch(url.toString(), {
      method: 'GET',
      headers: DEFAULT_HEADERS,
      timeoutMs: opts.timeoutMs || 8000,
      proxy: opts.proxy,
    });
  } catch (err) {
    throw new EngineError(`Google fetch failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.fetchTimeMs = Date.now() - t0;
  result.rawResponseSize = resp.body.length;

  if (resp.status === 429 || resp.status === 503) {
    throw new EngineError(`Google rate-limited (HTTP ${resp.status})`, { engine: ENGINE_NAME, code: 'RATE_LIMITED' });
  }
  if (resp.status !== 200) {
    throw new EngineError(`Google returned HTTP ${resp.status}`, { engine: ENGINE_NAME, code: 'BAD_STATUS' });
  }

  const parseStart = Date.now();
  const html = resp.text();

  if (/sorry\/index|recaptcha|unusual traffic/i.test(html)) {
    throw new EngineError('Google CAPTCHA wall', { engine: ENGINE_NAME, code: 'CAPTCHA' });
  }

  // Google now serves a JS-required interstitial when scraped without browser-grade
  // JS execution. Detect and surface as a clear, recoverable error so the SearchService
  // can route the query to the Startpage fallback (Startpage proxies Google results
  // and handles the JS rendering server-side).
  if (/enablejs|JavaScript is disabled|Please enable JavaScript|httpservice\/retry/i.test(html.slice(0, 4000))) {
    result.errors.push('Google served JS-required interstitial (use startpage engine for Google-relayed results)');
    result.results = [];
    result.partial = true;
    return result;
  }

  const results = parseResults(html, numResults);
  result.parseTimeMs = Date.now() - parseStart;

  if (results.length === 0) {
    result.errors.push('Google returned 0 parseable results — layout may have rotated');
  }

  result.results = results;
  result.partial = results.length < numResults;
  return result;
}

function parseResults(html, max) {
  const out = [];
  const seenUrls = new Set();
  // <a href="..."><h3>TITLE</h3></a> uniquely identifies organic results.
  const anchorRe = /<a\s+(?:[^>]*?\s+)?href="(\/url\?q=https?[^"]+|https?:\/\/[^"]+)"[^>]*>\s*(?:<[^>]+>\s*)*<h3[^>]*>([\s\S]*?)<\/h3>/gi;

  let m;
  const positions = [];
  while ((m = anchorRe.exec(html)) !== null) {
    positions.push({ href: m[1], titleHtml: m[2], offset: m.index, length: m[0].length });
  }

  for (const p of positions) {
    if (out.length >= max) break;
    let url = p.href;
    if (url.startsWith('/url?')) {
      try {
        const u = new URL(url, 'https://www.google.com');
        const real = u.searchParams.get('q');
        if (real) url = real;
      } catch { continue; }
    }
    if (!/^https?:\/\//i.test(url)) continue;
    if (/^https?:\/\/(?:www\.)?google\.[a-z.]+\//i.test(url)) continue;
    if (seenUrls.has(url)) continue;

    const title = cleanText(stripTags(p.titleHtml));
    if (!title) continue;

    const tail = html.slice(p.offset + p.length, p.offset + p.length + 3000);
    const snippet = extractSnippet(tail);

    const domain = extractDomain(url);
    seenUrls.add(url);
    out.push({
      title, url, snippet,
      engine: ENGINE_NAME,
      rank: out.length + 1,
      domain,
      contentType: classifyDomain(domain),
    });
  }
  return out;
}

function extractSnippet(tail) {
  const patterns = [
    /<div[^>]*data-sncf="[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
    /<div[^>]*class="[^"]*VwiC3b[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
    /<span[^>]*>([\s\S]{40,400}?)<\/span>/i,
  ];
  for (const re of patterns) {
    const mm = re.exec(tail);
    if (mm && mm[1]) {
      const text = cleanText(stripTags(mm[1]));
      if (text.length >= 20) return text;
    }
  }
  return '';
}

function timeRangeParam(range) {
  switch (range) {
    case 'day':   return 'qdr:d';
    case 'week':  return 'qdr:w';
    case 'month': return 'qdr:m';
    case 'year':  return 'qdr:y';
    default:      return '';
  }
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
  defaultCategories: ['general', 'tech'],
  search,
  _internal: { parseResults, extractSnippet, stripTags },
};
