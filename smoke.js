#!/usr/bin/env node
/**
 * Deterministic smoke test for multi-search-mcp.
 *
 * Runs DDG via undici (fast, stable, doesn't burn proxies). Asserts:
 *   - engine returns ≥1 result for a known query
 *   - results have valid shape (title, url, snippet, engine, rank, domain)
 *   - URLs are well-formed http(s)
 *   - parser doesn't throw
 *
 * `npm test` runs this. Should complete in under 5 seconds.
 * NOT a test of stls, NOT a test of Google/Bing/Brave (those are integration tests).
 */
'use strict';

const assert = require('assert');
const { UndiciHttpClient } = require('./src/http/adapters/UndiciHttpClient');
const ddg = require('./src/engines/ddg');

async function main() {
  console.log('multi-search-mcp smoke');
  console.log('─'.repeat(50));

  // 1. HttpClient sanity
  const http = new UndiciHttpClient();
  assert.equal(http.backend, 'undici');
  const info = http.info();
  console.log(`http backend: ${info.backend} (undici ${info.undici})`);

  // 2. DDG engine via undici — well-known query
  const t0 = Date.now();
  const result = await ddg.search(http, { query: 'mozilla developer network javascript' }, { numResults: 5 });
  const elapsed = Date.now() - t0;

  console.log(`ddg query: 5 results requested, ${result.results.length} returned in ${elapsed}ms`);
  console.log(`  fetch ${result.fetchTimeMs}ms · parse ${result.parseTimeMs}ms · ${(result.rawResponseSize / 1024).toFixed(1)} KB`);

  if (result.errors.length > 0) {
    console.warn(`  warnings: ${result.errors.join('; ')}`);
  }

  assert.equal(result.engine, 'ddg', 'engine name in result set');
  assert.ok(Array.isArray(result.results), 'results is array');
  assert.ok(result.results.length >= 1, `expected ≥1 result, got ${result.results.length}`);

  // Per-result shape
  const seen = new Set();
  for (const r of result.results) {
    assert.equal(typeof r.title, 'string'); assert.ok(r.title.length > 0, 'title non-empty');
    assert.equal(typeof r.url, 'string');   assert.ok(/^https?:\/\//.test(r.url), `valid http(s) url: ${r.url}`);
    assert.equal(typeof r.snippet, 'string');
    assert.equal(r.engine, 'ddg');
    assert.equal(typeof r.rank, 'number');  assert.ok(r.rank >= 1);
    assert.equal(typeof r.domain, 'string');
    assert.ok(!seen.has(r.url), `unique result urls (${r.url})`);
    seen.add(r.url);
  }

  // 3. Internal helpers
  const { unwrapDdgRedirect, stripTags } = ddg._internal;
  assert.equal(unwrapDdgRedirect('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F&rut=x'), 'https://example.com/');
  assert.equal(unwrapDdgRedirect('https://example.com/foo'), 'https://example.com/foo');
  assert.equal(stripTags('<b>hi</b> &amp; bye'), 'hi & bye');

  console.log('─'.repeat(50));
  console.log(`PASS — ${result.results.length} results, total ${Date.now() - t0}ms`);
}

main().catch(err => {
  console.error('FAIL:', err.message);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
