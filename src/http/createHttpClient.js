'use strict';
/**
 * HttpClient factory — picks the right backend based on env / explicit opts.
 *
 *   default                          → try stls, fall back to undici
 *   SENTINEL_HTTP_BACKEND=stls       → fail loud if stls unavailable
 *   SENTINEL_HTTP_BACKEND=undici     → force undici, skip stls entirely
 *   { backend: 'stls'|'undici'|'auto' } overrides env
 *
 * The factory is the only place that knows about both adapters. Engines call
 * it through SearchService; SearchService calls it once per process at startup.
 */

function createHttpClient(opts = {}) {
  const requested = opts.backend || process.env.SENTINEL_HTTP_BACKEND || 'auto';

  if (requested === 'undici') {
    return _undici();
  }

  if (requested === 'stls') {
    return _stls();   // throws if unavailable — caller asked for it explicitly
  }

  // 'auto' — try stls, fall back silently to undici
  try {
    return _stls();
  } catch (err) {
    if (process.env.SENTINEL_SEARCH_DEBUG) {
      console.warn(`[multi-search-mcp] stls unavailable, falling back to undici: ${err.message}`);
    }
    return _undici();
  }
}

function _stls() {
  const { StlsHttpClient } = require('./adapters/StlsHttpClient');
  return new StlsHttpClient();
}

function _undici() {
  const { UndiciHttpClient } = require('./adapters/UndiciHttpClient');
  return new UndiciHttpClient();
}

module.exports = { createHttpClient };
