'use strict';
/**
 * ProxyPool — singleton process-lifetime proxy rotator.
 *
 * Loads `host:port:user:pass` lines from a file (default `data/isp-proxies.txt`,
 * override via `SENTINEL_SEARCH_PROXY_POOL_PATH`). Engines call `getCurrent()`
 * to pin a single proxy per process; on captcha or session failure they call
 * `rotate()` to advance to the next IP.
 *
 * Why per-process pinning instead of per-call rotation:
 *   - Cache key includes proxy. Per-call rotation would defeat URL caching.
 *   - Startpage's session warmup is keyed by proxy in its own pool. Stable
 *     proxy = stable warm session = fewer cookie reseed round trips.
 *   - On captcha we evict + rotate, so a single bad IP doesn't poison the
 *     whole process lifetime.
 *
 * Pool is shared across engines (startpage, bing) — they all draw from one
 * rotation cursor so the same IP is reused within a query window.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_PATH = path.join(__dirname, '..', '..', 'data', 'isp-proxies.txt');

let _pool = null;
let _cursor = 0;
let _loadedFrom = null;

function parseLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const parts = trimmed.split(':');
  if (parts.length < 2) return null;
  const [host, port, user, pass] = parts;
  if (!host || !port) return null;
  if (user && pass) {
    return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  return `http://${host}:${port}`;
}

function loadFromFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const proxies = raw.split('\n').map(parseLine).filter(Boolean);
    return proxies;
  } catch (_e) {
    return [];
  }
}

function ensureLoaded() {
  if (_pool !== null) return;
  const filePath = process.env.SENTINEL_SEARCH_PROXY_POOL_PATH || DEFAULT_PATH;
  _pool = loadFromFile(filePath);
  _loadedFrom = filePath;
  if (_pool.length > 0) {
    // Random starting cursor so concurrent processes don't all hit the same IP.
    // crypto.randomInt (vs Math.random) removes any "is this distribution
    // actually uniform across PIDs" question — codex audit P3.1 hardening.
    _cursor = crypto.randomInt(0, _pool.length);
  }
}

function size() {
  ensureLoaded();
  return _pool.length;
}

function getCurrent() {
  ensureLoaded();
  if (_pool.length === 0) return null;
  return _pool[_cursor];
}

function rotate() {
  ensureLoaded();
  if (_pool.length === 0) return null;
  _cursor = (_cursor + 1) % _pool.length;
  return _pool[_cursor];
}

// Compare-and-swap rotation — only advance the cursor if the current proxy
// matches the one the caller observed as failing. Prevents double-rotate
// skips when multiple engines (startpage + bing) fan out concurrently and
// both fail on the same pinned proxy: without this, both rotate calls would
// fire and skip a healthy proxy. Codex audit P3.2.
//
// Returns the post-rotation current proxy (may be unchanged if the failed
// proxy was already rotated away from by another engine).
function rotateIfCurrent(failedProxy) {
  ensureLoaded();
  if (_pool.length === 0) return null;
  if (_pool[_cursor] === failedProxy) {
    _cursor = (_cursor + 1) % _pool.length;
  }
  return _pool[_cursor];
}

function info() {
  ensureLoaded();
  return {
    size: _pool.length,
    loadedFrom: _loadedFrom,
    cursor: _cursor,
    available: _pool.length > 0,
  };
}

// Test hook — drop loaded state. Not exposed to engines.
function _reset() {
  _pool = null;
  _cursor = 0;
  _loadedFrom = null;
}

module.exports = { getCurrent, rotate, rotateIfCurrent, size, info, _reset };
