# multi-search-mcp

A web search server for AI agents. It queries several search engines in parallel, merges and ranks the results, turns web pages into clean markdown, and caches everything in SQLite. It speaks the Model Context Protocol (MCP), so Claude Code and other MCP clients can call it as a tool.

I built it to replace a self-hosted SearXNG instance that needed Docker and about 2 GB of always-on memory. This server idles at roughly 75 MB and needs no infrastructure.

## How it was built

I directed the work with AI coding agents (Claude Code) and did not hand-write the code. My part was the specification, the architecture rules, the test plan and the review. Every change had to pass the test suite, and a second model (OpenAI Codex) audited the code. The comments marked `Codex audit P1.x/P2.x/P3.x` are the bugs that review found, each fixed with a regression test.

## Quick start

Requires Node.js 22 or later.

```bash
npm install
npm run test:all                       # smoke + 58 unit tests + MCP protocol test
node bin/multi-search.js "your query"  # CLI
node src/mcp/server.js                 # MCP server over stdio
```

Add it to an MCP client, for example Claude Code's `.mcp.json`:

```json
{ "mcpServers": { "search": { "command": "node", "args": ["/path/to/multi-search-mcp/src/mcp/server.js"] } } }
```

## Tools

| Tool | What it does |
|---|---|
| `search` | Web search across a preset or a chosen set of engines. Filters: `site_only`, `exclude_domains`, `time_range`, `language`, `region`, `expand`, `proxy`, `arxiv_categories` |
| `search_tech` | Developer preset: Startpage, DuckDuckGo, Stack Overflow and GitHub |
| `search_and_extract` | Searches, then returns the top N pages as markdown in the same call (default 3, max 10) |
| `get_content` | One URL to markdown (Readability + Turndown, roughly 10x fewer tokens than raw HTML), or raw HTML |
| `get_extracted` | Fetches and extracts a result by its `citation_id`. Citations are kept for 7 days |
| `download_image` | Saves a remote image locally so a vision-capable agent can read it. Checks content type and size |
| `list_engines` | Engines, presets, cache statistics and server version |

**Presets:** `general` (Startpage, DuckDuckGo, Brave), `tech`, `quick` (DuckDuckGo only), `knowledge` (Wikipedia, DuckDuckGo), `academic` (arXiv, DuckDuckGo, Startpage).

## What each result carries

Every result has a stable `citation_id`, the list of engines that returned it, and a merged score (the sum of 1/rank across engines, so agreement between engines ranks higher). It is also labelled with:

- `source_tier`: government, academic, official vendor docs, reference, code, Q&A, community, blog, SEO farm or general
- `is_paywalled`, `language_detected` and `recency_hint`

arXiv results add authors, categories and a PDF link. Page extracts list the meaningful images on the page and filter out logos, banners, navigation icons and tracking pixels.

When half or more of the engines fail, the response says so (`degraded: true`), names the reason for each engine, and suggests a fix, so the agent doesn't mistake a partial result for a complete one.

## Engines

| Engine | Notes |
|---|---|
| DuckDuckGo, Brave, Wikipedia | Work out of the box |
| Startpage | Serves Google's index. Uses a two-step session flow and keeps sessions warm for 30 minutes |
| Bing | Can use a US proxy to avoid region-localized results |
| Stack Overflow | Needs a free `STACK_EXCHANGE_KEY` |
| GitHub | Anonymous at 10 requests/min; `GITHUB_TOKEN` raises it to 30 |
| arXiv | Direct API with category filters and structured metadata |
| Google | Registered but off by default: Google now serves a JavaScript-only page to HTTP clients. Startpage is the substitute |

## Design

- **Layered, with enforced boundaries.** Engines talk only to an `HttpClient` interface and never to a specific HTTP library. An ESLint rule enforces this, so swapping the network backend is a one-file change.
- **Two HTTP backends.** It uses undici unless the optional browser-grade TLS client (`sentinel-tls`, not published) is installed, which helps with engines that block plain HTTP clients.
- **Two-tier cache.** Memory first, then SQLite (`~/.cache/multi-search-mcp/cache.db`), then a live fetch. Search results live for 1 hour and page bodies for 6 hours. The response says which layer answered.
- **Credentials stay out of the cache.** Proxy URLs are hashed before they're used as cache keys, so a password is never written to disk.
- **Query expansion.** An optional heuristic adds one or two rephrasings (synonyms, acronyms, version-stripped names) and merges the results.

## Configuration

| Variable | Purpose |
|---|---|
| `STACK_EXCHANGE_KEY` | Enables the Stack Overflow engine |
| `GITHUB_TOKEN` | Raises the GitHub rate limit. Placeholder values are detected and ignored |
| `SENTINEL_HTTP_BACKEND` | `undici`, `stls` or `auto` (default) |
| `SENTINEL_SEARCH_DB` | Overrides the SQLite cache path |
| `SENTINEL_SEARCH_PROXY_POOL_PATH` | Optional proxy list; see `data/isp-proxies.txt.example` |
| `SENTINEL_SEARCH_DEBUG=1` | Logs backend fallback decisions to stderr |

## Tests

- `npm run test:smoke`: one live DuckDuckGo query
- `npm run test:engines`: 58 offline unit tests for parsers, cache keys, filters, citations, metadata and extraction
- `npm run test:mcp`: starts the server and checks the MCP handshake, tool list and a tool call

CI runs lint, the unit tests and the MCP test on Node 22 and 24. The live smoke test also runs there but can't fail the build, because DuckDuckGo often challenges cloud CI addresses.

## License

MIT
