'use strict';
/**
 * Wikipedia engine — uses MediaWiki Action API (no HTML parsing).
 *
 * GET https://en.wikipedia.org/w/api.php
 *   ?action=query&format=json&list=search&srsearch=<query>&srlimit=<N>
 *   &srprop=snippet|wordcount|timestamp&utf8=1
 *
 * Returns clean structured JSON. No bot detection — Wikipedia explicitly
 * supports programmatic access. Rate limit ~5000 req/hour without auth.
 */

const { URL } = require('url');
const {
  EngineError, emptyResultSet, classifyDomain,
} = require('./_base');

const ENGINE_NAME = 'wikipedia';
const ENDPOINT = 'https://en.wikipedia.org/w/api.php';

const DEFAULT_HEADERS = {
  'accept': 'application/json',
  'accept-language': 'en-US,en;q=0.9',
};

async function search(httpClient, query, opts = {}) {
  const t0 = Date.now();
  const numResults = opts.numResults || 10;
  const queryStr = String(opts.query || query.query || query).trim();
  if (!queryStr) {
    return emptyResultSet(ENGINE_NAME, query);
  }

  const url = new URL(ENDPOINT);
  url.searchParams.set('action', 'query');
  url.searchParams.set('format', 'json');
  url.searchParams.set('list', 'search');
  url.searchParams.set('srsearch', queryStr);
  url.searchParams.set('srlimit', String(Math.min(numResults, 50)));
  url.searchParams.set('srprop', 'snippet|wordcount|timestamp');
  url.searchParams.set('utf8', '1');
  url.searchParams.set('formatversion', '2');

  const result = emptyResultSet(ENGINE_NAME, { query: queryStr });
  let resp;
  try {
    resp = await httpClient.fetch(url.toString(), {
      method: 'GET',
      headers: DEFAULT_HEADERS,
      timeoutMs: opts.timeoutMs || 6000,
      proxy: opts.proxy,
    });
  } catch (err) {
    throw new EngineError(`Wikipedia fetch failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.fetchTimeMs = Date.now() - t0;
  result.rawResponseSize = resp.body.length;

  if (resp.status !== 200) {
    throw new EngineError(`Wikipedia returned HTTP ${resp.status}`, { engine: ENGINE_NAME, code: 'BAD_STATUS' });
  }

  const parseStart = Date.now();
  let data;
  try {
    data = resp.json();
  } catch (err) {
    throw new EngineError(`Wikipedia JSON parse failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }

  const hits = (data && data.query && data.query.search) || [];
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const slug = encodeURIComponent(String(h.title || '').replace(/ /g, '_'));
    const articleUrl = `https://en.wikipedia.org/wiki/${slug}`;
    result.results.push({
      title: String(h.title || ''),
      url: articleUrl,
      snippet: stripWikiTags(h.snippet || ''),
      engine: ENGINE_NAME,
      rank: i + 1,
      domain: 'wikipedia.org',
      contentType: classifyDomain('wikipedia.org'),
      publishedAt: h.timestamp || undefined,
    });
  }
  result.parseTimeMs = Date.now() - parseStart;
  result.partial = result.results.length < numResults;
  return result;
}

function stripWikiTags(s) {
  return String(s || '')
    .replace(/<\/?span[^>]*>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

module.exports = {
  name: ENGINE_NAME,
  defaultCategories: ['knowledge'],
  search,
  _internal: { stripWikiTags },
};
