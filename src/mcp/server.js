#!/usr/bin/env node
'use strict';
/**
 * multi-search-mcp server.
 *
 * Stdio transport. Tools exposed:
 *   - search             generic web search (with optional expansion)
 *   - search_tech        preset: Startpage + DDG + StackOverflow + GitHub
 *   - search_and_extract search + readability-extract+markdown for top N hits
 *   - get_content        single URL → markdown (default) or raw
 *   - get_extracted      look up a citation_id from a recent search and extract
 *   - download_image     fetch a remote image to /tmp for Claude vision (Read it after)
 *   - list_engines       diagnostic
 *
 * Started by an MCP client (e.g. Claude Code) via .mcp.json.
 */

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// Coerce stringified booleans — some MCP clients (notably the Claude Code
// harness) serialize optional args as JSON strings over the wire even when
// the schema is typed `boolean`, so `skip_cache: true` arrives as `"true"`
// and zod rejects it. `z.coerce.boolean()` is unsafe (does JS truthy
// coercion, "false" → true), so we hand-roll the string parse.
const flexBool = () => z.preprocess(
  v => (v === 'true' ? true : v === 'false' ? false : v),
  z.boolean()
);
// Number schemas use `z.coerce.number()` inline (same harness issue).

// Constrain URL inputs to http: / https: only. `z.string().url()` accepts
// file:, ftp:, data:, javascript:, mailto: — codex audit P2.1 caught this
// would let an MCP caller hand `download_image` or `get_content` a non-network
// URI and exercise local-FS or other-protocol code paths in stls / undici.
// SSRF mitigation: shared schema for any tool that takes a URL.
const httpUrlSchema = () => z.string().url().refine(
  (s) => /^https?:\/\//i.test(s),
  { message: 'URL must use http:// or https:// scheme (file:, data:, ftp:, etc. rejected)' }
);

const { SearchService } = require('../search/SearchService');
const { createHttpClient } = require('../http/createHttpClient');
const registry = require('../engines/_index');
const { extractMarkdown } = require('../enrichers/ContentExtractor');
const { SqliteCache } = require('../storage/SqliteCache');

// ── Singletons (per-process) ────────────────────────────────────────
const persistentCache = new SqliteCache();
const httpClient = createHttpClient();
const service = new SearchService({ httpClient, persistentCache });

// Read version from package.json so it can never drift from the manifest
// (codex audit 2026-05-01 caught the prior hardcoded "0.3.0" lagging
// package.json's "0.3.1").
const SERVER_VERSION = require('../../package.json').version;

// ── Helpers ─────────────────────────────────────────────────────────
// Defensive serializer — if any field has a circular reference (Error chains
// with `cause`, future-added shapes, etc.) JSON.stringify throws and the MCP
// server crashes. Falls back to a minimal error payload so the agent gets
// something actionable instead of a transport-level connection drop.
function formatTextResponse(obj) {
  let text;
  try {
    text = JSON.stringify(obj, null, 2);
  } catch (err) {
    text = JSON.stringify({
      error: `serialization failed: ${err.message}`,
      hint: 'response contained circular references or non-serializable values',
    }, null, 2);
  }
  return { content: [{ type: 'text', text }] };
}

function summarizeResponse(r) {
  return {
    query: r.query,
    expandedQueries: r.expandedQueries,
    cached: r.cached,
    cacheLayer: r.cacheLayer,
    totalTimeMs: r.totalTimeMs,
    enginesQueried: r.enginesQueried,
    successfulEngines: r.successfulEngines,
    successfulPairs: r.successfulPairs,
    totalPairsAttempted: r.totalPairsAttempted,
    totalEngines: r.totalEngines,
    degraded: r.degraded,
    degradationReason: r.degradationReason,
    remediation: r.remediation,
    results: r.results.map(h => ({
      rank: h.rank,
      citation_id: h.citation_id,
      title: h.title,
      url: h.url,
      snippet: h.snippet,
      domain: h.domain,
      contentType: h.contentType,
      source_tier: h.source_tier,
      is_paywalled: h.is_paywalled,
      language_detected: h.language_detected,
      recency_hint: h.recency_hint,
      score: h.score,
      engines: h.engines,
      publishedAt: h.publishedAt,
      // Engine-specific extras forwarded by SearchService.mergeAndDedupe.
      // Codex audit P2.8 caught these were being dropped at the MCP boundary
      // even though the underlying SearchService preserved them. Currently
      // populated by the arxiv engine; future structured engines reuse these
      // fields. Undefined for non-academic results — harmless in JSON output.
      authors: h.authors,
      categories: h.categories,
      primaryCategory: h.primaryCategory,
      pdfUrl: h.pdfUrl,
    })),
    engineStats: r.engineStats,
    expansionStats: r.expansionStats,
  };
}

// Fetch a URL through the HttpClient, with persistent cache layered in.
// Cache rows are partitioned by proxy — direct fetches and proxied fetches
// don't share bodies (otherwise a proxied fetch could return a body cached
// from a different proxy or direct IP).
async function fetchUrlCached(url, opts = {}) {
  if (!opts.skipCache) {
    const cached = await persistentCache.getUrl(url, { proxy: opts.proxy }).catch(() => null);
    if (cached) {
      return {
        url, status: cached.status,
        body: cached.body, contentType: cached.contentType,
        cached: true, fetchedAt: cached.fetchedAt,
      };
    }
  }
  const resp = await httpClient.fetch(url, {
    method: 'GET',
    timeoutMs: opts.timeoutMs || 12000,
    followRedirects: opts.followRedirects !== false,
    proxy: opts.proxy,
  });
  const body = resp.body;
  // Normalize content-type: stls/cronet returns headers as arrays (one entry
  // per occurrence); SqliteCache.setUrl binds the value into a SQLite TEXT
  // column and arrays cause `SQLite3 can only bind numbers, strings, ...`
  // errors at the libsql layer. Codex audit P2.2 caught this.
  const ctRaw = resp.headers && resp.headers['content-type'];
  const contentType = Array.isArray(ctRaw) ? (ctRaw[0] || '') : (ctRaw || '');
  // Cache only successful HTML/text responses, not error pages.
  if (resp.status >= 200 && resp.status < 300 && /text\/html|application\/xhtml|text\/plain/i.test(contentType)) {
    persistentCache.setUrl(url, body, { contentType, status: resp.status, proxy: opts.proxy }).catch(() => {/* */});
  }
  return { url: resp.url || url, status: resp.status, body, contentType, cached: false };
}

// ── Server + tools ──────────────────────────────────────────────────
const mcp = new McpServer({
  name: 'multi-search-mcp',
  version: SERVER_VERSION,
}, {
  instructions:
    'Multi-engine web search aggregator. Tools: `search`/`search_tech` for queries; ' +
    '`search_and_extract` to combine search + readability-extracted markdown for top N hits ' +
    '(saves round-trips); `get_content` to fetch a URL as markdown (default) or raw; ' +
    '`get_extracted` to look up a citation_id from a recent search. Per-result metadata: ' +
    'source_tier, is_paywalled, language_detected, recency_hint. Persistent SQLite cache ' +
    'across restarts. Set `expand=true` to issue 1-2 query reformulations in parallel.',
});

// search — generic
mcp.registerTool('search', {
  title: 'Web search',
  description:
    'Search the web across multiple engines. Default: Startpage (Google index) + DuckDuckGo + Brave. ' +
    'Returns per-result citation_id you can pass to `get_extracted` for follow-up fetches.',
  inputSchema: {
    query: z.string().describe('Search query'),
    num_results: z.coerce.number().int().positive().max(50).optional().describe('Max merged results (default 20 for multi-engine, 10 for `quick`). Real ceiling ~30 unique'),
    preset: z.enum(['general', 'tech', 'quick', 'knowledge', 'academic']).optional()
      .describe('Curated bundle. Default: general'),
    engines: z.array(z.string()).optional().describe('Explicit engine names (overrides preset)'),
    site_only: z.string().optional(),
    exclude_domains: z.array(z.string()).optional(),
    time_range: z.enum(['day', 'week', 'month', 'year']).optional(),
    language: z.string().optional().describe('ISO 639-1 e.g. "en", "de"'),
    region: z.string().optional().describe('ISO 3166-1 alpha-2 e.g. "us"'),
    expand: flexBool().optional().describe('Issue 1-2 query reformulations in parallel and merge (vendor synonyms, version-stripping)'),
    proxy: z.string().optional().describe('Per-query proxy override, e.g. "http://user:pass@host:port"'),
    skip_cache: flexBool().optional(),
    arxiv_categories: z.array(z.string()).optional()
      .describe('arxiv category filter (e.g. ["cs.LG","cs.CL"]). Only applied when arxiv engine is used.'),
  },
}, async (args) => {
  const r = await service.search(args.query, {
    numResults: args.num_results,
    preset: args.preset,
    engines: args.engines,
    siteOnly: args.site_only,
    excludeDomains: args.exclude_domains,
    timeRange: args.time_range,
    language: args.language,
    region: args.region,
    expand: args.expand,
    proxy: args.proxy,
    skipCache: args.skip_cache,
    arxivCategories: args.arxiv_categories,
  });
  return formatTextResponse(summarizeResponse(r));
});

// search_tech
mcp.registerTool('search_tech', {
  title: 'Technical web search',
  description: 'Preset: Startpage + DDG + StackOverflow + GitHub. Best for code/library/API questions. Default 20 results. Same filter surface as `search`.',
  inputSchema: {
    query: z.string(),
    num_results: z.coerce.number().int().positive().max(50).optional(),
    site_only: z.string().optional(),
    exclude_domains: z.array(z.string()).optional(),
    time_range: z.enum(['day', 'week', 'month', 'year']).optional(),
    language: z.string().optional(),
    region: z.string().optional(),
    expand: flexBool().optional(),
    proxy: z.string().optional(),
    skip_cache: flexBool().optional(),
  },
}, async (args) => {
  const r = await service.search(args.query, {
    preset: 'tech',
    numResults: args.num_results,
    siteOnly: args.site_only,
    excludeDomains: args.exclude_domains,
    timeRange: args.time_range,
    language: args.language,
    region: args.region,
    expand: args.expand,
    proxy: args.proxy,
    skipCache: args.skip_cache,
  });
  return formatTextResponse(summarizeResponse(r));
});

// search_and_extract — combined: search + extract top N hits inline
mcp.registerTool('search_and_extract', {
  title: 'Search + extract top results to markdown',
  description:
    'Run a search and inline-extract the top N hits as markdown (Readability + Turndown). ' +
    'Saves 2-3 MCP round trips per research query. Default extract_top=3, max=10. ' +
    'Use this when you want both the result list AND the actual content of the top hits ' +
    'in a single call.',
  inputSchema: {
    query: z.string(),
    preset: z.enum(['general', 'tech', 'quick', 'knowledge', 'academic']).optional(),
    num_results: z.coerce.number().int().positive().max(50).optional(),
    extract_top: z.coerce.number().int().positive().max(10).optional().describe('Number of top hits to extract (default 3)'),
    extract_max_chars: z.coerce.number().int().positive().max(40000).optional().describe('Cap per-extract markdown length (default 8000)'),
    site_only: z.string().optional(),
    exclude_domains: z.array(z.string()).optional(),
    time_range: z.enum(['day', 'week', 'month', 'year']).optional(),
    language: z.string().optional(),
    region: z.string().optional(),
    expand: flexBool().optional(),
    proxy: z.string().optional(),
    skip_cache: flexBool().optional(),
    arxiv_categories: z.array(z.string()).optional(),
  },
}, async (args) => {
  const searchRes = await service.search(args.query, {
    preset: args.preset || 'general',
    numResults: args.num_results,
    siteOnly: args.site_only,
    excludeDomains: args.exclude_domains,
    timeRange: args.time_range,
    language: args.language,
    region: args.region,
    expand: args.expand,
    proxy: args.proxy,
    skipCache: args.skip_cache,
    arxivCategories: args.arxiv_categories,
  });
  const topN = args.extract_top || 3;
  const maxChars = args.extract_max_chars || 8000;
  const extractTargets = searchRes.results.slice(0, topN);

  const extracts = await Promise.allSettled(
    extractTargets.map(async (r) => {
      const fetchRes = await fetchUrlCached(r.url, {
        proxy: args.proxy,
        skipCache: args.skip_cache,
      });
      if (fetchRes.status >= 400) {
        return { citation_id: r.citation_id, url: r.url, status: fetchRes.status, error: `HTTP ${fetchRes.status}` };
      }
      const html = Buffer.isBuffer(fetchRes.body) ? fetchRes.body.toString('utf8') : String(fetchRes.body || '');
      const ext = extractMarkdown(html, r.url, { maxChars });
      // Filter to non-decorative body images only — agent-facing summary
      // shouldn't be cluttered with og-image / logo references. Operator
      // can still see the full list via get_content if curiosity demands.
      const substantiveImages = (ext.images || []).filter(im => !im.decorative);
      return {
        citation_id: r.citation_id,
        url: r.url,
        status: fetchRes.status,
        title: ext.title || r.title,
        byline: ext.byline,
        excerpt: ext.excerpt,
        markdown: ext.markdown,
        length: ext.length,
        truncated: ext.truncated,
        extracted: ext.extracted,
        fallbackReason: ext.fallbackReason,
        cached: fetchRes.cached,
        // Substantive embedded images — pass to download_image + Read for
        // Claude vision when figure/diagram understanding matters.
        images: substantiveImages.length > 0 ? substantiveImages : undefined,
        imagesTotal: ext.images ? ext.images.length : undefined,
        imagesDecorative: ext.images ? ext.images.length - substantiveImages.length : undefined,
      };
    })
  );

  return formatTextResponse({
    ...summarizeResponse(searchRes),
    extracts: extracts.map((s, i) => s.status === 'fulfilled' ? s.value : {
      citation_id: extractTargets[i].citation_id,
      url: extractTargets[i].url,
      error: s.reason && s.reason.message ? s.reason.message : String(s.reason),
    }),
  });
});

// get_content — single URL fetch, markdown by default
mcp.registerTool('get_content', {
  title: 'Fetch URL content',
  description:
    'Fetch a single URL via stls. Returns extracted markdown by default (Readability + Turndown — ' +
    '~10x token reduction vs raw HTML). Use format="raw" for the full HTML.',
  inputSchema: {
    url: httpUrlSchema(),
    format: z.enum(['markdown', 'raw']).optional().describe('Default "markdown" — Readability-extracted main content as markdown. "raw" for full HTML.'),
    timeout_ms: z.coerce.number().int().positive().max(30000).optional(),
    follow_redirects: flexBool().optional(),
    max_chars: z.coerce.number().int().positive().max(200000).optional()
      .describe('Truncate output to this many chars (default 20000 for markdown, 50000 for raw)'),
    proxy: z.string().optional(),
    skip_cache: flexBool().optional(),
  },
}, async (args) => {
  const fetchRes = await fetchUrlCached(args.url, {
    timeoutMs: args.timeout_ms,
    followRedirects: args.follow_redirects,
    proxy: args.proxy,
    skipCache: args.skip_cache,
  });
  const html = Buffer.isBuffer(fetchRes.body) ? fetchRes.body.toString('utf8') : String(fetchRes.body || '');
  const format = args.format || 'markdown';

  if (format === 'raw') {
    const maxChars = args.max_chars || 50000;
    const truncated = html.length > maxChars;
    return formatTextResponse({
      url: fetchRes.url,
      status: fetchRes.status,
      contentType: fetchRes.contentType,
      format: 'raw',
      bodyLength: html.length,
      truncated,
      cached: fetchRes.cached,
      body: truncated ? html.slice(0, maxChars) : html,
    });
  }

  const maxChars = args.max_chars || 20000;
  const ext = extractMarkdown(html, args.url, { maxChars });
  // Filter to non-decorative body images for the agent-facing summary.
  const substantiveImages = (ext.images || []).filter(im => !im.decorative);
  return formatTextResponse({
    url: fetchRes.url,
    status: fetchRes.status,
    contentType: fetchRes.contentType,
    format: 'markdown',
    title: ext.title,
    byline: ext.byline,
    excerpt: ext.excerpt,
    length: ext.length,
    truncated: ext.truncated,
    extracted: ext.extracted,
    fallbackReason: ext.fallbackReason,
    cached: fetchRes.cached,
    body: ext.markdown,
    // Substantive embedded images — pass URLs to download_image + Read
    // for Claude vision when figure/diagram understanding matters.
    images: substantiveImages.length > 0 ? substantiveImages : undefined,
    imagesTotal: ext.images ? ext.images.length : undefined,
    imagesDecorative: ext.images ? ext.images.length - substantiveImages.length : undefined,
  });
});

// download_image — fetch a remote image to /tmp so the operator can call
// Read() on the local path and feed it into Claude's native vision. Use
// this selectively for screenshots / diagrams / figures where image
// understanding actually matters — there's a token cost to vision tokens
// per image (~1.5-3K tokens depending on resolution). NOT for decorative
// images, hero banners, logos, etc.
const IMAGE_EXT_MAP = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};
mcp.registerTool('download_image', {
  title: 'Download image to local temp file (for Claude vision)',
  description:
    'Fetches a remote image URL through the configured HTTP backend and saves it to /tmp. ' +
    'Returns the local path so the agent can ' +
    'then call Read() on it — Claude Code\'s Read tool feeds the image into native vision. ' +
    'USE SELECTIVELY: each Read() of an image costs vision tokens. Reach for this when image ' +
    'content actually matters (screenshots, architecture diagrams in academic ' +
    'papers, charts, code-in-image), NOT for decorative banners or logos. ' +
    'Supports PNG/JPEG/WebP/GIF/BMP/SVG/AVIF. Default 10MB cap.',
  inputSchema: {
    url: httpUrlSchema(),
    proxy: z.string().optional().describe('Per-call proxy override; falls back to ProxyPool default'),
    max_size_mb: z.coerce.number().positive().max(50).optional().describe('Max image size to accept (default 10MB)'),
    timeout_ms: z.coerce.number().int().positive().max(30000).optional(),
  },
}, async (args) => {
  const maxBytes = (args.max_size_mb || 10) * 1024 * 1024;

  let resp;
  try {
    resp = await httpClient.fetch(args.url, {
      method: 'GET',
      timeoutMs: args.timeout_ms || 12000,
      followRedirects: true,
      proxy: args.proxy,
    });
  } catch (err) {
    return formatTextResponse({
      url: args.url,
      ok: false,
      error: `fetch failed: ${err.message}`,
    });
  }

  if (resp.status !== 200) {
    return formatTextResponse({
      url: args.url,
      ok: false,
      status: resp.status,
      error: `HTTP ${resp.status}`,
    });
  }

  // stls/cronet returns headers as arrays (one entry per occurrence); normalize.
  const ctHeader = resp.headers && resp.headers['content-type'];
  const ctRaw = Array.isArray(ctHeader) ? ctHeader[0] : (ctHeader || '');
  const contentType = String(ctRaw).split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    return formatTextResponse({
      url: args.url,
      ok: false,
      contentType: contentType || 'unknown',
      error: `not an image: Content-Type=${contentType || 'missing'}`,
    });
  }

  // Best-effort Content-Length pre-check — bails before processing if the
  // server advertises a body bigger than our cap. Honest servers self-report;
  // dishonest servers can lie about Content-Length or use chunked encoding
  // with no length, in which case the post-fetch length check below is the
  // backstop. (True streaming-byte-counting would require HttpClient
  // interface changes; this is the practical mitigation.)
  const clHeader = resp.headers && resp.headers['content-length'];
  const clRaw = Array.isArray(clHeader) ? clHeader[0] : clHeader;
  const advertisedLen = clRaw ? parseInt(String(clRaw), 10) : NaN;
  if (Number.isFinite(advertisedLen) && advertisedLen > maxBytes) {
    return formatTextResponse({
      url: args.url,
      ok: false,
      contentType,
      sizeBytes: advertisedLen,
      error: `image Content-Length ${(advertisedLen / 1e6).toFixed(2)}MB exceeds ${args.max_size_mb || 10}MB cap`,
    });
  }

  const sizeBytes = resp.body.length;
  if (sizeBytes > maxBytes) {
    return formatTextResponse({
      url: args.url,
      ok: false,
      contentType,
      sizeBytes,
      error: `image exceeds ${args.max_size_mb || 10}MB cap (${(sizeBytes / 1e6).toFixed(2)}MB)`,
    });
  }

  // Pick the file extension. IMAGE_EXT_MAP is the SOLE canonical source —
  // anything outside the whitelist gets `.bin`. Codex audit P2.3 flagged
  // that the prior alphanumeric-fallback let `Content-Type: image/html`
  // produce a `.html` file, defeating the whole point of constraining to
  // image extensions. Whitelist-or-bin is the only safe contract.
  const ext = IMAGE_EXT_MAP[contentType] || 'bin';

  // Hash-based filename keeps repeated downloads of the same URL idempotent
  // (Claude can re-Read the same path without re-fetching).
  const hash = crypto.createHash('sha1').update(args.url).digest('hex').slice(0, 12);
  const localPath = path.join(os.tmpdir(), `sentinel-img-${hash}.${ext}`);

  // Symlink-replacement guard: if a previous run (or a hostile process) left
  // a symlink at the target path, writing to it would follow the link and
  // overwrite an arbitrary file the process can write. Codex audit P2.4
  // caught this. lstat (vs stat) doesn't follow symlinks, so we can detect
  // the link and refuse the write.
  try {
    const st = fs.lstatSync(localPath);
    if (st.isSymbolicLink()) {
      return formatTextResponse({
        url: args.url,
        ok: false,
        error: `refusing to write: ${localPath} is a symlink`,
      });
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      return formatTextResponse({
        url: args.url,
        ok: false,
        error: `lstat failed: ${e.message}`,
      });
    }
    // ENOENT is the expected case — file doesn't exist yet.
  }

  try {
    // mode 0o600 = owner read/write only. Screenshots and private
    // research images shouldn't be world-readable
    // even on a single-user machine — cloud-sync/Time Machine backups + any
    // multi-user contexts both benefit from owner-restricted perms.
    fs.writeFileSync(localPath, resp.body, { mode: 0o600 });
  } catch (err) {
    return formatTextResponse({
      url: args.url,
      ok: false,
      error: `write failed: ${err.message}`,
    });
  }

  return formatTextResponse({
    url: args.url,
    ok: true,
    local_path: localPath,
    content_type: contentType,
    size_bytes: sizeBytes,
    next_step: `Use Read("${localPath}") to feed this image into Claude's vision.`,
  });
});

// get_extracted — look up a citation_id from a recent search, fetch + extract
mcp.registerTool('get_extracted', {
  title: 'Get extracted content for a citation_id',
  description:
    'Look up a citation_id (returned in `search` results) and fetch + extract the page as ' +
    'markdown. Cheaper than re-pasting the URL — you can refer to results by their stable ' +
    'short ID across multiple tool calls.',
  inputSchema: {
    citation_id: z.string().describe('e.g. "r_a8f3c0" returned in search results'),
    max_chars: z.coerce.number().int().positive().max(40000).optional().describe('Cap markdown length (default 12000)'),
    proxy: z.string().optional(),
    skip_cache: flexBool().optional(),
  },
}, async (args) => {
  const cit = await persistentCache.getCitation(args.citation_id);
  if (!cit) {
    return formatTextResponse({
      error: `citation_id ${args.citation_id} not found (citations are kept for 7 days)`,
    });
  }
  const fetchRes = await fetchUrlCached(cit.url, {
    proxy: args.proxy,
    skipCache: args.skip_cache,
  });
  const html = Buffer.isBuffer(fetchRes.body) ? fetchRes.body.toString('utf8') : String(fetchRes.body || '');
  const maxChars = args.max_chars || 12000;
  const ext = extractMarkdown(html, cit.url, { maxChars });
  const substantiveImages = (ext.images || []).filter(im => !im.decorative);
  return formatTextResponse({
    citation_id: cit.id,
    citation: { query: cit.query, title: cit.title, snippet: cit.snippet, engines: cit.engines },
    url: fetchRes.url,
    status: fetchRes.status,
    title: ext.title || cit.title,
    byline: ext.byline,
    length: ext.length,
    truncated: ext.truncated,
    extracted: ext.extracted,
    fallbackReason: ext.fallbackReason,
    cached: fetchRes.cached,
    body: ext.markdown,
    images: substantiveImages.length > 0 ? substantiveImages : undefined,
    imagesTotal: ext.images ? ext.images.length : undefined,
    imagesDecorative: ext.images ? ext.images.length - substantiveImages.length : undefined,
  });
});

// ── List engines (resource-style read tool) ─────────────────────────
mcp.registerTool('list_engines', {
  title: 'List available search engines',
  description: 'List all registered engines, presets, persistent cache stats, and HTTP backend info.',
  inputSchema: {},
}, async () => {
  const engines = registry.listEngines().map(e => ({
    name: e.name,
    defaultCategories: e.defaultCategories,
  }));
  const stats = await persistentCache.stats().catch(() => ({}));
  return formatTextResponse({
    engines,
    presets: registry.PRESETS,
    httpBackend: httpClient.info(),
    persistentCache: stats,
    serverVersion: SERVER_VERSION,
  });
});

// ── Run ─────────────────────────────────────────────────────────────
async function shutdown() {
  // Reverse-construction order so dependents release first.
  // SearchService.destroy() already calls httpClient.destroy() internally;
  // calling it a second time would be a no-op for stls but is unnecessary
  // noise. Codex audit 2026-05-01 caught the redundant double-destroy.
  try { await service.destroy(); } catch (_e) { /* */ }
  try { await persistentCache.destroy(); } catch (_e) { /* */ }
}

async function run() {
  const transport = new StdioServerTransport();
  await mcp.connect(transport);
  process.on('SIGTERM', async () => { await shutdown(); process.exit(0); });
  process.on('SIGINT',  async () => { await shutdown(); process.exit(0); });
}

if (require.main === module) {
  run().catch(err => {
    console.error('[multi-search-mcp/mcp] fatal:', err);
    process.exit(1);
  });
}

module.exports = { mcp };
