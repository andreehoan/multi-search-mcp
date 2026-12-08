'use strict';
/**
 * StlsHttpClient — production HttpClient backed by sentinel-tls (real Chrome cronet).
 *
 * **The only stls coupling point in the entire repo.**
 *
 * When stls bumps (145 → 147 → ...), this is the only file that needs
 * updating. Engine code never moves. The version-bump protocol is in
 * CLAUDE.md → "stls version-bump protocol".
 *
 * Design: maps our HttpClient interface (Layer 1) to the StlsSession API
 * (`createSession({proxy, headers, cookies, metadata})` → `session.fetch(url, opts)`).
 * Pure delegation, ~150 LOC.
 */

const { createResponse, HttpClientError } = require('../HttpClient');

let stls;
let stlsLoadError;
try {
  stls = require('sentinel-tls');
} catch (err) {
  stlsLoadError = err;
}

// stls versions known to have a stable API surface. When 147 lands on Mac:
// add '147.' to this list, run integration tests, commit.
const SUPPORTED_STLS_VERSIONS = ['145.', '147.'];
let _versionWarned = false;

function _checkStlsAvailable() {
  if (!stls) {
    throw new HttpClientError(
      `sentinel-tls is not installed: ${stlsLoadError ? stlsLoadError.message : 'module missing'}. ` +
      'Install the optional `sentinel-tls` module to use this backend. ' +
      'If unavailable on this platform, set SENTINEL_HTTP_BACKEND=undici.',
      { code: 'STLS_UNAVAILABLE', backend: 'stls' }
    );
  }
  if (!_versionWarned) {
    try {
      const v = stls.version();
      const ok = SUPPORTED_STLS_VERSIONS.some(prefix => v.startsWith(prefix));
      if (!ok) {
        console.warn(`[multi-search-mcp/stls-adapter] untested stls version ${v}; supported: ${SUPPORTED_STLS_VERSIONS.join(', ')}`);
      }
    } catch (_e) {
      // version() not exposed — older stls
    }
    _versionWarned = true;
  }
}

class StlsSessionWrapper {
  constructor(stlsSession) {
    this._inner = stlsSession;
  }

  async fetch(url, fetchOpts = {}) {
    return _doStlsFetch(this._inner, url, fetchOpts);
  }

  setCookie(name, value, url) {
    this._inner.setCookie(name, value, url);
  }

  getCookies(url) {
    // stls returns object {name: value}; we want a Cookie-header-formatted string for parity with undici
    const obj = this._inner.getCookies(url);
    if (!obj || typeof obj !== 'object') return '';
    return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  toJSON() {
    return this._inner.toJSON();
  }

  destroy() {
    if (typeof this._inner.close === 'function') this._inner.close();
  }
}

// Wrap an stls fetch promise in a timeout race. stls's napi binding doesn't
// expose cancellation today, so the underlying native work continues until it
// settles — but at least the calling tool/agent stops waiting after timeoutMs.
// Codex audit P1.2 caught that operator-set timeouts (MCP timeout_ms,
// per-engine timeoutMs, download_image timeout) had been silently ignored.
function withTimeout(promise, timeoutMs, label, url) {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new HttpClientError(`stls ${label} timeout after ${timeoutMs}ms`, {
        code: 'TIMEOUT', url, backend: 'stls',
      });
      reject(e);
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function _doStlsFetch(session, url, fetchOpts) {
  const method = fetchOpts.method || 'GET';
  const headers = { ...(fetchOpts.headers || {}) };
  let body = fetchOpts.body;

  let resp;
  try {
    resp = await withTimeout(
      session.fetch(url, {
        method,
        headers,
        body,
        proxy: fetchOpts.proxy,
        // sentinel-tls index.js maps redirect:'manual' → followRedirects:false internally,
        // but we go direct via fetchOpts.followRedirects when supported.
        ...(fetchOpts.followRedirects === false ? { redirect: 'manual' } : {}),
      }),
      fetchOpts.timeoutMs,
      'session fetch',
      url
    );
  } catch (err) {
    if (err.code === 'TIMEOUT') throw err;
    throw new HttpClientError(`stls fetch failed: ${err.message}`, {
      code: 'NETWORK', cause: err, url, backend: 'stls',
    });
  }

  return createResponse({
    status: resp.status,
    url: resp.url || url,
    protocol: resp.protocol || 'http/1.1',
    headers: resp.headers || {},
    body: resp.body,
  });
}

class StlsHttpClient {
  constructor() {
    this.backend = 'stls';
    _checkStlsAvailable();
  }

  async fetch(url, opts = {}) {
    // Stateless fetch — bypass session jar, use top-level stls.fetch.
    // The napi top-level requires body as Buffer (only the JS Session wrapper
    // does string→Buffer coercion), so we convert here.
    let body = opts.body;
    if (typeof body === 'string') body = Buffer.from(body);
    try {
      const resp = await withTimeout(
        stls.fetch(url, {
          method: opts.method || 'GET',
          headers: opts.headers || {},
          body,
          proxy: opts.proxy,
          ...(opts.followRedirects === false ? { redirect: 'manual' } : {}),
        }),
        opts.timeoutMs,
        'stateless fetch',
        url
      );
      return createResponse({
        status: resp.status,
        url: resp.url || url,
        protocol: resp.protocol || 'http/1.1',
        headers: resp.headers || {},
        body: resp.body,
      });
    } catch (err) {
      if (err.code === 'TIMEOUT') throw err;
      throw new HttpClientError(`stls fetch failed: ${err.message}`, {
        code: 'NETWORK', cause: err, url, backend: 'stls',
      });
    }
  }

  createSession(opts = {}) {
    const inner = stls.createSession({
      proxy: opts.proxy,
      headers: opts.headers,
      cookies: opts.cookies,
      metadata: opts.metadata,
    });
    return new StlsSessionWrapper(inner);
  }

  destroy() {
    // stls engines are pooled internally; no explicit cleanup needed
  }

  info() {
    let version = 'unknown';
    let userAgent = 'unknown';
    try { version = stls.version(); } catch (_e) { /* */ }
    try { userAgent = stls.defaultUserAgent(); } catch (_e) { /* */ }
    return {
      backend: 'stls',
      stls_version: version,
      default_user_agent: userAgent,
      supported_versions: SUPPORTED_STLS_VERSIONS.join(', '),
      capabilities: ['cookies', 'proxy', 'redirect-manual', 'session-persistence', 'h2', 'h3'],
      tls_fidelity: 'high (Chrome cronet)',
    };
  }
}

module.exports = { StlsHttpClient };
