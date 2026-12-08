#!/usr/bin/env node
'use strict';
/**
 * multi-search-mcp CLI — debug + manual research entry point.
 *
 * Examples:
 *   multi-search "rust async runtime comparison"
 *   multi-search "sqlite wal mode" --preset tech
 *   multi-search "react server components" --preset tech --json
 *   multi-search "stackoverflow async generator" --engines stackoverflow,github -n 5
 *   multi-search --list-engines
 *   multi-search --info
 */

const { SearchService } = require('../src/search/SearchService');
const { createHttpClient } = require('../src/http/createHttpClient');
const registry = require('../src/engines/_index');

function parseArgs(argv) {
  const args = { _: [], options: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.options.json = true;
    else if (a === '--verbose' || a === '-v') args.options.verbose = true;
    else if (a === '--no-cache') args.options.skipCache = true;
    else if (a === '--list-engines') args.options.listEngines = true;
    else if (a === '--info') args.options.info = true;
    else if (a === '--help' || a === '-h') args.options.help = true;
    else if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args.options[key] = true;
      } else {
        args.options[key] = next;
        i++;
      }
    } else if (a === '-n') {
      args.options.n = parseInt(argv[++i], 10);
    } else {
      args._.push(a);
    }
  }
  return args;
}

function help() {
  console.log(`multi-search-mcp — multi-engine web search CLI

USAGE
  multi-search "QUERY" [options]
  multi-search --list-engines
  multi-search --info

OPTIONS
  --preset <name>       general | tech | quick | knowledge | academic
  --engines a,b,c       Explicit engine list (overrides preset)
  -n NUM                Max merged results (default 10)
  --site-only DOMAIN    Restrict to a single site (best-effort)
  --exclude-domains a,b Exclude domains
  --time-range RANGE    day | week | month | year
  --backend STR         stls | undici (default: env SENTINEL_HTTP_BACKEND or auto)
  --json                Output full JSON
  --no-cache            Bypass cache
  --verbose, -v
  --help, -h

ENGINES
  ${registry.listEngineNames().join(', ')}

PRESETS
  ${Object.entries(registry.PRESETS).map(([k, v]) => `${k}: ${v.join('+')}`).join('\n  ')}
`);
}

async function main() {
  const { _: positional, options } = parseArgs(process.argv.slice(2));

  if (options.help) { help(); return; }

  const httpClient = createHttpClient({ backend: options.backend });

  if (options.info) {
    console.log(JSON.stringify(httpClient.info(), null, 2));
    return;
  }
  if (options.listEngines) {
    const engines = registry.listEngines().map(e => ({ name: e.name, defaultCategories: e.defaultCategories }));
    console.log(JSON.stringify({ engines, presets: registry.PRESETS, http: httpClient.info() }, null, 2));
    return;
  }

  if (positional.length === 0) { help(); process.exit(1); }
  const query = positional.join(' ');

  const svc = new SearchService({ httpClient });
  const r = await svc.search(query, {
    numResults: options.n || 10,
    preset: options.preset,
    engines: options.engines ? String(options.engines).split(',').map(s => s.trim()).filter(Boolean) : undefined,
    siteOnly: options['site-only'],
    excludeDomains: options['exclude-domains'] ? String(options['exclude-domains']).split(',') : undefined,
    timeRange: options['time-range'],
    skipCache: options.skipCache,
  });

  if (options.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  // Pretty-print
  console.log(`\nQuery: ${r.query}`);
  console.log(`Backend: ${httpClient.backend} | engines ${r.successfulEngines}/${r.totalEngines} | ${r.totalTimeMs}ms${r.cached ? ' (cached)' : ''}`);
  console.log(`─`.repeat(72));
  for (const hit of r.results) {
    console.log(`${hit.rank.toString().padStart(2)}. [${hit.engines.join(',')}] ${hit.title}`);
    console.log(`    ${hit.url}`);
    if (hit.snippet) console.log(`    ${hit.snippet.slice(0, 180)}${hit.snippet.length > 180 ? '…' : ''}`);
    console.log('');
  }

  if (options.verbose) {
    console.log(`Engine stats:`);
    for (const [name, stats] of Object.entries(r.engineStats)) {
      console.log(`  ${name.padEnd(20)} results=${stats.results_count} fetch=${stats.fetchTimeMs}ms parse=${stats.parseTimeMs}ms${stats.errors.length ? ' errors=' + stats.errors.join(';') : ''}`);
    }
  }
}

main().catch(err => {
  console.error('Error:', err.message);
  if (process.env.SENTINEL_SEARCH_DEBUG && err.stack) console.error(err.stack);
  process.exit(1);
});
