'use strict';
/**
 * Brave Search — independent crawler (not Bing-relayed, not Google-relayed).
 * Genuine signal diversity: surfaces results Google buries.
 *
 * GET https://search.brave.com/search?q=<query>&source=web
 *
 * Result block: <div class="snippet" data-type="web"> ... </div>
 *   anchor → URL, .title → title, .snippet-description → snippet.
 */

const { URL } = require('url');
const {
  EngineError, emptyResultSet, extractDomain,
  applyQueryModifiers, cleanText, classifyDomain,
} = require('./_base');

const ENGINE_NAME = 'brave';
const ENDPOINT = 'https://search.brave.com/search';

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
  url.searchParams.set('source', 'web');
  if (opts.region) url.searchParams.set('country', opts.region);
  // Brave: search_lang is the results-language preference (separate from country).
  if (opts.language) url.searchParams.set('search_lang', opts.language);
  // timeRange: Brave uses tf= with pd/pw/pm/py.
  if (opts.timeRange) {
    const tfMap = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };
    if (tfMap[opts.timeRange]) url.searchParams.set('tf', tfMap[opts.timeRange]);
  }
  if (opts.safeSearch === 'off') url.searchParams.set('safesearch', 'off');
  else if (opts.safeSearch === 'strict') url.searchParams.set('safesearch', 'strict');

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
    throw new EngineError(`Brave fetch failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.fetchTimeMs = Date.now() - t0;
  result.rawResponseSize = resp.body.length;

  if (resp.status === 429) {
    throw new EngineError('Brave rate-limited (HTTP 429)', { engine: ENGINE_NAME, code: 'RATE_LIMITED' });
  }
  if (resp.status !== 200) {
    throw new EngineError(`Brave returned HTTP ${resp.status}`, { engine: ENGINE_NAME, code: 'BAD_STATUS' });
  }

  const parseStart = Date.now();
  const html = resp.text();
  const results = parseResults(html, numResults);
  result.parseTimeMs = Date.now() - parseStart;

  if (results.length === 0) {
    result.errors.push('Brave returned 0 parseable results — layout may have rotated');
  }
  result.results = results;
  result.partial = results.length < numResults;
  return result;
}

function parseResults(html, max) {
  const out = [];
  const seenUrls = new Set();

  // Brave's modern Svelte-based shell wraps each result in
  //   <div class="snippet svelte-XXXX" data-pos="N" data-type="web" data-keynav="true">
  // followed by deeply-nested children. Regex with greedy close-pattern was
  // unreliable; instead, locate each `data-pos="N" data-type="web"` anchor,
  // then scan a bounded window after it for href + title + description.
  const posRe = /<div[^>]*class="[^"]*\bsnippet\b[^"]*"[^>]*data-pos="\d+"[^>]*data-type="web"[^>]*>/gi;
  const positions = [];
  let pm;
  while ((pm = posRe.exec(html)) !== null) {
    positions.push(pm.index + pm[0].length);
  }
  for (const start of positions) {
    if (out.length >= max) break;
    const window = html.slice(start, start + 6000);

    const aMatch = /<a[^>]+href="(https?:\/\/[^"]+)"/i.exec(window);
    if (!aMatch) continue;
    const url = aMatch[1];
    if (seenUrls.has(url)) continue;
    if (/(?:^|\.)search\.brave\.com\//i.test(url) || /imgs\.search\.brave\.com|tiles\.search\.brave\.com|cdn\.search\.brave\.com/i.test(url)) continue;

    // Title commonly lives in:
    //   <div class="title svelte-XXXX">TITLE</div>
    //   or directly inside <a class="..."><div class="...">TITLE</div></a>
    const titleMatch =
      /<div[^>]*class="[^"]*\btitle\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(window) ||
      /<span[^>]*class="[^"]*\btitle\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(window) ||
      /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(window);
    if (!titleMatch) continue;
    const title = cleanText(stripTags(titleMatch[1]));
    if (!title) continue;

    // Description commonly:
    //   <div class="snippet-description svelte-XXXX">SNIPPET</div>
    //   or <div class="description ...">
    const snipMatch =
      /<div[^>]*class="[^"]*snippet-description[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(window) ||
      /<div[^>]*class="[^"]*\bdescription\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(window);
    const snippet = snipMatch ? cleanText(stripTags(snipMatch[1])) : '';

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

  // Fallback: simpler anchor-driven scan
  if (out.length === 0) {
    const fallbackRe = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>\s*<div[^>]*class="[^"]*\btitle\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
    let m2;
    while ((m2 = fallbackRe.exec(html)) !== null && out.length < max) {
      const url = m2[1];
      if (seenUrls.has(url)) continue;
      if (/search\.brave\.com|brave\.com\//i.test(url)) continue;
      const title = cleanText(stripTags(m2[2]));
      if (!title) continue;
      const domain = extractDomain(url);
      seenUrls.add(url);
      out.push({
        title, url, snippet: '',
        engine: ENGINE_NAME,
        rank: out.length + 1,
        domain,
        contentType: classifyDomain(domain),
      });
    }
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
  _internal: { parseResults, stripTags },
};
