'use strict';
/**
 * ResultMetadata — annotate raw search results with prioritization tags.
 *
 * Adds per-result: source_tier, is_paywalled, language_detected, recency_hint.
 * Lets agents filter/rank without fetching each URL.
 */

// Domain → source_tier classification. Order matters: first match wins.
// Patterns are anchored to host (already normalized — no www., lowercase).
const SOURCE_TIERS = [
  // gov / official standards
  { tier: 'gov',              hostRe: /(?:^|\.)(?:gov|mil|fed)\b|\.gov\.[a-z]+$/ },
  // academic
  { tier: 'academic',         hostRe: /(?:^|\.)(?:edu|ac\.[a-z]+|arxiv\.org|acm\.org|ieee\.org|usenix\.org|sciencedirect\.com|springer\.com|nature\.com|wiley\.com)$/ },
  // vendor/official
  { tier: 'vendor_official',  hostRe: /(?:^|\.)(?:anthropic|openai|google|microsoft|cloudflare|apple|amazon|mozilla|python|nodejs|rust-lang|postgresql|sqlite)\.(?:com|net|org|io|ai)$/ },
  // canonical reference
  { tier: 'reference',        hostRe: /(?:^|\.)(?:wikipedia|wikimedia|developer\.mozilla|w3\.org|whatwg\.org|tools\.ietf\.org|rfc-editor)\.org$/ },
  // code repos / package registries
  { tier: 'code',             hostRe: /(?:^|\.)(?:github|gitlab|bitbucket|sourceforge|codeberg|pkg\.go\.dev|pypi\.org|npmjs\.com|crates\.io|rubygems\.org|mvnrepository|search\.maven|nuget|packagist)\.(?:com|org|io)$/ },
  // technical Q&A
  { tier: 'tech_qa',          hostRe: /(?:^|\.)(?:stackoverflow|stackexchange|serverfault|superuser|askubuntu|unix\.stackexchange|crypto\.stackexchange|security\.stackexchange|reverseengineering\.stackexchange)\.com$/ },
  // community / forums
  { tier: 'community',        hostRe: /(?:^|\.)(?:reddit|news\.ycombinator|lobste\.rs|substack\.com|hackernoon|dev\.to|discord\.com|twitter\.com|x\.com|mastodon|threads\.net|forum\.|discuss\.)/ },
  // tech blogs / publishers
  { tier: 'tech_blog',        hostRe: /(?:^|\.)(?:medium|hackaday|techcrunch|theverge|arstechnica|wired|engadget|gizmodo|hackernews|venturebeat|infoq|zdnet|bleepingcomputer|krebsonsecurity|thehackernews)\.com$/ },
  // SEO farms — boost for downranking, not exclusion (still sometimes useful)
  { tier: 'seo_farm',         hostRe: /(?:^|\.)(?:w3schools|tutorialspoint|geeksforgeeks|javatpoint|programiz|simplilearn|guru99|byjus)\.com$/ },
  // generic blog / unknown — fallback
];

function classifySourceTier(host) {
  if (!host) return 'unknown';
  for (const rule of SOURCE_TIERS) {
    if (rule.hostRe.test(host)) return rule.tier;
  }
  return 'general';
}

// Paywall detection — heuristic on snippet text + known-paywall domains.
const PAYWALL_DOMAINS = new Set([
  'wsj.com', 'ft.com', 'nytimes.com', 'washingtonpost.com', 'bloomberg.com',
  'economist.com', 'newyorker.com', 'theatlantic.com', 'wired.com',
  'businessinsider.com', 'fortune.com', 'forbes.com', 'medium.com',
]);
const PAYWALL_RE = /\b(?:subscribe|subscriber[- ]only|paywall|sign[- ]in to read|premium content|members[- ]only)\b/i;

function detectPaywall(host, snippet) {
  if (PAYWALL_DOMAINS.has(host)) return true;
  if (snippet && PAYWALL_RE.test(snippet)) return true;
  return false;
}

// Language detection from snippet — naive char-class heuristic. Cheap and
// catches the common cases (CJK, Cyrillic, Arabic, Hebrew). For Latin
// alphabets we default to 'en' — could swap in a real detector later.
function detectLanguage(text) {
  if (!text) return undefined;
  const sample = text.slice(0, 200);
  if (/[一-鿿]/.test(sample)) return 'zh';
  if (/[぀-ヿ]/.test(sample)) return 'ja';
  if (/[가-힯]/.test(sample)) return 'ko';
  if (/[Ѐ-ӿ]/.test(sample)) return 'ru';
  if (/[؀-ۿ]/.test(sample)) return 'ar';
  if (/[֐-׿]/.test(sample)) return 'he';
  if (/[฀-๿]/.test(sample)) return 'th';
  if (/[äöüß]/i.test(sample) && /\b(?:der|die|das|und|ist|nicht)\b/i.test(sample)) return 'de';
  if (/[áéíóúñ¿¡]/i.test(sample) && /\b(?:el|la|los|las|que|con|por)\b/i.test(sample)) return 'es';
  if (/[àâçéèêëîïôûùüÿœ]/i.test(sample) && /\b(?:le|la|les|de|et|une|sont)\b/i.test(sample)) return 'fr';
  return 'en';
}

// Recency hint from snippet text + date patterns. Looks for date-shaped
// substrings; falls back to "today/yesterday/X days ago" relative phrases.
const ABS_DATE_RE = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})|([A-Z][a-z]{2,8})\s+(\d{1,2}),?\s+(\d{4})/;
const REL_DATE_RE = /\b(today|yesterday|(\d+)\s*(?:hour|day|week|month|year)s?\s*ago)\b/i;

function detectRecency(snippet) {
  if (!snippet) return undefined;
  const now = new Date();
  const oneDayMs = 86_400_000;

  const rel = REL_DATE_RE.exec(snippet);
  if (rel) {
    const phrase = rel[0].toLowerCase();
    if (phrase.includes('today')) return 'today';
    if (phrase.includes('yesterday')) return 'recent_30d';
    const num = parseInt(rel[2], 10);
    if (phrase.includes('hour')) return 'today';
    if (phrase.includes('day')) return num <= 30 ? 'recent_30d' : 'older';
    if (phrase.includes('week')) return num <= 4 ? 'recent_30d' : 'older';
    if (phrase.includes('month')) return num <= 1 ? 'recent_30d' : 'older';
    if (phrase.includes('year')) return 'older';
  }

  const abs = ABS_DATE_RE.exec(snippet);
  if (abs) {
    let date;
    if (abs[1]) {
      // YYYY-MM-DD or YYYY/MM/DD
      date = new Date(`${abs[1]}-${abs[2].padStart(2, '0')}-${abs[3].padStart(2, '0')}`);
    } else if (abs[4]) {
      date = new Date(`${abs[4]} ${abs[5]}, ${abs[6]}`);
    }
    if (date && !isNaN(date)) {
      const ageDays = (now - date) / oneDayMs;
      if (ageDays < 1) return 'today';
      if (ageDays < 30) return 'recent_30d';
      return 'older';
    }
  }

  return undefined;
}

/**
 * Annotate a single search result with metadata fields.
 * Mutates and returns the input object for chaining.
 */
function annotate(result) {
  if (!result || typeof result !== 'object') return result;
  const host = result.domain || '';
  result.source_tier = classifySourceTier(host);
  result.is_paywalled = detectPaywall(host, result.snippet);
  const lang = detectLanguage((result.title || '') + ' ' + (result.snippet || ''));
  if (lang) result.language_detected = lang;
  const recency = detectRecency(result.snippet);
  if (recency) result.recency_hint = recency;
  return result;
}

function annotateAll(results) {
  if (!Array.isArray(results)) return results;
  for (const r of results) annotate(r);
  return results;
}

module.exports = {
  annotate,
  annotateAll,
  classifySourceTier,
  detectPaywall,
  detectLanguage,
  detectRecency,
};
