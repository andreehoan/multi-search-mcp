'use strict';
/**
 * SqliteCache — persistent libsql-backed cache for search results + extracted
 * content + citation lookup.
 *
 * Replaces the in-memory LRU. Survives MCP server restarts. Shared across
 * every MCP client and agent on the machine (all hit the same db file).
 *
 * Tables:
 *   search_cache(key, value_json, expires_ts)        — full SearchResponse blobs
 *   url_cache(url, body_blob, content_type, status, fetched_ts, expires_ts)
 *                                                    — raw HTTP responses
 *   citations(id, query, url, title, snippet, engines_csv, created_ts)
 *                                                    — stable refs to recent results
 *
 * libsql is a pure-Node SQLite client (no native compile), used by Sentinel
 * elsewhere — same dependency family as the wider stack.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');

// Hash a proxy URL to a short signature for cache-key composition.
// Embedding the raw URL would store credentials in the cache db; the hash
// preserves the partition (different proxies → different cache buckets)
// without storing the credential. Empty/no proxy → '' so direct fetches
// share a single cache bucket as before.
function proxySignature(proxy) {
  if (!proxy) return '';
  return crypto.createHash('sha1').update(String(proxy)).digest('hex').slice(0, 10);
}

// Compose a url_cache row key from url + proxy. Codex audit 2026-05-01
// caught that direct fetches and proxied fetches were sharing cache rows.
function urlCacheKey(url, proxy) {
  const sig = proxySignature(proxy);
  return sig ? `${sig}:${url}` : url;
}

const DEFAULT_DB_PATH = process.env.SENTINEL_SEARCH_DB ||
  path.join(os.homedir(), '.cache', 'multi-search-mcp', 'cache.db');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS search_cache (
     key TEXT PRIMARY KEY,
     value_json TEXT NOT NULL,
     expires_ts INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_search_cache_expires ON search_cache(expires_ts)`,
  `CREATE TABLE IF NOT EXISTS url_cache (
     url TEXT PRIMARY KEY,
     body BLOB NOT NULL,
     content_type TEXT,
     status INTEGER,
     fetched_ts INTEGER NOT NULL,
     expires_ts INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_url_cache_expires ON url_cache(expires_ts)`,
  `CREATE TABLE IF NOT EXISTS citations (
     id TEXT PRIMARY KEY,
     query TEXT NOT NULL,
     url TEXT NOT NULL,
     title TEXT,
     snippet TEXT,
     engines_csv TEXT,
     created_ts INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_citations_created ON citations(created_ts)`,
];

class SqliteCache {
  constructor(opts = {}) {
    this.dbPath = opts.dbPath || DEFAULT_DB_PATH;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.client = createClient({ url: `file:${this.dbPath}` });
    this._initPromise = this._init();
    // Periodic vacuum of expired rows (every 10 min). Ref-tracked so destroy()
    // can clear it cleanly.
    this._vacuumTimer = setInterval(() => {
      this.vacuumExpired().catch(() => {/* */});
    }, 10 * 60 * 1000);
    if (this._vacuumTimer.unref) this._vacuumTimer.unref();
  }

  async _init() {
    for (const stmt of SCHEMA) {
      await this.client.execute(stmt);
    }
  }

  // SearchResponse cache — replaces the in-memory LRU.
  async getSearch(key) {
    await this._initPromise;
    const r = await this.client.execute({
      sql: 'SELECT value_json, expires_ts FROM search_cache WHERE key = ?',
      args: [key],
    });
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    if (Number(row.expires_ts) < Date.now()) {
      await this.client.execute({ sql: 'DELETE FROM search_cache WHERE key = ?', args: [key] });
      return null;
    }
    try { return JSON.parse(row.value_json); } catch { return null; }
  }

  async setSearch(key, value, ttlMs) {
    await this._initPromise;
    const expires = Date.now() + (ttlMs || 3600_000);
    await this.client.execute({
      sql: `INSERT INTO search_cache (key, value_json, expires_ts) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, expires_ts=excluded.expires_ts`,
      args: [key, JSON.stringify(value), expires],
    });
  }

  // URL/HTTP body cache for get_content + extraction reuse.
  // Cache key embeds a hashed proxy signature so direct fetches and proxied
  // fetches don't share rows (codex audit 2026-05-01 caught this).
  async getUrl(url, opts = {}) {
    await this._initPromise;
    const key = urlCacheKey(url, opts.proxy);
    const r = await this.client.execute({
      sql: 'SELECT body, content_type, status, fetched_ts, expires_ts FROM url_cache WHERE url = ?',
      args: [key],
    });
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    if (Number(row.expires_ts) < Date.now()) {
      await this.client.execute({ sql: 'DELETE FROM url_cache WHERE url = ?', args: [key] });
      return null;
    }
    return {
      body: Buffer.from(row.body),
      contentType: row.content_type || '',
      status: Number(row.status) || 0,
      fetchedAt: Number(row.fetched_ts),
    };
  }

  async setUrl(url, body, opts = {}) {
    await this._initPromise;
    const key = urlCacheKey(url, opts.proxy);
    const expires = Date.now() + (opts.ttlMs || 6 * 3600_000); // 6h default for URL bodies
    await this.client.execute({
      sql: `INSERT INTO url_cache (url, body, content_type, status, fetched_ts, expires_ts) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(url) DO UPDATE SET body=excluded.body, content_type=excluded.content_type, status=excluded.status, fetched_ts=excluded.fetched_ts, expires_ts=excluded.expires_ts`,
      args: [key, body, opts.contentType || '', opts.status || 0, Date.now(), expires],
    });
  }

  // Citations — stable IDs for recent search results so caller can refer
  // back ("get_extracted r_a8f3" instead of pasting the URL).
  async putCitation(id, citation) {
    await this._initPromise;
    await this.client.execute({
      sql: `INSERT INTO citations (id, query, url, title, snippet, engines_csv, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET query=excluded.query, url=excluded.url, title=excluded.title, snippet=excluded.snippet, engines_csv=excluded.engines_csv, created_ts=excluded.created_ts`,
      args: [
        id,
        citation.query || '',
        citation.url,
        citation.title || '',
        citation.snippet || '',
        Array.isArray(citation.engines) ? citation.engines.join(',') : '',
        Date.now(),
      ],
    });
  }

  async getCitation(id) {
    await this._initPromise;
    const r = await this.client.execute({
      sql: 'SELECT id, query, url, title, snippet, engines_csv, created_ts FROM citations WHERE id = ?',
      args: [id],
    });
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    return {
      id: row.id,
      query: row.query,
      url: row.url,
      title: row.title,
      snippet: row.snippet,
      engines: row.engines_csv ? String(row.engines_csv).split(',').filter(Boolean) : [],
      createdAt: Number(row.created_ts),
    };
  }

  async vacuumExpired() {
    await this._initPromise;
    const now = Date.now();
    await this.client.execute({ sql: 'DELETE FROM search_cache WHERE expires_ts < ?', args: [now] });
    await this.client.execute({ sql: 'DELETE FROM url_cache WHERE expires_ts < ?', args: [now] });
    // Citations have no TTL — cap retention at 7 days so the table doesn't grow forever.
    await this.client.execute({
      sql: 'DELETE FROM citations WHERE created_ts < ?',
      args: [now - 7 * 86_400_000],
    });
  }

  async stats() {
    await this._initPromise;
    const counts = {};
    for (const t of ['search_cache', 'url_cache', 'citations']) {
      const r = await this.client.execute(`SELECT COUNT(*) AS n FROM ${t}`);
      counts[t] = Number(r.rows[0].n);
    }
    return { dbPath: this.dbPath, counts };
  }

  async destroy() {
    if (this._vacuumTimer) clearInterval(this._vacuumTimer);
    // Wait for schema init to finish before closing — early-shutdown race
    // (SIGINT before init resolves) would leak a half-initialized connection
    // and the SCHEMA execute() promises would reject silently. Codex audit
    // 2026-05-01 flagged this.
    try { await this._initPromise; } catch { /* swallow init failure on shutdown */ }
    if (this.client && typeof this.client.close === 'function') {
      try { this.client.close(); } catch { /* */ }
    }
  }
}

module.exports = { SqliteCache, DEFAULT_DB_PATH, _internal: { proxySignature, urlCacheKey } };
