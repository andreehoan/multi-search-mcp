'use strict';
/**
 * SearchService — Layer 4 aggregator.
 *
 * Fans out a query to N engines in parallel via Promise.allSettled, dedupes
 * results by canonical URL, scores by rank-aware merge (top result from 2
 * engines beats top result from 1), caches in-memory with TTL.
 *
 * Engines are isolated: one engine throwing or timing out doesn't kill the
 * others. Errors are surfaced in `engineStats.<engine>.errors[]` instead of
 * propagating.
 */

const { URL } = require('url');
const crypto = require('crypto');
const { createHttpClient } = require('../http/createHttpClient');
const registry = require('../engines/_index');
const { applyClientSideFilters } = require('../engines/_base');
const { annotateAll } = require('../enrichers/ResultMetadata');
const { expandQuery } = require('./QueryExpander');

class LRU {
  constructor(max = 256) {
    this.max = max;
    this.map = new Map();
  }
  get(k) {
    if (!this.map.has(k)) return null;
    const v = this.map.get(k);
    if (v.expires && v.expires < Date.now()) {
      this.map.delete(k);
      return null;
    }
    // Refresh recency
    this.map.delete(k);
    this.map.set(k, v);
    return v.value;
  }
  set(k, v, ttlMs) {
    if (this.map.size >= this.max) {
      const first = this.map.keys().next().value;
      if (first != null) this.map.delete(first);
    }
    this.map.set(k, { value: v, expires: ttlMs ? Date.now() + ttlMs : 0 });
  }
  clear() { this.map.clear(); }
}

class SearchService {
  /**
   * @param {Object} opts
   * @param {Object} [opts.httpClient]    HttpClient instance (defaults to createHttpClient())
   * @param {number} [opts.cacheMax=256]  In-memory LRU max entries (used when no persistentCache)
   * @param {number} [opts.cacheTtlMs=3600000]  Default cache TTL (1 hour)
   * @param {Object} [opts.persistentCache]  Optional SqliteCache for cross-process persistence
   */
  constructor(opts = {}) {
    this.httpClient = opts.httpClient || createHttpClient();
    this.cache = new LRU(opts.cacheMax || 256);
    this.persistentCache = opts.persistentCache || null;
    this.defaultCacheTtlMs = opts.cacheTtlMs != null ? opts.cacheTtlMs : 60 * 60 * 1000;
  }

  /**
   * Run a search across one or more engines.
   *
   * @param {string} queryStr
   * @param {Object} [opts]
   * @param {string[]} [opts.engines]     Engine names. Default ['google', 'ddg', 'brave']
   * @param {string} [opts.preset]        Preset name ('general', 'tech', 'quick', 'knowledge', 'academic')
   * @param {number} [opts.numResults]    Total after dedupe. Defaults are preset-aware:
   *                                       multi-engine presets (general/tech/knowledge/academic) → 20;
   *                                       quick preset (single-source DDG) → 10.
   * @param {number} [opts.timeoutMs=8000] Per-engine timeout
   * @param {number} [opts.cacheTtlMs]    Override default cache TTL
   * @param {boolean} [opts.skipCache=false]
   * @param {string} [opts.siteOnly]
   * @param {string[]} [opts.excludeDomains]
   * @param {string} [opts.timeRange]     'day'|'week'|'month'|'year'
   * @param {string} [opts.language]
   * @param {string} [opts.region]
   * @returns {Promise<SearchResponse>}
   */
  async search(queryStr, opts = {}) {
    const startedAt = Date.now();
    const numResults = opts.numResults || defaultNumResultsFor(opts.preset);

    const engines = this._resolveEngines(opts);
    if (engines.length === 0) {
      throw new Error(`No valid engines for preset='${opts.preset || ''}' engines=${JSON.stringify(opts.engines || [])}`);
    }

    const cacheKey = this._cacheKey(queryStr, engines.map(e => e.name), opts);
    if (!opts.skipCache) {
      const memHit = this.cache.get(cacheKey);
      if (memHit) return { ...memHit, cached: true, cacheLayer: 'memory' };
      if (this.persistentCache) {
        const dbHit = await this.persistentCache.getSearch(cacheKey).catch(() => null);
        if (dbHit) {
          this.cache.set(cacheKey, dbHit, 5 * 60_000); // promote to memory for 5min
          return { ...dbHit, cached: true, cacheLayer: 'sqlite' };
        }
      }
    }

    // Multi-query expansion: when opts.expand is true, run the original query
    // plus 1-2 reformulations in parallel, dedupe across all of them.
    const queries = [queryStr];
    if (opts.expand) {
      const more = expandQuery(queryStr, { maxExpansions: 2 });
      for (const q of more) queries.push(q);
    }

    const engineOpts = {
      query: queryStr,
      numResults: Math.max(numResults, 5),
      timeoutMs: opts.timeoutMs || 8000,
      siteOnly: opts.siteOnly,
      excludeDomains: opts.excludeDomains,
      timeRange: opts.timeRange,
      language: opts.language,
      region: opts.region,
      safeSearch: opts.safeSearch,
      proxy: opts.proxy,                  // per-query proxy override (#10)
      githubScope: opts.githubScope,
      stackExchangeSite: opts.stackExchangeSite,
      // arxiv-specific opts — codex audit P1.1 caught these were in cache key
      // but never reached the engine, so academic category filtering was inert.
      arxivCategories: opts.arxivCategories,
      arxivSortBy: opts.arxivSortBy,
    };

    // Cross product: every (query × engine) pair runs in parallel.
    const pairs = [];
    for (const q of queries) {
      for (const engine of engines) {
        pairs.push({ engine, query: q });
      }
    }

    const settled = await Promise.allSettled(
      pairs.map(p => this._runEngine(p.engine, p.query, { ...engineOpts, query: p.query }))
    );

    const engineStats = {};
    const expansionStats = {};
    const successfulEngineSet = new Set();   // engines that succeeded for the ORIGINAL query
    let totalPairsAttempted = 0;
    let successfulPairs = 0;
    const allResults = [];
    for (let i = 0; i < settled.length; i++) {
      const { engine, query } = pairs[i];
      const r = settled[i];
      const isOriginalQuery = query === queryStr;
      totalPairsAttempted++;
      if (r.status === 'fulfilled') {
        if (isOriginalQuery) {
          engineStats[engine.name] = summarize(r.value);
          successfulEngineSet.add(engine.name);
        } else {
          if (!expansionStats[query]) expansionStats[query] = {};
          expansionStats[query][engine.name] = summarize(r.value);
        }
        successfulPairs++;
        for (const result of r.value.results) allResults.push(result);
      } else {
        const errStat = {
          engine: engine.name,
          query,
          results_count: 0,
          errors: [r.reason && r.reason.message ? r.reason.message : String(r.reason)],
          partial: true,
          fetchTimeMs: 0,
          parseTimeMs: 0,
        };
        if (isOriginalQuery) {
          engineStats[engine.name] = errStat;
        } else {
          if (!expansionStats[query]) expansionStats[query] = {};
          expansionStats[query][engine.name] = errStat;
        }
      }
    }

    // Backstop filter: engines apply -site:X via query rewriting, but Google /
    // Brave / DDG honor it inconsistently. Drop any leak-through here so the
    // caller's exclude/site contract is actually enforced.
    const filtered = applyClientSideFilters(allResults, {
      siteOnly: opts.siteOnly,
      excludeDomains: opts.excludeDomains,
    });
    const merged = mergeAndDedupe(filtered, numResults);

    // Annotate per-result metadata (source_tier, language_detected, etc.)
    annotateAll(merged);

    // Citation IDs — stable short refs for "fetch result #3" follow-ups.
    for (const r of merged) {
      r.citation_id = generateCitationId(r.url, queryStr);
    }
    if (this.persistentCache) {
      // Await citation persistence — agents that immediately call
      // get_extracted(citation_id) need the row to be present. Codex audit
      // 2026-05-01 caught this race in v0.3.0. The wait is small (each row
      // is one INSERT-OR-UPDATE keyed on the id), and errors don't fail
      // the search — they just mean a later get_extracted will 404.
      await Promise.all(merged.map(r => this.persistentCache.putCitation(r.citation_id, {
        query: queryStr, url: r.url, title: r.title, snippet: r.snippet, engines: r.engines,
      }).catch(() => {/* tolerate per-row write failures */})));
    }

    // Failure-mode diagnostics — surface a structured signal when the result
    // set is meaningfully degraded (engines down, IP blocked, etc.) so the
    // calling agent can route around or back off rather than guess why
    // results look thin.
    const diagnostics = computeDiagnostics(engineStats, merged.length, numResults);

    const response = {
      query: queryStr,
      expandedQueries: queries.length > 1 ? queries.slice(1) : undefined,
      results: merged,
      engineStats,
      expansionStats: Object.keys(expansionStats).length ? expansionStats : undefined,
      enginesQueried: engines.map(e => e.name),
      totalEngines: engines.length,
      successfulEngines: successfulEngineSet.size,    // engines that succeeded for the original query
      successfulPairs,                                // engine×query pairs that succeeded (relevant when expand:true)
      totalPairsAttempted,
      cached: false,
      totalTimeMs: Date.now() - startedAt,
      ...diagnostics,
    };

    const ttl = opts.cacheTtlMs != null ? opts.cacheTtlMs : this.defaultCacheTtlMs;
    // Cache cleanly-successful responses for the full TTL. For degraded /
    // partial responses (any engine errored, or diagnostics flagged degraded),
    // clamp to 60s so a re-run after the operator fixes the underlying issue
    // (rate limit clears, key gets added, proxy rotates, MCP restarts) gets a
    // fresh attempt instead of serving stale engineStats.
    const anyEngineErrored = Object.values(engineStats).some(
      s => s && Array.isArray(s.errors) && s.errors.length > 0
    );
    const effectiveTtl = (diagnostics.degraded || anyEngineErrored)
      ? Math.min(60_000, ttl)
      : ttl;
    if (effectiveTtl > 0 && !opts.skipCache && successfulPairs > 0) {
      this.cache.set(cacheKey, response, effectiveTtl);
      if (this.persistentCache) {
        this.persistentCache.setSearch(cacheKey, response, effectiveTtl).catch(() => {/* */});
      }
    }
    return response;
  }

  _resolveEngines(opts) {
    let resolved;
    if (Array.isArray(opts.engines) && opts.engines.length > 0) {
      resolved = opts.engines.map(n => registry.getEngine(n)).filter(Boolean);
    } else if (opts.preset) {
      resolved = registry.resolvePreset(opts.preset) || [];
    } else {
      resolved = registry.PRESETS.general.map(n => registry.getEngine(n)).filter(Boolean);
    }
    // Dedupe — codex audit P2.7 caught that opts.engines: ['ddg','ddg'] would
    // run two parallel ddg fetches and inflate the score (each appearance adds
    // 1/rank, so the same result hit twice gets 2x score boost). Use a Set
    // keyed by engine.name for stable order preservation.
    const seen = new Set();
    return resolved.filter(e => {
      if (!e || seen.has(e.name)) return false;
      seen.add(e.name);
      return true;
    });
  }

  _cacheKey(queryStr, engineNames, opts) {
    const sortedEngines = [...engineNames].sort().join(',');
    // Include EVERY param that materially changes the result set.
    // Omitting any param here causes silent stale-cache hits — e.g. a search
    // with expand:true would otherwise reuse a cached non-expanded result.
    const filters = JSON.stringify({
      n: opts.numResults || defaultNumResultsFor(opts.preset),
      site: opts.siteOnly || '',
      ex: Array.isArray(opts.excludeDomains) ? [...opts.excludeDomains].sort() : [],
      tr: opts.timeRange || '',
      lang: opts.language || '',
      reg: opts.region || '',
      safe: opts.safeSearch || '',
      expand: !!opts.expand,
      gh: opts.githubScope || '',
      sx: opts.stackExchangeSite || '',
      ax: Array.isArray(opts.arxivCategories) ? [...opts.arxivCategories].sort() : [],
      axs: opts.arxivSortBy || '',
      // Hash the proxy URL — the raw string contains user:password embedded
      // credentials that would persist in SQLite cache.db on disk. The hash
      // preserves cache partitioning (different proxies → different buckets)
      // without storing the credential. See SqliteCache.proxySignature for
      // the parallel pattern used in url_cache row keys (codex audit
      // 2026-05-01 caught the same bug there but missed this site).
      proxy: hashProxyForCacheKey(opts.proxy),
    });
    return `${normalizeQueryForCacheKey(queryStr)}::${sortedEngines}::${filters}`;
  }

  async _runEngine(engine, queryStr, opts) {
    return engine.search(this.httpClient, queryStr, opts);
  }

  /**
   * Free resources (cache, http client). Call on shutdown.
   */
  async destroy() {
    this.cache.clear();
    if (this.httpClient && typeof this.httpClient.destroy === 'function') {
      await this.httpClient.destroy();
    }
  }
}

// Preset-aware default for numResults. Multi-engine presets benefit from
// deeper coverage (GitHub/secondary-source hits often live ranks
// 8-18 and get pushed past 10 by web-result density). Single-source presets
// stay focused. Real engine ceiling is ~30 unique merged across all engines,
// so 20 is the sweet spot — well below the noise floor where single-engine
// low-consensus results start to dominate.
function defaultNumResultsFor(preset) {
  if (preset === 'quick') return 10;
  return 20;
}

// Cosmetic query variations shouldn't fragment the cache. Lowercase the
// query, trim, and collapse internal whitespace so "TurboQuant",
// "turboquant", and " Turbo  Quant " all hit the same cache slot. The
// engine still receives the original-cased query for the actual fetch
// (search engines are case-insensitive but token-segmenters can be
// case-sensitive on a few sites — preserving the user's original query
// for the engine call avoids surprises). Word-order, stopwords, and
// punctuation are NOT normalized — those genuinely change result
// relevance ranking on most engines, so keeping them cache-distinct
// is correct.
function normalizeQueryForCacheKey(queryStr) {
  if (typeof queryStr !== 'string') return '';
  return queryStr.toLowerCase().trim().replace(/\s+/g, ' ');
}

// Replace a proxy URL with a 10-char SHA1 signature for cache key composition.
// Direct (no proxy) → '' so non-proxied caches share a single partition.
// Same proxy → same signature → preserved partitioning. The actual proxy URL
// is still passed verbatim to the HTTP client at fetch time; only the cache
// key composition strips the credential.
function hashProxyForCacheKey(proxy) {
  if (!proxy) return '';
  return crypto.createHash('sha1').update(String(proxy)).digest('hex').slice(0, 10);
}

// Stable short citation ID derived from query + URL. Same query+URL always
// produces the same id within and across processes — no global counter, no
// state. Format: r_<6-hex>.
function generateCitationId(url, query) {
  const hash = crypto.createHash('sha1').update(`${query} ${url}`).digest('hex');
  return `r_${hash.slice(0, 12)}`;
}

// Failure-mode diagnostics. Returns { degraded, degradationReason, remediation }
// when the response is meaningfully thin/broken; returns {} when healthy.
function computeDiagnostics(engineStats, mergedCount, requestedCount) {
  const reasons = [];
  const remediations = [];
  let degraded = false;

  for (const [engineName, stats] of Object.entries(engineStats)) {
    if (!stats.errors || stats.errors.length === 0) continue;
    const err = String(stats.errors[0]);
    let label = engineName;
    if (/captcha|interstitial/i.test(err)) {
      label += ':captcha';
      remediations.push(`Rotate IP / wait ~30 min for ${engineName} captcha to clear`);
    } else if (/rate.?limit|HTTP 429/i.test(err)) {
      label += ':rate_limit';
      remediations.push(`Back off ${engineName} for several minutes`);
    } else if (/HTTP 403|forbidden/i.test(err)) {
      label += ':forbidden';
      remediations.push(`Set API key for ${engineName} (e.g. STACK_EXCHANGE_KEY, GITHUB_TOKEN)`);
    } else if (/HTTP 5\d\d/i.test(err)) {
      label += ':upstream_5xx';
    } else if (/JS-required|enablejs/i.test(err)) {
      label += ':js_required';
    } else if (/ENOENT|CLI not found/i.test(err)) {
      label += ':missing_binary';
    } else if (/ENOTFOUND|ECONN|timeout/i.test(err)) {
      label += ':network';
    } else {
      label += ':error';
    }
    reasons.push(label);
  }

  // Mark degraded if half-or-more engines failed, or if results came back
  // significantly under the requested count with any failures present.
  const totalEngines = Object.keys(engineStats).length || 1;
  const failedEngines = reasons.length;
  if (failedEngines >= totalEngines / 2) degraded = true;
  if (failedEngines > 0 && mergedCount < requestedCount * 0.5) degraded = true;

  if (!degraded && reasons.length === 0) return {};
  return {
    degraded,
    degradationReason: reasons.join(','),
    remediation: remediations.length ? [...new Set(remediations)] : undefined,
  };
}

function summarize(resultSet) {
  return {
    engine: resultSet.engine,
    query: resultSet.query,
    results_count: resultSet.results.length,
    errors: resultSet.errors,
    partial: resultSet.partial,
    fetchTimeMs: resultSet.fetchTimeMs,
    parseTimeMs: resultSet.parseTimeMs,
  };
}

/**
 * Canonicalize a URL for dedup: lowercase host, strip www., strip trailing slash,
 * strip common tracking query params (utm_*, fbclid, gclid).
 */
function canonicalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const drops = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', '_ga'];
    for (const k of drops) u.searchParams.delete(k);
    let pathname = u.pathname || '/';
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    const search = u.searchParams.toString();
    return `${u.protocol}//${host}${pathname}${search ? '?' + search : ''}${u.hash || ''}`;
  } catch {
    return rawUrl;
  }
}

/**
 * Rank-aware merge:
 * - Group by canonical URL
 * - Score = sum of (1 / rank) across appearing engines
 * - Take title/snippet from highest-rank entry across appearances
 * - Sort by score descending, take top N
 */
function mergeAndDedupe(results, max) {
  const buckets = new Map();
  for (const r of results) {
    const key = canonicalizeUrl(r.url);
    if (!buckets.has(key)) {
      buckets.set(key, {
        ...r,
        url: key,
        score: 1 / r.rank,
        engines: [r.engine],
        bestRank: r.rank,
      });
    } else {
      const b = buckets.get(key);
      b.score += 1 / r.rank;
      b.engines.push(r.engine);
      if (r.rank < b.bestRank) {
        b.bestRank = r.rank;
        b.title = r.title;
        if (r.snippet && r.snippet.length > b.snippet.length) b.snippet = r.snippet;
      }
    }
  }
  const merged = [...buckets.values()].sort((a, b) => b.score - a.score);
  return merged.slice(0, max).map((r, i) => ({
    title: r.title,
    url: r.url,
    snippet: r.snippet,
    engines: r.engines,
    score: round2(r.score),
    rank: i + 1,
    domain: r.domain,
    contentType: r.contentType,
    publishedAt: r.publishedAt,
    // Engine-specific extras — undefined unless the source engine attached
    // them. Currently arxiv populates these; future structured engines
    // (semanticscholar, openalex) can reuse the same fields.
    authors: r.authors,
    categories: r.categories,
    primaryCategory: r.primaryCategory,
    pdfUrl: r.pdfUrl,
  }));
}

function round2(n) { return Math.round(n * 100) / 100; }

module.exports = {
  SearchService,
  // exposed for unit tests
  _internal: { canonicalizeUrl, mergeAndDedupe, LRU },
};
