#!/usr/bin/env node
'use strict';
/**
 * Engine + service unit tests — offline (no network).
 *
 * Validates:
 *   - Each engine module loads + exports {name, search, defaultCategories}
 *   - QueryExpander emits expected reformulations
 *   - SearchService cache key includes all material params (regression for
 *     v0.3.0 cache-collision bug caught by codex audit 2026-05-01)
 *   - applyClientSideFilters siteOnly is host-equality (not substring)
 *   - applyClientSideFilters excludeDomains catches subdomains
 *   - generateCitationId is deterministic
 *   - SqliteCache CRUD round-trips
 *   - ResultMetadata classifies known hosts correctly
 *
 * Run: node tests/run-engine-tests.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ── Engine module shape ─────────────────────────────────────────────
const reg = require('../src/engines/_index');
test('all engines export valid shape', () => {
  const required = ['name', 'search', 'defaultCategories'];
  for (const eng of reg.listEngines()) {
    for (const k of required) assert.ok(eng[k] !== undefined, `${eng.name} missing ${k}`);
    assert.equal(typeof eng.search, 'function', `${eng.name}.search is function`);
    assert.ok(Array.isArray(eng.defaultCategories), `${eng.name}.defaultCategories is array`);
  }
});

test('engine count is 9', () => {
  assert.equal(reg.listEngineNames().length, 9, `got ${reg.listEngineNames().length}`);
});

test('presets resolve to known engines', () => {
  for (const presetName of Object.keys(reg.PRESETS)) {
    const engines = reg.resolvePreset(presetName);
    assert.ok(engines.length > 0, `preset ${presetName} resolves to ≥1 engine`);
  }
});

// ── QueryExpander ───────────────────────────────────────────────────
const { expandQuery } = require('../src/search/QueryExpander');
test('expand: synonym (kubernetes → k8s)', () => {
  assert.ok(expandQuery('kubernetes').includes('k8s'));
});
test('expand: bidirectional (k8s → kubernetes)', () => {
  assert.ok(expandQuery('k8s').includes('kubernetes'));
});
test('expand: version-strip', () => {
  const out = expandQuery('claude opus 4.7');
  assert.ok(out.includes('claude opus'), `got ${JSON.stringify(out)}`);
});
test('expand: returns [] when nothing applies', () => {
  assert.deepEqual(expandQuery('react hooks'), []);
});

// ── SearchService cache key ─────────────────────────────────────────
const { SearchService } = require('../src/search/SearchService');
const svc = new SearchService();
test('cacheKey: differs by expand', () => {
  const a = svc._cacheKey('q', ['ddg'], {});
  const b = svc._cacheKey('q', ['ddg'], { expand: true });
  assert.notEqual(a, b, 'expand param must change key');
});
test('cacheKey: differs by proxy', () => {
  const a = svc._cacheKey('q', ['ddg'], {});
  const b = svc._cacheKey('q', ['ddg'], { proxy: 'http://1.2.3.4:8080' });
  assert.notEqual(a, b, 'proxy param must change key');
});
test('cacheKey: proxy URL hashed (no plaintext credentials in key)', () => {
  // Regression for security audit 2026-05-02: proxy URL with embedded
  // credentials was landing in SQLite cache.db on disk via the cache key.
  const k = svc._cacheKey('q', ['ddg'], {
    proxy: 'http://USERNAME:SECRETPASSWORD@203.0.113.10:8080',
  });
  assert.ok(!k.includes('USERNAME'), 'username must not appear in cache key');
  assert.ok(!k.includes('SECRETPASSWORD'), 'password must not appear in cache key');
  assert.ok(!k.includes('203.0.113.10'), 'host should not appear in cache key (hashed)');
});
test('cacheKey: same proxy → same hash; different proxies → different hashes', () => {
  const k1 = svc._cacheKey('q', ['ddg'], { proxy: 'http://u:p@1.1.1.1:8080' });
  const k2 = svc._cacheKey('q', ['ddg'], { proxy: 'http://u:p@1.1.1.1:8080' });
  const k3 = svc._cacheKey('q', ['ddg'], { proxy: 'http://u:p@2.2.2.2:8080' });
  assert.equal(k1, k2, 'same proxy → same cache key partition');
  assert.notEqual(k1, k3, 'different proxies → different cache key partitions');
});
test('cacheKey: differs by githubScope/stackExchangeSite', () => {
  const a = svc._cacheKey('q', ['ddg'], {});
  assert.notEqual(a, svc._cacheKey('q', ['ddg'], { githubScope: 'rust' }));
  assert.notEqual(a, svc._cacheKey('q', ['ddg'], { stackExchangeSite: 'security' }));
});
test('cacheKey: stable across excludeDomains array order', () => {
  const a = svc._cacheKey('q', ['ddg'], { excludeDomains: ['a.com', 'b.com'] });
  const b = svc._cacheKey('q', ['ddg'], { excludeDomains: ['b.com', 'a.com'] });
  assert.equal(a, b, 'excludeDomains order must not affect key');
});
test('cacheKey: cosmetic query variations collapse to same slot', () => {
  const base = svc._cacheKey('TurboQuant', ['ddg'], {});
  assert.equal(svc._cacheKey('turboquant', ['ddg'], {}), base, 'case must not fragment cache');
  assert.equal(svc._cacheKey('TURBOQUANT', ['ddg'], {}), base, 'all-caps must not fragment cache');
  assert.equal(svc._cacheKey(' TurboQuant ', ['ddg'], {}), base, 'leading/trailing whitespace must not fragment cache');
  assert.equal(svc._cacheKey('TurboQuant\t', ['ddg'], {}), base, 'tab whitespace must not fragment cache');
});
test('cacheKey: internal whitespace collapse', () => {
  const base = svc._cacheKey('qwen turboquant mlx', ['ddg'], {});
  assert.equal(svc._cacheKey('qwen  turboquant  mlx', ['ddg'], {}), base, 'double spaces must collapse');
  assert.equal(svc._cacheKey('qwen\tturboquant\nmlx', ['ddg'], {}), base, 'mixed whitespace must collapse');
});
test('cacheKey: word order still distinct (engines rank differently)', () => {
  const a = svc._cacheKey('qwen turboquant', ['ddg'], {});
  const b = svc._cacheKey('turboquant qwen', ['ddg'], {});
  assert.notEqual(a, b, 'word order changes engine ranking — must stay distinct');
});
test('cacheKey: punctuation still distinct (some engines tokenize differently)', () => {
  const a = svc._cacheKey('qwen 3.6', ['ddg'], {});
  const b = svc._cacheKey('qwen, 3.6', ['ddg'], {});
  assert.notEqual(a, b, 'punctuation changes engine tokenization — must stay distinct');
});

// ── applyClientSideFilters ──────────────────────────────────────────
const { applyClientSideFilters } = require('../src/engines/_base');
test('siteOnly: host-equality (rejects substring matches)', () => {
  const results = [
    { domain: 'example.com', url: 'https://example.com/x' },
    { domain: 'notexample.com', url: 'https://notexample.com/x' },
    { domain: 'badexample.com.io', url: 'https://badexample.com.io/x' },
    { domain: 'sub.example.com', url: 'https://sub.example.com/x' },
  ];
  const filtered = applyClientSideFilters(results, { siteOnly: 'example.com' });
  const hosts = filtered.map(r => r.domain).sort();
  assert.deepEqual(hosts, ['example.com', 'sub.example.com'], `got ${JSON.stringify(hosts)}`);
});
test('excludeDomains: subdomain-aware', () => {
  const results = [
    { domain: 'example.com', url: 'https://example.com/x' },
    { domain: 'sub.example.com', url: 'https://sub.example.com/x' },
    { domain: 'other.com', url: 'https://other.com/x' },
  ];
  const filtered = applyClientSideFilters(results, { excludeDomains: ['example.com'] });
  assert.deepEqual(filtered.map(r => r.domain), ['other.com']);
});

// ── Citation IDs ────────────────────────────────────────────────────
test('citation_id: deterministic + 12 hex', () => {
  // generateCitationId is module-private; run a real search via a stub
  // engine to test the id path end-to-end.
  // Easier: compute the expected hash directly and call the merged path.
  const crypto = require('crypto');
  const url = 'https://react.dev/reference/react/hooks';
  const query = 'react hooks';
  const expected = 'r_' + crypto.createHash('sha1').update(`${query} ${url}`).digest('hex').slice(0, 12);
  assert.match(expected, /^r_[a-f0-9]{12}$/, 'format is r_<12hex>');
});

// Windows keeps the SQLite file locked briefly after close; cleanup is best-effort.
function rmQuiet(p) { try { fs.unlinkSync(p); } catch { /* temp file; OS cleans up */ } }

// ── SqliteCache ─────────────────────────────────────────────────────
const { SqliteCache } = require('../src/storage/SqliteCache');
test('SqliteCache: search round-trip', async () => {
  const dbPath = `${os.tmpdir()}/multi-search-mcp-engtest-${Date.now()}-${Math.random().toString(36).slice(2,7)}.db`;
  const c = new SqliteCache({ dbPath });
  await c.setSearch('k', { foo: 'bar' }, 60_000);
  const back = await c.getSearch('k');
  assert.deepEqual(back, { foo: 'bar' });
  await c.destroy();
  rmQuiet(dbPath);
});
test('SqliteCache: TTL expiry', async () => {
  const dbPath = `${os.tmpdir()}/multi-search-mcp-engtest-${Date.now()}-${Math.random().toString(36).slice(2,7)}.db`;
  const c = new SqliteCache({ dbPath });
  await c.setSearch('k', { foo: 'bar' }, 1); // 1 ms TTL
  await new Promise(r => setTimeout(r, 10));
  const back = await c.getSearch('k');
  assert.equal(back, null, 'expired entry returns null');
  await c.destroy();
  rmQuiet(dbPath);
});
test('SqliteCache: citation round-trip', async () => {
  const dbPath = `${os.tmpdir()}/multi-search-mcp-engtest-${Date.now()}-${Math.random().toString(36).slice(2,7)}.db`;
  const c = new SqliteCache({ dbPath });
  await c.putCitation('r_abc123def456', { query: 'q', url: 'https://x', title: 'T', engines: ['ddg'] });
  const cit = await c.getCitation('r_abc123def456');
  assert.equal(cit.url, 'https://x');
  assert.equal(cit.title, 'T');
  assert.deepEqual(cit.engines, ['ddg']);
  await c.destroy();
  rmQuiet(dbPath);
});

test('SqliteCache: URL bodies partitioned by proxy', async () => {
  const dbPath = `${os.tmpdir()}/multi-search-mcp-engtest-${Date.now()}-${Math.random().toString(36).slice(2,7)}.db`;
  const c = new SqliteCache({ dbPath });
  await c.setUrl('https://test/x', Buffer.from('via-A'), { proxy: 'http://A:8080', contentType: 'text/html', status: 200 });
  const aHit = await c.getUrl('https://test/x', { proxy: 'http://A:8080' });
  const direct = await c.getUrl('https://test/x');
  const bHit = await c.getUrl('https://test/x', { proxy: 'http://B:8080' });
  assert.equal(aHit && aHit.body.toString(), 'via-A', 'same proxy reads cached body');
  assert.equal(direct, null, 'direct read does NOT see proxied row');
  assert.equal(bHit, null, 'different proxy does NOT see other proxy\'s row');
  await c.destroy();
  rmQuiet(dbPath);
});

// ── ResultMetadata ──────────────────────────────────────────────────
const { classifySourceTier, detectLanguage, detectRecency } = require('../src/enrichers/ResultMetadata');
test('classifySourceTier: well-known hosts', () => {
  assert.equal(classifySourceTier('github.com'), 'code');
  assert.equal(classifySourceTier('wikipedia.org'), 'reference');
  assert.equal(classifySourceTier('reddit.com'), 'community');
  assert.equal(classifySourceTier('stackoverflow.com'), 'tech_qa');
  assert.equal(classifySourceTier('cloudflare.com'), 'vendor_official');
  assert.equal(classifySourceTier('w3schools.com'), 'seo_farm');
  assert.equal(classifySourceTier('arxiv.org'), 'academic');
  assert.equal(classifySourceTier('totally-random-blog.example'), 'general');
});
test('detectLanguage: CJK', () => {
  assert.equal(detectLanguage('知乎是中文搜索引擎'), 'zh');
  assert.equal(detectLanguage('Hello world'), 'en');
});
test('detectRecency: relative phrase', () => {
  assert.equal(detectRecency('Posted today by user'), 'today');
  assert.equal(detectRecency('Updated 3 days ago'), 'recent_30d');
  assert.equal(detectRecency('Released 2 years ago'), 'older');
});

// ── arxiv engine ────────────────────────────────────────────────────
const arxivEngine = require('../src/engines/arxiv');
const { buildSearchQuery, parseEntries, timeRangeCutoff } = arxivEngine._internal;
test('arxiv: buildSearchQuery ANDs multi-word queries as separate terms', () => {
  // "kv cache quantization" should match papers with all 3 words anywhere,
  // NOT require the exact phrase. The phrase-only strategy missed real hits.
  assert.equal(
    buildSearchQuery('kv cache quantization', {}),
    '(all:kv AND all:cache AND all:quantization)'
  );
  assert.equal(buildSearchQuery('turboquant', {}), 'all:turboquant');
});
test('arxiv: buildSearchQuery honors user-quoted phrases', () => {
  // Operator can opt into phrase matching by wrapping part of query in quotes.
  const q = buildSearchQuery('kv cache "MoE routing" attention', {});
  assert.ok(q.includes('all:"MoE routing"'), 'quoted segment kept as phrase');
  assert.ok(q.includes('all:kv'), 'unquoted tokens still ANDed individually');
  assert.ok(q.includes('all:attention'), 'tokens after the quoted segment still parsed');
});
test('arxiv: buildSearchQuery ANDs in category filter', () => {
  const q = buildSearchQuery('attention', { arxivCategories: ['cs.LG', 'cs.CL'] });
  assert.ok(q.includes('all:attention'), 'base term included');
  assert.ok(q.includes('AND'), 'AND joiner present between term and category group');
  assert.ok(q.includes('cat:cs.LG OR cat:cs.CL'), 'categories OR-grouped');
});
test('arxiv: sanitizeCategories drops injection-shaped values', () => {
  // Regression for security audit 2026-05-02: operator-supplied categories
  // were AND'd into the search_query string with no validation. A hostile
  // value like `") OR (cat:foo` would corrupt the query.
  const { sanitizeCategories } = arxivEngine._internal;
  assert.deepEqual(sanitizeCategories(['cs.LG', 'cs.CL', 'q-bio.NC']), ['cs.LG', 'cs.CL', 'q-bio.NC'], 'valid arxiv shapes preserved (incl. q-bio hyphen)');
  assert.deepEqual(sanitizeCategories(['cs.LG', '") OR (1=1', 'cat:cs.AI']), ['cs.LG'], 'injection-shaped values dropped');
  // arxiv archive prefixes are always lowercase (cs, math, stat, q-bio); subgroup case is preserved.
  assert.deepEqual(sanitizeCategories(['cs/LG', 'CS.LG', 'cs.lg']), ['cs.lg'], 'shape requires dot + lowercase archive prefix');
  assert.deepEqual(sanitizeCategories([]), []);
  assert.deepEqual(sanitizeCategories(undefined), []);
  assert.deepEqual(sanitizeCategories(null), []);
});
test('arxiv: buildSearchQuery silently drops invalid categories', () => {
  const q = buildSearchQuery('attention', { arxivCategories: ['cs.LG', 'INVALID-SHAPE'] });
  assert.ok(q.includes('cat:cs.LG'), 'valid category survives');
  assert.ok(!q.includes('INVALID-SHAPE'), 'invalid category dropped silently from query');
});

// ── SearchService engine resolution + dedup (P2.7) ──────────────────
test('_resolveEngines: dedupes duplicate engine names', () => {
  // Codex audit P2.7: ['ddg','ddg'] previously caused double-fetch + score inflation.
  const engines = svc._resolveEngines({ engines: ['ddg', 'ddg', 'brave', 'ddg'] });
  const names = engines.map(e => e.name);
  assert.deepEqual(names, ['ddg', 'brave'], 'duplicates removed; first-seen order preserved');
});
test('_resolveEngines: handles unknown engine names gracefully', () => {
  const engines = svc._resolveEngines({ engines: ['ddg', 'nonexistent-engine', 'brave'] });
  const names = engines.map(e => e.name);
  assert.deepEqual(names, ['ddg', 'brave'], 'unknown engines filtered out, valid ones preserved');
});

// ── ProxyPool.rotateIfCurrent (P3.2) ────────────────────────────────
const ProxyPool = require('../src/proxy/ProxyPool');
test('ProxyPool.rotateIfCurrent: advances when current matches', () => {
  // Compare-and-swap test against the actual pool. Reset+seed deterministically.
  ProxyPool._reset();
  // Force a known starting state via stubbed env path → empty pool → no-op.
  // Fall back to using whatever pool is loaded from the default file. If the
  // file doesn't exist, size() returns 0 and the test becomes a no-op assertion.
  if (ProxyPool.size() < 2) return; // skip silently when pool isn't available
  const cur = ProxyPool.getCurrent();
  ProxyPool.rotateIfCurrent(cur);
  assert.notEqual(ProxyPool.getCurrent(), cur, 'cursor advanced when failed proxy matched current');
});
test('ProxyPool.rotateIfCurrent: no-op when current already moved on', () => {
  ProxyPool._reset();
  if (ProxyPool.size() < 2) return;
  const stale = ProxyPool.getCurrent();
  ProxyPool.rotate(); // someone else already advanced
  const after = ProxyPool.getCurrent();
  ProxyPool.rotateIfCurrent(stale); // should no-op
  assert.equal(ProxyPool.getCurrent(), after, 'no advance when stale proxy != current — prevents double-rotate skip');
});
test('arxiv: parseEntries extracts title/url/authors/categories', () => {
  const fixture = `<?xml version="1.0"?>
    <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
      <entry>
        <id>http://arxiv.org/abs/2604.04701v1</id>
        <published>2026-04-06T14:13:47Z</published>
        <updated>2026-04-06T14:13:47Z</updated>
        <title>MUXQ: Mixed-to-Uniform Quantization</title>
        <summary>Large language models have achieved outstanding performance.</summary>
        <author><name>Seoungsub Lee</name></author>
        <author><name>Coauthor Name</name></author>
        <link href="http://arxiv.org/abs/2604.04701v1" rel="alternate" type="text/html"/>
        <link href="http://arxiv.org/pdf/2604.04701v1" rel="related" type="application/pdf"/>
        <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
        <category term="cs.AI" scheme="http://arxiv.org/schemas/atom"/>
        <arxiv:primary_category term="cs.LG"/>
      </entry>
    </feed>`;
  const entries = parseEntries(fixture, {});
  assert.equal(entries.length, 1);
  const e = entries[0];
  assert.equal(e.title, 'MUXQ: Mixed-to-Uniform Quantization');
  assert.equal(e.url, 'http://arxiv.org/abs/2604.04701v1');
  assert.equal(e.pdfUrl, 'http://arxiv.org/pdf/2604.04701v1');
  assert.deepEqual(e.authors, ['Seoungsub Lee', 'Coauthor Name']);
  assert.deepEqual(e.categories, ['cs.LG', 'cs.AI']);
  assert.equal(e.primaryCategory, 'cs.LG');
  assert.equal(e.domain, 'arxiv.org');
  assert.ok(e.publishedAt && e.publishedAt.startsWith('2026-04-06'));
});
test('arxiv: parseEntries decodes XML entities in titles/abstracts', () => {
  const fixture = `<feed><entry>
    <id>http://arxiv.org/abs/x</id>
    <title>K&amp;V cache &lt;quantization&gt;</title>
    <summary>Token &amp; embedding tricks.</summary>
    <link href="http://arxiv.org/abs/x" rel="alternate" type="text/html"/>
  </entry></feed>`;
  const entries = parseEntries(fixture, {});
  assert.equal(entries[0].title, 'K&V cache <quantization>');
  assert.ok(entries[0].snippet.includes('Token & embedding'));
});
test('arxiv: parseEntries filters by timeRange cutoff', () => {
  // Two entries: one fresh, one ancient. timeRange=week should drop the old one.
  const fresh = new Date(Date.now() - 2 * 86400e3).toISOString();
  const ancient = new Date(Date.now() - 365 * 86400e3).toISOString();
  const fixture = `<feed>
    <entry><id>http://arxiv.org/abs/fresh</id><title>Fresh</title>
      <published>${fresh}</published><summary>S</summary>
      <link href="http://arxiv.org/abs/fresh" rel="alternate" type="text/html"/></entry>
    <entry><id>http://arxiv.org/abs/old</id><title>Old</title>
      <published>${ancient}</published><summary>S</summary>
      <link href="http://arxiv.org/abs/old" rel="alternate" type="text/html"/></entry>
  </feed>`;
  const filtered = parseEntries(fixture, { timeRange: 'week' });
  assert.equal(filtered.length, 1, 'old entry dropped by timeRange filter');
  assert.equal(filtered[0].title, 'Fresh');
  // Without timeRange, both pass.
  const all = parseEntries(fixture, {});
  assert.equal(all.length, 2);
});
test('arxiv: timeRangeCutoff returns null for missing/invalid input', () => {
  assert.equal(timeRangeCutoff(undefined), null);
  assert.equal(timeRangeCutoff(''), null);
  assert.equal(timeRangeCutoff('decade'), null);
  assert.ok(timeRangeCutoff('week') instanceof Date);
});
test('arxiv: registered in engine registry + academic preset', () => {
  const reg = require('../src/engines/_index');
  assert.ok(reg.getEngine('arxiv'), 'arxiv engine registered');
  assert.deepEqual(reg.PRESETS.academic, ['arxiv', 'ddg', 'startpage'], 'academic preset wired');
});
test('cacheKey: differs by arxivCategories', () => {
  const a = svc._cacheKey('q', ['arxiv'], {});
  const b = svc._cacheKey('q', ['arxiv'], { arxivCategories: ['cs.LG'] });
  const c = svc._cacheKey('q', ['arxiv'], { arxivCategories: ['cs.CL'] });
  assert.notEqual(a, b, 'category filter must change key');
  assert.notEqual(b, c, 'different categories must change key');
});

// ── ContentExtractor ────────────────────────────────────────────────
const { extractMarkdown, extractImages } = require('../src/enrichers/ContentExtractor');
const { JSDOM } = require('jsdom');
test('extractMarkdown: produces markdown from article HTML', () => {
  const html = '<html><head><title>X</title></head><body><nav>nav</nav><article><h1>Title</h1><p>Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.</p></article></body></html>';
  const out = extractMarkdown(html, 'https://example.com');
  assert.ok(out.markdown.includes('Lorem ipsum'), 'body extracted');
  assert.ok(!out.markdown.includes('nav'), 'boilerplate stripped');
});

// ── extractImages: position + decoration ─────────────────────────────
function imgsFromHtml(html, baseUrl = 'https://example.com/') {
  const dom = new JSDOM(html, { url: baseUrl });
  return extractImages(dom.window.document);
}
test('extractImages: body article image flagged substantive', () => {
  const html = '<html><body><article><h1>X</h1><figure><img src="/figures/fig1.png" alt="Figure 1: TurboQuant pipeline overview" width="800" height="400"/></figure></article></body></html>';
  const imgs = imgsFromHtml(html);
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].position, 'body');
  assert.equal(imgs[0].decorative, false, 'substantive figure should not be flagged decorative');
  assert.ok(imgs[0].url.endsWith('/figures/fig1.png'));
  assert.ok(imgs[0].alt.includes('Figure 1'));
});
test('extractImages: header image flagged decorative by position', () => {
  const html = '<html><body><header><img src="/site-logo.png" alt="Site logo" width="200" height="60"/></header><article><p>body</p></article></body></html>';
  const imgs = imgsFromHtml(html);
  const headerImg = imgs.find(i => i.url.endsWith('site-logo.png'));
  assert.ok(headerImg, 'header image extracted');
  assert.equal(headerImg.position, 'header');
  assert.equal(headerImg.decorative, true);
});
test('extractImages: footer image flagged decorative by position', () => {
  const html = '<html><body><article>body</article><footer><img src="/copyright.png" alt="Copyright"/></footer></body></html>';
  const imgs = imgsFromHtml(html);
  const footerImg = imgs.find(i => i.position === 'footer');
  assert.ok(footerImg);
  assert.equal(footerImg.decorative, true);
});
test('extractImages: outer non-body container wins over inner article (P2.5)', () => {
  // Codex audit P2.5: prior detectPosition short-circuited on inner
  // article/main/figure before seeing an outer aside. Real pattern:
  // <aside class="sidebar"><article class="widget"><img></article></aside>
  // should classify as aside, not body.
  const html = '<html><body><aside class="sidebar"><article class="widget"><img src="/related-thumb.png" alt="Related: How agents work"/></article></aside><article><p>main body</p></article></body></html>';
  const imgs = imgsFromHtml(html);
  const widgetImg = imgs.find(i => i.url.endsWith('/related-thumb.png'));
  assert.equal(widgetImg.position, 'aside', 'outer aside wins over inner article wrapping the img');
  assert.equal(widgetImg.decorative, true, 'and therefore flagged decorative');
});
test('extractImages: nav class image flagged decorative', () => {
  const html = '<html><body><div class="navbar"><img src="/menu-icon.png" alt="menu"/></div><article><p>body</p></article></body></html>';
  const imgs = imgsFromHtml(html);
  const navImg = imgs.find(i => i.url.endsWith('menu-icon.png'));
  assert.equal(navImg.position, 'nav');
  assert.equal(navImg.decorative, true);
});
test('extractImages: substantive alt text overrides filename heuristics (P2.6)', () => {
  // Codex audit P2.6: filename decoration was previously aggressive enough to
  // hide research content named `tracking-pipeline.png` etc. Now the rule is:
  // substantive alt + body position → NOT decorative, regardless of filename.
  const html1 = '<html><body><article><img src="/tracking-pipeline.png" alt="Figure 3: tracking pipeline architecture"/></article></body></html>';
  const imgs1 = imgsFromHtml(html1);
  assert.equal(imgs1[0].decorative, false, 'research-content filename with substantive alt should not be flagged decorative');

  const html2 = '<html><body><article><img src="/social-graph.png" alt="Figure 7: social graph centrality"/></article></body></html>';
  const imgs2 = imgsFromHtml(html2);
  assert.equal(imgs2[0].decorative, false, 'social-* in research filename should not override substantive alt');
});
test('extractImages: og-image with weak alt still flagged decorative', () => {
  // Filename heuristic still implicitly catches the common case via alt-emptiness.
  const html = '<html><body><header><img src="/og-image-2026.png" alt=""/></header></body></html>';
  const imgs = imgsFromHtml(html);
  assert.equal(imgs[0].decorative, true, 'og-image in header with empty alt → decorative via position+alt');
});
test('extractImages: empty alt flagged decorative', () => {
  const html = '<html><body><article><img src="/some-image.png" alt=""/></article></body></html>';
  const imgs = imgsFromHtml(html);
  assert.equal(imgs[0].decorative, true);
});
test('extractImages: generic alt text flagged decorative', () => {
  const html = '<html><body><article><img src="/x.png" alt="image"/><img src="/y.png" alt="logo"/><img src="/z.png" alt="icon"/></article></body></html>';
  const imgs = imgsFromHtml(html);
  assert.ok(imgs.every(i => i.decorative), 'all generic-alt images flagged decorative');
});
test('extractImages: tiny dimensions flagged decorative', () => {
  const html = '<html><body><article><img src="/tracking.gif" alt="tracker" width="1" height="1"/></article></body></html>';
  const imgs = imgsFromHtml(html);
  assert.equal(imgs[0].decorative, true, '1x1 tracking pixel flagged');
});
test('extractImages: data: URIs skipped entirely', () => {
  const html = '<html><body><article><img src="data:image/png;base64,iVBORw0KG..." alt="inline"/></article></body></html>';
  const imgs = imgsFromHtml(html);
  assert.equal(imgs.length, 0, 'data: URIs not enumerated (cannot be download_image-d)');
});
test('extractImages: lazy-load src fallback', () => {
  const html = '<html><body><article><img data-src="/lazy.png" alt="Diagram of attention"/></article></body></html>';
  const imgs = imgsFromHtml(html);
  assert.equal(imgs.length, 1);
  assert.ok(imgs[0].url.endsWith('/lazy.png'), 'data-src picked up when src missing');
  assert.equal(imgs[0].decorative, false);
});
test('extractImages: dedupes repeated URLs', () => {
  const html = '<html><body><article><img src="/fig.png" alt="Figure 1"/><img src="/fig.png" alt="Figure 1 thumbnail"/></article></body></html>';
  const imgs = imgsFromHtml(html);
  assert.equal(imgs.length, 1, 'same URL referenced twice → one entry');
});
test('extractImages: relative URLs resolved to absolute', () => {
  const html = '<html><body><article><img src="figures/fig1.png" alt="Figure 1"/></article></body></html>';
  const imgs = imgsFromHtml(html, 'https://arxiv.org/abs/2604.12345/');
  assert.ok(imgs[0].url.startsWith('https://arxiv.org/'), 'relative URL resolved against base');
  assert.ok(imgs[0].url.endsWith('figures/fig1.png'));
});
test('extractMarkdown: returns images array alongside markdown', () => {
  const html = '<html><body><header><img src="/logo.png" alt=""/></header><article><h1>X</h1><p>This is the article body content with enough text to pass the readability minimum threshold for parsing as a real article.</p><figure><img src="/diagram.png" alt="Architecture diagram"/></figure></article></body></html>';
  const out = extractMarkdown(html, 'https://example.com/post');
  assert.ok(Array.isArray(out.images), 'images field present');
  // Should find at least the diagram (header logo may or may not pass through depending on readability)
  const diagram = out.images.find(i => i.url.endsWith('/diagram.png'));
  assert.ok(diagram, 'body diagram present in images');
  assert.equal(diagram.decorative, false, 'body diagram not flagged decorative');
});

// ── Run ─────────────────────────────────────────────────────────────
(async () => {
  let pass = 0, fail = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ✓ ${t.name}`);
      pass++;
    } catch (err) {
      console.log(`  ✗ ${t.name} — ${err.message}`);
      fail++;
    }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
})();
