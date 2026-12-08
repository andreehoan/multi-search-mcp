'use strict';
/**
 * Sentinel Search — public API barrel.
 *
 * Programmatic usage (in addition to the MCP server entry):
 *
 *   const { SearchService, createHttpClient } = require('multi-search-mcp');
 *   const svc = new SearchService();
 *   const r = await svc.search('how does HTTP/2 prioritization work', { preset: 'tech' });
 *   for (const hit of r.results) console.log(hit.url, hit.engines, hit.score);
 *
 * For one-off scripts the module also exposes a default service singleton:
 *
 *   const search = require('multi-search-mcp').defaultSearch;
 *   const r = await search('query');
 */

const { SearchService } = require('./src/search/SearchService');
const { createHttpClient } = require('./src/http/createHttpClient');
const registry = require('./src/engines/_index');

let _defaultService;
function getDefaultService() {
  if (!_defaultService) _defaultService = new SearchService();
  return _defaultService;
}
async function defaultSearch(queryStr, opts) {
  return getDefaultService().search(queryStr, opts);
}

module.exports = {
  SearchService,
  createHttpClient,
  registry,
  defaultSearch,
  getDefaultService,
  // re-exports for convenience
  PRESETS: registry.PRESETS,
  listEngineNames: registry.listEngineNames,
};
