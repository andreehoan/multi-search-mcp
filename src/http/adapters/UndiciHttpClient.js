'use strict';
/**
 * UndiciHttpClient — fallback HttpClient implementation using Node 18+ built-in undici.
 *
 * Trade-off vs StlsHttpClient: lower TLS fidelity (Node's TLS shape, not Chrome's).
 * Use when stls is unavailable (CI, environments without native cronet binaries) or
 * when fidelity doesn't matter (testing engine parsers against fixture HTML).
 *
 * No native deps. No external installs. Works on every Node 18+ runtime.
 *
 * Cookie jar: implemented in JS over undici's Cookie/Set-Cookie headers.
 * Mirrors the StlsHttpClient interface exactly so engines can't tell which is in use.
 */

const { fetch: undiciFetch } = require('undici');
const { URL } = require('url');
const { createResponse, HttpClientError } = require('../HttpClient');

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';

const DEFAULT_TIMEOUT_MS = 10000;

class UndiciCookieJar {
  constructor() {
    /** @type {Map<string, Map<string, {value: string, path: string, expires: number|null}>>} */
    this.cookies = new Map();
  }

  _domainKey(host) {
    return host.toLowerCase().replace(/^\./, '');
  }

  _matchDomain(cookieDomain, requestHost) {
    const cd = this._domainKey(cookieDomain);
    const rh = requestHost.toLowerCase();
    return rh === cd || rh.endsWith('.' + cd);
  }

  set(name, value, host, opts = {}) {
    const dk = this._domainKey(host);
    if (!this.cookies.has(dk)) this.cookies.set(dk, new Map());
    this.cookies.get(dk).set(name, {
      value,
      path: opts.path || '/',
      expires: opts.expires || null,
    });
  }

  parseSetCookie(headers, requestUrl) {
    const sc = headers['set-cookie'];
    if (!sc) return;
    const list = Array.isArray(sc) ? sc : [sc];
    const host = new URL(requestUrl).hostname;
    const now = Date.now();
    for (const raw of list) {
      const parts = String(raw).split(';').map(p => p.trim());
      if (parts.length === 0) continue;
      const [first, ...attrs] = parts;
      const eq = first.indexOf('=');
      if (eq < 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1);
      if (!name) continue;

      let domain = host;
      let path = '/';
      let expires = null;

      for (const a of attrs) {
        const [k, v] = a.split('=').map(s => (s || '').trim());
        const lower = k.toLowerCase();
        if (lower === 'domain' && v) domain = v;
        else if (lower === 'path' && v) path = v;
        else if (lower === 'max-age' && v) expires = now + parseInt(v, 10) * 1000;
        else if (lower === 'expires' && v) {
          const t = Date.parse(v);
          if (!isNaN(t)) expires = t;
        }
      }

      this.set(name, value, domain, { path, expires });
    }
  }

  forUrl(url) {
    const u = new URL(url);
    const host = u.hostname;
    const path = u.pathname || '/';
    const now = Date.now();
    const out = [];
    for (const [domain, jar] of this.cookies) {
      if (!this._matchDomain(domain, host)) continue;
      for (const [name, c] of jar) {
        if (c.expires && c.expires < now) continue;
        if (c.path && !path.startsWith(c.path)) continue;
        out.push(`${name}=${c.value}`);
      }
    }
    return out.join('; ');
  }

  toJSON() {
    const arr = [];
    const now = Date.now();
    for (const [domain, jar] of this.cookies) {
      for (const [name, c] of jar) {
        if (c.expires && c.expires < now) continue;
        arr.push({ domain, name, value: c.value, path: c.path, expires: c.expires });
      }
    }
    return arr;
  }

  loadFromJSON(arr) {
    if (!Array.isArray(arr)) return;
    for (const c of arr) {
      if (!c || !c.domain || !c.name) continue;
      this.set(c.name, c.value, c.domain, { path: c.path, expires: c.expires });
    }
  }
}

class UndiciSession {
  constructor(opts = {}) {
    this.proxy = opts.proxy || null;
    this.defaultHeaders = opts.headers || {};
    this.metadata = opts.metadata || {};
    this.jar = new UndiciCookieJar();
    if (Array.isArray(opts.cookies)) this.jar.loadFromJSON(opts.cookies);
  }

  async fetch(url, fetchOpts = {}) {
    return _doFetch(url, fetchOpts, this);
  }

  setCookie(name, value, url) {
    const u = new URL(url);
    this.jar.set(name, value, u.hostname);
  }

  getCookies(url) {
    return this.jar.forUrl(url);
  }

  toJSON() {
    return {
      version: 1,
      proxy: this.proxy,
      cookies: this.jar.toJSON(),
      metadata: this.metadata,
    };
  }

  destroy() {
    this.jar = new UndiciCookieJar();
  }
}

async function _doFetch(url, fetchOpts, session) {
  const method = (fetchOpts.method || 'GET').toUpperCase();
  const timeoutMs = fetchOpts.timeoutMs || DEFAULT_TIMEOUT_MS;

  // Merge headers: defaults < session defaults < per-call
  const headers = {
    'user-agent': DEFAULT_USER_AGENT,
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
    ...lowercaseHeaders(session ? session.defaultHeaders : {}),
    ...lowercaseHeaders(fetchOpts.headers || {}),
  };

  // Inject cookies from jar
  if (session) {
    const jarCookies = session.jar.forUrl(url);
    if (jarCookies) {
      const existing = headers['cookie'] || '';
      headers['cookie'] = existing ? existing + '; ' + jarCookies : jarCookies;
    }
  }

  const proxy = fetchOpts.proxy || (session && session.proxy);
  let dispatcher;
  if (proxy) {
    try {
      const { ProxyAgent } = require('undici');
      dispatcher = new ProxyAgent(proxy);
    } catch (err) {
      throw new HttpClientError(`undici ProxyAgent unavailable: ${err.message}`, {
        code: 'PROXY_AGENT_UNAVAILABLE', cause: err, url, backend: 'undici',
      });
    }
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);

  let resp;
  try {
    resp = await undiciFetch(url, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : fetchOpts.body,
      signal: ac.signal,
      redirect: fetchOpts.followRedirects === false ? 'manual' : 'follow',
      dispatcher,
    });
  } catch (err) {
    throw new HttpClientError(`undici fetch failed: ${err.message}`, {
      code: err.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK',
      cause: err, url, backend: 'undici',
    });
  } finally {
    clearTimeout(timer);
  }

  const buf = Buffer.from(await resp.arrayBuffer());
  const respHeaders = {};
  resp.headers.forEach((v, k) => {
    const key = k.toLowerCase();
    // set-cookie may appear multiple times; preserve as array
    if (key === 'set-cookie') {
      respHeaders[key] = respHeaders[key]
        ? [].concat(respHeaders[key], v)
        : [v];
    } else {
      respHeaders[key] = v;
    }
  });

  if (session) session.jar.parseSetCookie(respHeaders, resp.url || url);

  return createResponse({
    status: resp.status,
    url: resp.url || url,
    protocol: 'http/1.1', // undici doesn't easily expose this
    headers: respHeaders,
    body: buf,
  });
}

function lowercaseHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) out[k.toLowerCase()] = v;
  return out;
}

class UndiciHttpClient {
  constructor() {
    this.backend = 'undici';
  }

  fetch(url, opts) {
    return _doFetch(url, opts || {}, null);
  }

  createSession(opts = {}) {
    return new UndiciSession(opts);
  }

  destroy() {
    // undici manages its own pool; nothing to do
  }

  info() {
    let undiciVersion = 'unknown';
    try {
      undiciVersion = require('undici/package.json').version;
    } catch (_e) { /* built-in */ }
    return {
      backend: 'undici',
      undici: undiciVersion,
      node: process.version,
      capabilities: ['cookies', 'proxy', 'redirect-manual', 'timeout'],
      tls_fidelity: 'low (Node default TLS)',
    };
  }
}

module.exports = { UndiciHttpClient };
