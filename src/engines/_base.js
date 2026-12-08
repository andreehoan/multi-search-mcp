'use strict';
/**
 * Engine contract — every engine implements this shape.
 *
 * Engines are pure modules: stateless functions that take an HttpClient + query,
 * return a normalized EngineResultSet. No globals, no side effects, no direct
 * stls dependency. The SearchService orchestrates them; the HttpClient adapter
 * does the network work.
 *
 * @typedef {Object} SearchQuery
 * @property {string} query
 * @property {number} [numResults]    Default 10
 * @property {string} [language]      'en'
 * @property {string} [region]        'us'
 * @property {'day'|'week'|'month'|'year'} [timeRange]
 * @property {'off'|'moderate'|'strict'} [safeSearch]
 * @property {string[]} [excludeDomains]   Best-effort per engine
 * @property {string} [siteOnly]      Best-effort per engine (rewritten as `site:` modifier where supported)
 *
 * @typedef {Object} SearchResult
 * @property {string} title
 * @property {string} url
 * @property {string} snippet
 * @property {string} engine          Engine name that produced this result
 * @property {number} rank            Position in this engine's results (1-indexed)
 * @property {string} domain          Hostname extracted from URL
 * @property {string} [contentType]   'article'|'forum'|'docs'|'video'|'unknown'
 * @property {string} [publishedAt]   ISO date if extractable
 *
 * @typedef {Object} EngineResultSet
 * @property {string} engine          Engine name
 * @property {string} query           Original query
 * @property {SearchResult[]} results
 * @property {string[]} errors        Non-fatal warnings
 * @property {boolean} partial        true if engine returned fewer than requested
 * @property {number} rawResponseSize Bytes
 * @property {number} parseTimeMs
 * @property {number} fetchTimeMs
 */

const { URL } = require('url');

/**
 * Standard error class for engine-level failures (request rejected, parse blew up,
 * captcha returned instead of results, etc).
 */
class EngineError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'EngineError';
    this.engine = opts.engine;
    this.code = opts.code || 'ENGINE_ERROR';
    this.cause = opts.cause;
  }
}

/**
 * Construct an empty EngineResultSet shell. Engine implementations call this
 * at the start, append results, then return.
 */
function emptyResultSet(engine, query) {
  return {
    engine,
    query: query.query || query,
    results: [],
    errors: [],
    partial: false,
    rawResponseSize: 0,
    parseTimeMs: 0,
    fetchTimeMs: 0,
  };
}

/**
 * Extract domain from URL safely. Returns '' on parse failure.
 */
function extractDomain(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * Apply siteOnly + excludeDomains transforms to a query string for engines that
 * support `site:` modifiers (Google, Bing, Brave, DDG). Other engines should
 * filter post-fetch using `applyClientSideFilters`.
 */
function applyQueryModifiers(queryStr, opts) {
  let q = String(queryStr || '').trim();
  if (opts.siteOnly) {
    q = `site:${opts.siteOnly} ${q}`;
  }
  if (Array.isArray(opts.excludeDomains)) {
    for (const d of opts.excludeDomains) {
      q = `${q} -site:${d}`;
    }
  }
  return q;
}

/**
 * Post-fetch filter for engines that don't support site: in query syntax.
 */
function applyClientSideFilters(results, opts) {
  let out = results;
  if (opts.siteOnly) {
    // Host-equality + subdomain match (NOT substring, which would let
    // notexample.com pass for siteOnly: "example.com").
    const target = String(opts.siteOnly).toLowerCase().replace(/^www\./, '');
    out = out.filter(r => {
      const host = String(r.domain || '').toLowerCase();
      return host === target || host.endsWith('.' + target);
    });
  }
  if (Array.isArray(opts.excludeDomains)) {
    const drops = opts.excludeDomains.map(d => String(d).toLowerCase().replace(/^www\./, ''));
    out = out.filter(r => {
      const host = String(r.domain || '').toLowerCase();
      return !drops.some(d => host === d || host.endsWith('.' + d));
    });
  }
  return out;
}

/**
 * Helper: trim + collapse whitespace in extracted text.
 */
function cleanText(s) {
  if (!s) return '';
  return String(s).replace(/\s+/g, ' ').trim();
}

/**
 * Helper: classify a domain into a coarse contentType for AI agent use.
 * Heuristic only; engines may override.
 */
function classifyDomain(domain) {
  if (!domain) return 'unknown';
  if (/(stackoverflow|stackexchange|serverfault|superuser|askubuntu)\.com$/.test(domain)) return 'forum';
  if (/^(reddit|news\.ycombinator|lobste\.rs|forum\.|discuss\.)/.test(domain) || domain.includes('reddit.com')) return 'forum';
  if (/(github|gitlab|bitbucket|sourceforge|codeberg)\.com$/.test(domain)) return 'docs';
  if (/(youtube|vimeo|twitch|tiktok)\./.test(domain)) return 'video';
  if (/^(docs?\.|developer\.|developers\.|api\.)/.test(domain)) return 'docs';
  if (/(arxiv|acm|ieee|nature|sciencedirect)\.(org|com)$/.test(domain)) return 'docs';
  if (/(wikipedia|wikimedia)\.org$/.test(domain)) return 'docs';
  return 'article';
}

module.exports = {
  EngineError,
  emptyResultSet,
  extractDomain,
  applyQueryModifiers,
  applyClientSideFilters,
  cleanText,
  classifyDomain,
};
