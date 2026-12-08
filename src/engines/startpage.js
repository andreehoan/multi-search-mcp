'use strict';
/**
 * Startpage engine — Google results via privacy-proxy.
 *
 * Why this matters: Google itself can't be scraped by HTML clients anymore
 * (post-2024 Google serves a JS-required SPA shell to non-browser clients,
 * regardless of TLS fingerprint quality — the actual results are rendered
 * by JS that loads asynchronously). Startpage proxies the same Google index
 * from its own infra and renders server-side HTML, so we get Google-flavored
 * results without needing a browser.
 *
 * Two-step flow (modern Startpage requires session cookies):
 *   1. GET https://www.startpage.com/  → seed `_pop`, `preferences`, etc.
 *   2. POST https://www.startpage.com/sp/search  with form data
 *
 * Result HTML structure (verified 2026-05-01):
 *   <div class="result css-XXX">
 *     <a href="<URL>" data-testid="result-favicon">           ← URL source
 *     <a class="wgl-display-url" href="<URL>">                 ← URL repeat
 *     <h1-3>title text</h1-3>                                  ← title
 *     <p class="...description...">snippet text</p>            ← snippet
 *   </div>
 */

const {
  EngineError, emptyResultSet, extractDomain,
  applyQueryModifiers, cleanText, classifyDomain,
} = require('./_base');
const ProxyPool = require('../proxy/ProxyPool');

const ENGINE_NAME = 'startpage';
const HOMEPAGE = 'https://www.startpage.com/';
const SEARCH_ENDPOINT = 'https://www.startpage.com/sp/search';

const DEFAULT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
const DEFAULT_HEADERS = {
  'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': DEFAULT_UA,
};

// Module-scope warm session pool keyed by proxy. The warmup GET is the dominant
// latency cost (~700ms) so we keep one session alive per proxy and reuse it
// across queries. Sessions are destroyed once they exceed SESSION_TTL_MS, so
// Startpage doesn't see one client making thousands of queries on a stale jar.
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 min — covers a long agent run
const sessionPool = new Map(); // key: proxy || '' → { session, warmedAt }

function getOrCreateSession(httpClient, proxy) {
  if (typeof httpClient.createSession !== 'function') return { session: null, warmed: false };
  const key = proxy || '';
  const existing = sessionPool.get(key);
  if (existing && Date.now() - existing.warmedAt < SESSION_TTL_MS) {
    return { session: existing.session, warmed: true };
  }
  if (existing && existing.session && existing.session.destroy) {
    try { existing.session.destroy(); } catch (_e) { /* */ }
  }
  const session = httpClient.createSession({ proxy });
  sessionPool.set(key, { session, warmedAt: 0 });
  return { session, warmed: false };
}

function markWarmed(proxy) {
  const key = proxy || '';
  const entry = sessionPool.get(key);
  if (entry) entry.warmedAt = Date.now();
}

// Drop a session from the pool, destroying the underlying StlsSession first
// so cookie jar + connection pool are released. Codex audit 2026-05-01
// caught the prior simple .delete() leaking session resources.
function evictSession(proxy) {
  const key = proxy || '';
  const entry = sessionPool.get(key);
  if (entry && entry.session && typeof entry.session.destroy === 'function') {
    try { entry.session.destroy(); } catch (_e) { /* */ }
  }
  sessionPool.delete(key);
}

async function search(httpClient, query, opts = {}) {
  const t0 = Date.now();
  const numResults = opts.numResults || 10;
  const queryStr = applyQueryModifiers(opts.query || query.query || query, opts);
  const result = emptyResultSet(ENGINE_NAME, { query: queryStr });

  // Default to a pool proxy when caller didn't pass one. Startpage captcha-
  // blocks bare datacenter / shared-CGNAT egress IPs; the pool gives us a
  // stable US ISP IP per process. Caller-supplied opts.proxy always wins.
  const effectiveProxy = opts.proxy || ProxyPool.getCurrent();

  // Reuse a warm session per proxy. Falls back to per-call session if the
  // adapter doesn't expose createSession (UndiciHttpClient supports it too).
  const { session, warmed } = getOrCreateSession(httpClient, effectiveProxy);
  const fetcher = session
    ? (url, fetchOpts) => session.fetch(url, fetchOpts)
    : (url, fetchOpts) => httpClient.fetch(url, fetchOpts);

  // Step 1: cookie warmup (GET /). Skip on warm sessions — Startpage's
  // session cookies live ~hours, so one warmup per process per proxy
  // (within SESSION_TTL_MS) is sufficient.
  if (!warmed) {
    try {
      await fetcher(HOMEPAGE, {
        method: 'GET',
        headers: DEFAULT_HEADERS,
        timeoutMs: opts.timeoutMs || 8000,
      });
      markWarmed(effectiveProxy);
    } catch (err) {
      // Drop the session from pool so a future call retries warmup.
      evictSession(effectiveProxy);
      throw new EngineError(`Startpage homepage warmup failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
    }
  }

  // Step 2: search POST.
  // Startpage uses long-form language names ("english", "german", "spanish").
  // ISO short codes won't match — we map common ones; unknown codes pass
  // through as-is and Startpage falls back to default (English).
  const language = mapLanguageToStartpage(opts.language);
  // timeRange: Startpage uses with_date= with d/w/m/y values.
  const tdMap = { day: 'd', week: 'w', month: 'm', year: 'y' };
  const withDate = tdMap[opts.timeRange] || '';

  const params = new URLSearchParams();
  params.set('query', queryStr);
  params.set('cat', 'web');
  params.set('pl', 'opensearch');
  params.set('language', language);
  if (withDate) params.set('with_date', withDate);
  if (opts.region) params.set('lui', language); // interface lang follows results lang

  let resp;
  try {
    resp = await fetcher(SEARCH_ENDPOINT, {
      method: 'POST',
      headers: {
        ...DEFAULT_HEADERS,
        'origin': 'https://www.startpage.com',
        'referer': 'https://www.startpage.com/',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
      timeoutMs: opts.timeoutMs || 8000,
    });
  } catch (err) {
    // Network error on the search call may indicate the session is stale —
    // drop it so the next attempt re-warms.
    evictSession(effectiveProxy);
    throw new EngineError(`Startpage search failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.fetchTimeMs = Date.now() - t0;
  result.rawResponseSize = resp.body.length;

  if (resp.status !== 200) {
    throw new EngineError(`Startpage returned HTTP ${resp.status}`, { engine: ENGINE_NAME, code: 'BAD_STATUS' });
  }

  const parseStart = Date.now();
  const html = resp.text();

  // Startpage serves a captcha interstitial when it suspects scraping.
  // Detected by <title>Startpage Captcha</title>. Drop the session from
  // the pool so the next call gets a fresh one (won't fix the IP-level
  // rate limit, but recovers from any session-specific block).
  if (/<title[^>]*>Startpage Captcha<\/title>/i.test(html.slice(0, 4000))) {
    evictSession(effectiveProxy);
    // Compare-and-swap rotation: only advance the pool cursor if the proxy
    // we used is still the current one. Prevents double-rotate when bing +
    // startpage both fail on the same pinned proxy concurrently (codex audit
    // P3.2). Bare opts.proxy calls are caller's responsibility to rotate.
    if (!opts.proxy && effectiveProxy && ProxyPool.size() > 0) {
      ProxyPool.rotateIfCurrent(effectiveProxy);
    }
    result.errors.push('Startpage served captcha interstitial — IP rate-limited (consider rotating proxy or backing off)');
    result.parseTimeMs = Date.now() - parseStart;
    result.partial = true;
    return result;
  }

  const results = parseResults(html, numResults);
  result.parseTimeMs = Date.now() - parseStart;

  if (results.length === 0) {
    result.errors.push('Startpage returned 0 parseable results — layout may have rotated');
  }
  result.results = results;
  result.partial = results.length < numResults;
  return result;
}

function parseResults(html, max) {
  const out = [];
  const seenUrls = new Set();

  // Each organic result lives inside <div class="result css-XXX">...</div>.
  // Split on the opening tag and walk forward.
  const parts = html.split(/<div\s+class="result\s+css-[a-z0-9]+"\s*>/i);

  // parts[0] is everything before the first result block — skip it.
  for (let i = 1; i < parts.length && out.length < max; i++) {
    const block = parts[i];
    // Truncate to the start of the next result block (already split) — but
    // the block may also include the next non-result section. We bound the
    // scan to a reasonable window since each result fits in <8KB.
    const window = block.slice(0, 8000);

    // First href in the block is the favicon anchor → the result URL.
    const aMatch = /<a[^>]+href="(https?:\/\/[^"]+)"/i.exec(window);
    if (!aMatch) continue;
    const url = aMatch[1];
    if (seenUrls.has(url)) continue;
    if (/(?:^|\.)startpage\.com\//i.test(url)) continue;

    // Title sits in the first <h1-6> heading inside the block.
    const hMatch = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(window);
    if (!hMatch) continue;
    const title = cleanText(stripTags(hMatch[1]));
    if (!title) continue;

    // Snippet is the first <p> with "description" in its class list.
    const pMatch =
      /<p[^>]*class="[^"]*description[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(window) ||
      /<p[^>]*>([\s\S]*?)<\/p>/i.exec(window);
    const snippet = pMatch ? cleanText(stripTags(pMatch[1])) : '';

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

// ISO 639-1 → Startpage's long-form language names. Anything unmapped
// falls back to English (Startpage's default for unknown values).
const STARTPAGE_LANG_MAP = {
  en: 'english', de: 'german', es: 'spanish', fr: 'french', it: 'italian',
  pt: 'portuguese', nl: 'dutch', pl: 'polish', ru: 'russian', ja: 'japanese',
  zh: 'chinese_simplified', ko: 'korean', ar: 'arabic', tr: 'turkish',
  sv: 'swedish', no: 'norwegian', da: 'danish', fi: 'finnish', cs: 'czech',
  hu: 'hungarian', el: 'greek', he: 'hebrew', th: 'thai', vi: 'vietnamese',
};
function mapLanguageToStartpage(lang) {
  if (!lang) return 'english';
  const code = String(lang).toLowerCase().split(/[-_]/)[0];
  return STARTPAGE_LANG_MAP[code] || 'english';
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
  _internal: { parseResults, stripTags, mapLanguageToStartpage },
};
