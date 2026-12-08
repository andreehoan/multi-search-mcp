'use strict';
/**
 * StackOverflow / StackExchange engine — uses StackExchange API 2.3.
 *
 * GET https://api.stackexchange.com/2.3/search/advanced
 *   ?q=<query>&site=stackoverflow&order=desc&sort=relevance&pagesize=<N>
 *
 * Returns clean JSON with title, link, score, answer_count, tags. No bot
 * detection (public read API). Rate limit 10000 req/day without auth, can
 * raise with key but default is enough for our use.
 *
 * **Better than Google→stackoverflow:** we get the actual question metadata
 * (score, answer_count, accepted_answer_id) which lets the AI agent rank
 * results by likely-quality before clicking through.
 */

const { URL } = require('url');
const {
  EngineError, emptyResultSet, classifyDomain,
} = require('./_base');

const ENGINE_NAME = 'stackoverflow';
const ENDPOINT = 'https://api.stackexchange.com/2.3/search/advanced';

const DEFAULT_HEADERS = {
  'accept': 'application/json',
  // Note: don't set 'accept-encoding: gzip' explicitly — let the HTTP client
  // (cronet / undici) negotiate. StackExchange's docs say "gzip required"
  // but its enforcement is at the HTTP-layer not application-layer.
};

async function search(httpClient, query, opts = {}) {
  const t0 = Date.now();
  const numResults = opts.numResults || 10;
  const queryStr = String(opts.query || query.query || query).trim();
  if (!queryStr) return emptyResultSet(ENGINE_NAME, query);

  const url = new URL(ENDPOINT);
  url.searchParams.set('q', queryStr);
  url.searchParams.set('site', opts.stackExchangeSite || 'stackoverflow');
  url.searchParams.set('order', 'desc');
  url.searchParams.set('sort', 'relevance');
  url.searchParams.set('pagesize', String(Math.min(numResults, 30)));
  // No `filter` param → use default (includes title, link, score, tags).

  // StackExchange API blocks unkeyed requests from many IPs with a hard 403.
  // Free key registration: https://stackapps.com/apps/oauth/register (no app
  // approval needed; key is for quota only). Set as STACK_EXCHANGE_KEY env.
  const stackKey = process.env.STACK_EXCHANGE_KEY || process.env.STACKEXCHANGE_KEY;
  if (stackKey) url.searchParams.set('key', stackKey);

  const result = emptyResultSet(ENGINE_NAME, { query: queryStr });
  // Use Node's built-in fetch (undici) instead of the stls httpClient.
  // Fastly (api.stackexchange.com's CDN) blocks the Chrome 145 cronet TLS
  // fingerprint with a 403 + HTML "Forbidden" page — it expects API clients
  // to look like plain HTTP libraries, not browsers. Verified 2026-05-02:
  // curl 200, undici 200, stls 403 on the exact same key+URL.
  let resp;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 6000);
    const r = await fetch(url.toString(), {
      method: 'GET',
      headers: DEFAULT_HEADERS,
      signal: ac.signal,
    });
    clearTimeout(timer);
    const buf = Buffer.from(await r.arrayBuffer());
    resp = {
      status: r.status,
      body: buf,
      text: () => buf.toString('utf-8'),
      json: () => JSON.parse(buf.toString('utf-8')),
    };
  } catch (err) {
    throw new EngineError(`StackExchange fetch failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.fetchTimeMs = Date.now() - t0;
  result.rawResponseSize = resp.body.length;

  if (resp.status === 429 || resp.status === 503) {
    throw new EngineError(`StackExchange throttled (HTTP ${resp.status})`, { engine: ENGINE_NAME, code: 'RATE_LIMITED' });
  }
  if (resp.status === 403) {
    // 403 from api.stackexchange.com is almost always "no key + IP-blocked".
    // Fail gracefully instead of throwing — the SearchService will just drop
    // this engine from the merged result set.
    if (!stackKey) {
      result.errors.push('StackExchange returned 403 (set STACK_EXCHANGE_KEY env — register free at https://stackapps.com/apps/oauth/register)');
    } else {
      result.errors.push(`StackExchange returned 403 even with key — IP may be blocklisted`);
    }
    return result;
  }
  if (resp.status !== 200) {
    throw new EngineError(`StackExchange returned HTTP ${resp.status}`, { engine: ENGINE_NAME, code: 'BAD_STATUS' });
  }

  const parseStart = Date.now();
  let data;
  try { data = resp.json(); } catch (err) {
    throw new EngineError(`StackExchange JSON parse failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }

  const items = (data && data.items) || [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || !it.link) continue;
    const url = String(it.link);
    const score = it.score || 0;
    const answers = it.answer_count || 0;
    const tags = Array.isArray(it.tags) ? it.tags.slice(0, 5).join(', ') : '';
    const snippetParts = [];
    if (answers > 0) snippetParts.push(`${answers} answer${answers === 1 ? '' : 's'}`);
    if (score) snippetParts.push(`score ${score}`);
    if (tags) snippetParts.push(`tags: ${tags}`);
    const domain = url.includes('stackoverflow.com') ? 'stackoverflow.com' : 'stackexchange.com';
    result.results.push({
      title: decodeEntities(String(it.title || '')),
      url,
      snippet: snippetParts.join(' · '),
      engine: ENGINE_NAME,
      rank: i + 1,
      domain,
      contentType: classifyDomain(domain),
      publishedAt: it.creation_date ? new Date(it.creation_date * 1000).toISOString() : undefined,
    });
  }
  result.parseTimeMs = Date.now() - parseStart;
  result.partial = result.results.length < numResults;

  if (data && data.quota_remaining != null && data.quota_remaining < 100) {
    result.errors.push(`StackExchange quota low: ${data.quota_remaining} remaining`);
  }
  return result;
}

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}

module.exports = {
  name: ENGINE_NAME,
  defaultCategories: ['tech'],
  search,
};
