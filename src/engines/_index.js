'use strict';
/**
 * Engine registry — single discovery point.
 * Add a new engine: drop file in src/engines/, register here.
 */

const ENGINES = new Map();

function register(engine) {
  if (!engine || !engine.name) throw new Error('Engine must have a `name` property');
  if (typeof engine.search !== 'function') throw new Error(`Engine ${engine.name} missing search()`);
  ENGINES.set(engine.name, engine);
}

// Phase 1 — primary HTML engines
register(require('./google'));   // degraded (JS-required interstitial); kept for explicit opt-in
register(require('./ddg'));
register(require('./brave'));
register(require('./bing'));

// Phase 2 — secondary HTML / JSON-API engines
register(require('./wikipedia'));
register(require('./stackoverflow')); // requires STACK_EXCHANGE_KEY env (else 403)
register(require('./github'));        // anonymous 10 req/min; set GITHUB_TOKEN for 30
register(require('./startpage'));     // relays Google's index — primary Google substitute

// Phase 4 — Academic / structured-data engines
register(require('./arxiv'));         // direct API; cs/physics/math preprints; supports arxivCategories filter

// REMOVED 2026-05-01:
//   - mojeek: small independent index, weak coverage on developer topics;
//     adds little to merged results vs ddg+brave+startpage. Re-add if a
//     privacy-only preset is ever wanted.

function getEngine(name) {
  return ENGINES.get(name);
}

function listEngines() {
  return [...ENGINES.values()];
}

function listEngineNames() {
  return [...ENGINES.keys()];
}

function enginesByCategory(category) {
  return [...ENGINES.values()].filter(e => Array.isArray(e.defaultCategories) && e.defaultCategories.includes(category));
}

// PRESET RATIONALE — Google substitution
// ---------------------------------------
// `google` is intentionally NOT in default presets. As of 2024, Google serves
// a JavaScript-only SPA shell to all non-browser HTTP clients (verified
// 2026-05-01 with stls Chrome 145 cronet + cookie warmup — still got the
// `enablejs` interstitial). The actual results are rendered by JS that loads
// asynchronously. Workarounds tested and rejected:
//   - Blink VM loadHTML(): innerHTML by spec doesn't execute <script> tags
//   - Cookie warmup (homepage GET → search): cookies persist but Google still
//     returns the JS shell
//   - basic-HTML mode (gbv=1): same JS shell
// `startpage` is the substitute — it relays Google's index server-side and
// returns clean HTML with title+snippet+url. Two-step session flow.
// `google` engine is kept registered for explicit opt-in (returns empty +
// graceful error) and as a sentinel for future Google-policy changes.
const PRESETS = {
  // Generic web search
  general: ['startpage', 'ddg', 'brave'],
  // Technical / developer queries
  tech: ['startpage', 'ddg', 'stackoverflow', 'github'],
  // Fast single-source for quick lookups
  quick: ['ddg'],
  // Knowledge-only (encyclopedic)
  knowledge: ['wikipedia', 'ddg'],
  // Academic — preprints + general web hits for context.
  // ddg is included for sites like blog discussions / project pages /
  // implementation repos that explain the papers (arxiv alone returns only
  // the formal academic side; the surrounding ecosystem context lives on web).
  academic: ['arxiv', 'ddg', 'startpage'],
};

function resolvePreset(name) {
  const list = PRESETS[name];
  if (!list) return null;
  return list.map(n => getEngine(n)).filter(Boolean);
}

module.exports = {
  register,
  getEngine,
  listEngines,
  listEngineNames,
  enginesByCategory,
  resolvePreset,
  PRESETS,
};
