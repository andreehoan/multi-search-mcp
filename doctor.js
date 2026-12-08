#!/usr/bin/env node
/**
 * Non-invasive health check for multi-search-mcp.
 *
 * Verifies stable surface exists, optional smoke runs cleanly.
 * Mirrors behavioral-engine/doctor.js pattern.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = __dirname;

function print(ok, label, detail = '') {
  const tag = ok ? '[ok]' : '[fail]';
  console.log(`${tag} ${label}${detail ? ` - ${detail}` : ''}`);
}

function check(relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return null;
  return fs.statSync(full);
}

function main() {
  const smoke = process.argv.includes('--smoke');
  let failures = 0;

  const stableFiles = [
    ['index.js', 'public API barrel'],
    ['package.json', 'package metadata'],
    ['CLAUDE.md', 'project context'],
    ['CURRENT_STATE.md', 'current state handoff'],
    ['README.md', 'README'],
    ['smoke.js', 'smoke test'],
    ['src/http/HttpClient.js', 'HttpClient interface'],
    ['src/http/createHttpClient.js', 'HttpClient factory'],
    ['src/http/adapters/UndiciHttpClient.js', 'Undici adapter'],
    ['src/http/adapters/StlsHttpClient.js', 'stls adapter (the only stls coupling point)'],
    ['src/engines/_base.js', 'engine contract'],
    ['src/engines/_index.js', 'engine registry'],
    ['src/search/SearchService.js', 'aggregator'],
    ['src/mcp/server.js', 'MCP server'],
    ['bin/multi-search.js', 'CLI'],
  ];

  console.log('multi-search-mcp doctor');
  console.log(`root: ${ROOT}`);
  console.log('');
  console.log('Stable surface');
  for (const [rel, label] of stableFiles) {
    const stat = check(rel);
    if (!stat) {
      failures++;
      print(false, label, `${rel} missing`);
    } else {
      print(true, label, rel);
    }
  }

  console.log('');
  print(true, 'smoke mode', smoke ? 'enabled' : 'skipped');

  if (smoke) {
    console.log('');
    console.log('Smoke test');
    const result = spawnSync(process.execPath, [path.join(ROOT, 'smoke.js')], {
      cwd: ROOT,
      stdio: 'inherit',
      env: process.env,
    });
    if (result.status !== 0) {
      failures++;
      print(false, 'smoke test', `exit code ${result.status}`);
    } else {
      print(true, 'smoke test');
    }
  }

  console.log('');
  if (failures > 0) {
    console.error(`doctor found ${failures} issue(s)`);
    process.exit(1);
  }
  console.log('doctor checks passed');
}

main();
