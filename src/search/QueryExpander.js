'use strict';
/**
 * QueryExpander — generate 1-2 reformulations of the original query so we
 * issue multiple parallel searches and merge results.
 *
 * Pure heuristic — no LLM required. Targeted at product/tech/version-style
 * queries where the original phrasing doesn't fully overlap with how docs,
 * blogs, and community refer to the same thing.
 *
 * Strategies:
 *   - Synonyms             ("kubernetes" → "k8s")
 *   - Acronym expansion    ("k8s" → "kubernetes")
 *   - Version-stripping    ("claude opus 4.7" → "claude opus")
 *   - Product-to-full-name ("turnstile" → "cloudflare turnstile")
 *
 * Returns 1-3 alternate query strings (excluding the original).
 */

const VENDOR_SYNONYMS = [
  ['kubernetes', 'k8s'],
  ['javascript', 'js'],
  ['typescript', 'ts'],
  ['postgresql', 'postgres'],
  ['cloudflare', 'cf'],
  ['recaptcha', 'google captcha'],
  ['turnstile', 'cloudflare turnstile'],
  ['large language model', 'llm'],
];

// Synonym pairs are bidirectional — build a lookup map both directions.
const SYN_MAP = new Map();
for (const [a, b] of VENDOR_SYNONYMS) {
  if (!SYN_MAP.has(a)) SYN_MAP.set(a, new Set());
  SYN_MAP.get(a).add(b);
  if (!SYN_MAP.has(b)) SYN_MAP.set(b, new Set());
  SYN_MAP.get(b).add(a);
}

// Common tech version pattern (semver-ish): match "X.Y" or "X.Y.Z" suffix.
const VERSION_RE = /\s+v?\d+(?:\.\d+){1,2}\s*$/i;

/**
 * Generate alternate phrasings of a query.
 * @param {string} query
 * @param {object} [opts]
 * @param {number} [opts.maxExpansions=3]
 * @returns {string[]}
 */
function expandQuery(query, opts = {}) {
  const maxExp = opts.maxExpansions || 3;
  if (!query) return [];
  const original = query.trim();
  if (!original) return [];
  const tokensLower = original.toLowerCase().split(/\s+/);
  const seen = new Set([original.toLowerCase()]);
  const out = [];

  // Strategy 1: vendor synonym substitution (single-word match within query)
  for (let i = 0; i < tokensLower.length && out.length < maxExp; i++) {
    const t = tokensLower[i];
    if (!SYN_MAP.has(t)) continue;
    for (const syn of SYN_MAP.get(t)) {
      const newTokens = [...tokensLower];
      newTokens[i] = syn;
      const candidate = newTokens.join(' ');
      if (!seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
        if (out.length >= maxExp) break;
      }
    }
  }

  // Strategy 1b: multi-word phrase substitution (e.g. "arkose labs" → "arkose")
  for (const [a, b] of VENDOR_SYNONYMS) {
    if (out.length >= maxExp) break;
    if (tokensLower.length === 1) continue;
    const lc = tokensLower.join(' ');
    if (lc.includes(a)) {
      const candidate = lc.replace(a, b).replace(/\s+/g, ' ').trim();
      if (!seen.has(candidate)) { seen.add(candidate); out.push(candidate); }
    } else if (lc.includes(b)) {
      const candidate = lc.replace(b, a).replace(/\s+/g, ' ').trim();
      if (!seen.has(candidate)) { seen.add(candidate); out.push(candidate); }
    }
  }

  // Strategy 2: version-strip — broaden a version-pinned query.
  if (out.length < maxExp && VERSION_RE.test(original)) {
    const stripped = original.replace(VERSION_RE, '').trim();
    if (stripped && !seen.has(stripped.toLowerCase())) {
      seen.add(stripped.toLowerCase());
      out.push(stripped);
    }
  }

  // Strategy 3: append "release notes" / "changelog" for product-version
  // queries (heuristic: 2-3 tokens + version number).
  if (out.length < maxExp && VERSION_RE.test(original) && tokensLower.length <= 4) {
    const candidate = original.replace(VERSION_RE, '') + ' changelog';
    const lc = candidate.toLowerCase();
    if (!seen.has(lc)) { seen.add(lc); out.push(candidate); }
  }

  return out.slice(0, maxExp);
}

module.exports = { expandQuery };
