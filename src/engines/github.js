'use strict';
/**
 * GitHub engine — uses GitHub Search REST API.
 *
 * Searches repos + issues by default. Can be narrowed via opts.githubScope:
 *   'repos'  → /search/repositories
 *   'issues' → /search/issues  (for code questions / discussions)
 *   'code'   → /search/code     (requires auth, lower priority)
 *
 * Without GITHUB_TOKEN: 10 req/min unauthenticated rate limit.
 * With GITHUB_TOKEN (read-only public-repo): 30 req/min.
 *
 * Token is read from env GITHUB_TOKEN. Optional.
 */

const { URL } = require('url');
const {
  EngineError, emptyResultSet, classifyDomain,
} = require('./_base');

const ENGINE_NAME = 'github';

async function search(httpClient, query, opts = {}) {
  const t0 = Date.now();
  const numResults = opts.numResults || 10;
  const queryStr = String(opts.query || query.query || query).trim();
  if (!queryStr) return emptyResultSet(ENGINE_NAME, query);

  const scope = opts.githubScope || 'repos';
  const endpointPath = scope === 'issues' ? 'search/issues'
                     : scope === 'code'   ? 'search/code'
                     : 'search/repositories';
  const url = new URL(`https://api.github.com/${endpointPath}`);
  url.searchParams.set('q', queryStr);
  url.searchParams.set('per_page', String(Math.min(numResults, 30)));
  url.searchParams.set('sort', scope === 'repos' ? 'stars' : 'best-match');
  url.searchParams.set('order', 'desc');

  const headers = {
    'accept': 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  // Guard against empty / placeholder env values — sending an invalid token
  // breaks anonymous fallback (401 instead of unauthenticated 10/min).
  const rawToken = process.env.GITHUB_TOKEN;
  const token = rawToken && rawToken.trim() && !/^(REPLACE_WITH|YOUR_|PLACEHOLDER|XXX)/i.test(rawToken.trim())
    ? rawToken.trim()
    : null;
  if (token) headers.authorization = `Bearer ${token}`;

  const result = emptyResultSet(ENGINE_NAME, { query: queryStr });
  let resp;
  try {
    resp = await httpClient.fetch(url.toString(), {
      method: 'GET',
      headers,
      timeoutMs: opts.timeoutMs || 6000,
      proxy: opts.proxy,
    });
  } catch (err) {
    throw new EngineError(`GitHub fetch failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }
  result.fetchTimeMs = Date.now() - t0;
  result.rawResponseSize = resp.body.length;

  if (resp.status === 403 || resp.status === 429) {
    const remaining = resp.headers['x-ratelimit-remaining'];
    throw new EngineError(`GitHub rate-limited (HTTP ${resp.status}, remaining=${remaining})`, {
      engine: ENGINE_NAME, code: 'RATE_LIMITED',
    });
  }
  if (resp.status !== 200) {
    throw new EngineError(`GitHub returned HTTP ${resp.status}`, { engine: ENGINE_NAME, code: 'BAD_STATUS' });
  }

  const parseStart = Date.now();
  let data;
  try { data = resp.json(); } catch (err) {
    throw new EngineError(`GitHub JSON parse failed: ${err.message}`, { engine: ENGINE_NAME, cause: err });
  }

  const items = (data && data.items) || [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || !it.html_url) continue;
    let title = '';
    let snippet = '';
    if (scope === 'repos') {
      title = `${it.full_name || it.name}`;
      const stars = it.stargazers_count != null ? `${it.stargazers_count}★` : '';
      const lang = it.language ? `${it.language}` : '';
      const desc = it.description || '';
      snippet = [stars, lang, desc].filter(Boolean).join(' · ');
    } else if (scope === 'issues') {
      title = it.title || '';
      const state = it.state ? `[${it.state}]` : '';
      const repo = it.repository_url ? it.repository_url.replace('https://api.github.com/repos/', '') : '';
      snippet = [state, repo, (it.body || '').slice(0, 200).replace(/\s+/g, ' ').trim()].filter(Boolean).join(' · ');
    } else {
      title = it.path || it.name || '';
      snippet = it.repository ? `in ${it.repository.full_name}` : '';
    }

    result.results.push({
      title,
      url: it.html_url,
      snippet,
      engine: ENGINE_NAME,
      rank: i + 1,
      domain: 'github.com',
      contentType: classifyDomain('github.com'),
      publishedAt: it.created_at || it.updated_at || undefined,
    });
  }
  result.parseTimeMs = Date.now() - parseStart;
  result.partial = result.results.length < numResults;

  if (!token) {
    result.errors.push('GITHUB_TOKEN not set — using 10 req/min anonymous rate limit');
  }
  return result;
}

module.exports = {
  name: ENGINE_NAME,
  defaultCategories: ['tech'],
  search,
};
