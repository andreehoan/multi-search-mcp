'use strict';
/**
 * HttpClient — Layer 1 interface (pure documentation, no implementation).
 *
 * The only HTTP abstraction engine code (Layer 3) is allowed to know about.
 * Adapters in src/http/adapters/ implement this interface against a concrete
 * backend (stls = production / undici = fallback).
 *
 * **Anti-coupling rule (lint-enforced):** files under src/engines/ MUST NOT
 * require('sentinel-tls') or any adapter directly. They get an HttpClient
 * via the SearchService → adapter factory chain.
 *
 * When stls bumps (145 → 147 → 149 → ...), only StlsHttpClient.js changes.
 * Engine code never moves.
 *
 * @typedef {Object} HttpFetchOpts
 * @property {'GET'|'POST'} [method]      Default 'GET'.
 * @property {Object<string, string>} [headers]
 * @property {string|Buffer} [body]
 * @property {number} [timeoutMs]         Default backend-specific (~10s).
 * @property {boolean} [followRedirects]  Default true.
 * @property {string} [proxy]             Override session proxy for this call.
 * @property {Object} [vendorOpts]        Adapter-specific knobs. Engines
 *                                        SHOULD NEVER set this — it's for
 *                                        Layer 4/5 to pass stls-specific
 *                                        configuration through the abstraction.
 *
 * @typedef {Object} HttpResponse
 * @property {number} status              HTTP status code
 * @property {string} url                 Final URL after redirects
 * @property {string} protocol            'h2' | 'h3' | 'http/1.1'
 * @property {Object} headers             Lowercased keys, string|string[] values
 * @property {Buffer} body                Raw bytes
 * @property {() => string} text          Decode body as UTF-8 string
 * @property {() => *} json               Parse body as JSON
 *
 * @typedef {Object} HttpSessionOpts
 * @property {string} [proxy]             Pinned proxy for all session requests
 * @property {Object<string, string>} [headers]   Default headers merged into every fetch
 * @property {*} [cookies]                Hydrated cookie jar from previous session (toJSON output)
 * @property {Object} [metadata]          Arbitrary JSON persisted alongside cookies
 *
 * @typedef {Object} HttpSession
 * @property {(url: string, opts?: HttpFetchOpts) => Promise<HttpResponse>} fetch
 * @property {(name: string, value: string, url: string) => void} setCookie
 * @property {(url: string) => string} getCookies   Cookie header value for URL
 * @property {() => *} toJSON             Snapshot for persistence
 * @property {() => void} destroy
 *
 * @typedef {Object} HttpClient
 * @property {string} backend              'stls' | 'undici' | etc — for diagnostics
 * @property {(url: string, opts?: HttpFetchOpts) => Promise<HttpResponse>} fetch
 * @property {(opts?: HttpSessionOpts) => HttpSession} createSession
 * @property {() => Promise<void>|void} destroy
 * @property {() => Object} info           Diagnostic info (version, capabilities)
 */

/**
 * Standard normalized response shape constructor.
 * Adapters call this from their fetch() implementation to produce a uniform HttpResponse.
 */
function createResponse({ status, url, protocol, headers, body }) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
  return {
    status,
    url,
    protocol: protocol || 'http/1.1',
    headers: normalizeHeaders(headers),
    body: buf,
    text() { return buf.toString('utf8'); },
    json() { return JSON.parse(buf.toString('utf8')); },
  };
}

function normalizeHeaders(headers) {
  if (!headers) return {};
  if (headers instanceof Map) {
    const out = {};
    for (const [k, v] of headers) out[String(k).toLowerCase()] = v;
    return out;
  }
  // Headers-like (Web Fetch API)
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    const out = {};
    headers.forEach((v, k) => { out[String(k).toLowerCase()] = v; });
    return out;
  }
  // Plain object
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[String(k).toLowerCase()] = v;
  return out;
}

class HttpClientError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'HttpClientError';
    this.code = opts.code || 'HTTP_CLIENT_ERROR';
    this.cause = opts.cause;
    this.url = opts.url;
    this.backend = opts.backend;
  }
}

module.exports = {
  createResponse,
  normalizeHeaders,
  HttpClientError,
};
