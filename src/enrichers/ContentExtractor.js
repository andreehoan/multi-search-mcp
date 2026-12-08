'use strict';
/**
 * ContentExtractor — turn raw HTML into LLM-friendly markdown.
 *
 * Pipeline: raw HTML → jsdom DOM → @mozilla/readability (article extraction)
 *           → turndown (HTML→Markdown). Falls back to title+text-only when
 *           readability can't find an article (homepages, search results, etc.)
 *
 * Typical reduction: ~50 KB raw HTML → ~5 KB markdown for an article.
 */

const { Readability, isProbablyReaderable } = require('@mozilla/readability');
const TurndownService = require('turndown');
const { JSDOM } = require('jsdom');

// Cache the turndown instance — config is global.
let _turndown;
function getTurndown() {
  if (_turndown) return _turndown;
  _turndown = new TurndownService({
    headingStyle: 'atx',           // # H1, ## H2, etc. (LLM-friendly)
    codeBlockStyle: 'fenced',      // ```lang\n...\n```
    bulletListMarker: '-',
    emDelimiter: '_',
    strongDelimiter: '**',
    linkStyle: 'inlined',
  });
  // Strip elements that add noise without information value.
  _turndown.remove(['script', 'style', 'iframe', 'noscript', 'form', 'svg']);
  // Drop common boilerplate by class/id pattern.
  _turndown.addRule('drop-boilerplate', {
    filter: (node) => {
      const c = (node.getAttribute('class') || '') + ' ' + (node.getAttribute('id') || '');
      return /\b(nav|navigation|menu|sidebar|footer|header|cookie|banner|popup|modal|advert|promo|share|social|comments|related-articles|skip-link)\b/i.test(c);
    },
    replacement: () => '',
  });
  return _turndown;
}

// Generic alt-text values that contribute zero semantic information.
// "Figure 1" / "Figure 2: ..." DO carry information so they're NOT in this list.
const GENERIC_ALT_RE = /^(image|photo|picture|logo|icon|avatar|banner|hero|graphic|img|untitled)$/i;

// Container tags + class/id patterns that put an image in non-content position.
const NONBODY_TAGS = new Set(['HEADER', 'FOOTER', 'NAV', 'ASIDE']);
const HEADER_CLASS_RE = /\b(header|masthead|topbar|page-top|site-top)\b/i;
const FOOTER_CLASS_RE = /\b(footer|copyright|page-bottom|site-bottom)\b/i;
const NAV_CLASS_RE    = /\b(nav|navigation|menu|navbar|breadcrumb|tabs)\b/i;
const ASIDE_CLASS_RE  = /\b(sidebar|aside|widget|related|callout|sticky)\b/i;

// Walk up ancestors to determine whether an image lives in semantic body content
// or in chrome (header/footer/nav/sidebar). Non-body containers WIN over inner
// article/main/figure: codex audit P2.5 caught the prior short-circuit
// misclassifying `<aside><article class="widget"><img></article></aside>` as
// body. Real sidebar widgets nest article-shaped content all the time. Strategy:
// remember the innermost body indicator we see, but keep walking — if a non-body
// container appears farther up, it wins.
function detectPosition(img) {
  let node = img.parentElement;
  while (node && node.tagName !== 'BODY' && node.tagName !== 'HTML') {
    // Non-body container wins — keep walking past inner article/main/figure.
    // <article>/<main>/<figure> are body indicators but DON'T short-circuit:
    // a sidebar like `<aside><article class="widget"><img></article></aside>`
    // must still classify as 'aside', not 'body' (codex audit P2.5).
    if (NONBODY_TAGS.has(node.tagName)) {
      return node.tagName.toLowerCase();
    }
    const classId = ((node.getAttribute && node.getAttribute('class')) || '') + ' ' +
                    ((node.getAttribute && node.getAttribute('id')) || '');
    if (classId.trim()) {
      if (HEADER_CLASS_RE.test(classId)) return 'header';
      if (FOOTER_CLASS_RE.test(classId)) return 'footer';
      if (NAV_CLASS_RE.test(classId)) return 'nav';
      if (ASIDE_CLASS_RE.test(classId)) return 'aside';
    }
    node = node.parentElement;
  }
  // No non-body container hit on the way up to <body> → body-positioned.
  return 'body';
}

// Decorative = "agent should default-skip; not worth a vision-token Read()".
// Operator can still call download_image explicitly if the heuristic is wrong.
//
// Codex audit P2.6 caught that filename decoration was too aggressive on its
// own: research content like `tracking-pipeline.png`, `pixel-reconstruction.png`,
// or `social-graph.png` with substantive alt text was being hidden because the
// filename matched a decoration token. Fix: filename decoration only fires when
// alt is ALSO weak (empty/generic) OR position is non-body. Substantive alt
// text overrides filename heuristics — the alt is the strongest signal of intent.
function isDecorative(img, alt, url, position) {
  // Position: header/footer/nav/aside images are almost always decoration.
  if (position !== 'body') return true;

  // Generic or empty alt text → not informational.
  const altTrimmed = (alt || '').trim();
  const altIsWeak = !altTrimmed || GENERIC_ALT_RE.test(altTrimmed);
  if (altIsWeak) return true;

  // Explicit small dimensions = icon or tracking pixel — fires regardless of
  // alt because a 1x1 isn't a research figure no matter what the author wrote.
  const w = parseInt((img.getAttribute && img.getAttribute('width')) || '0', 10);
  const h = parseInt((img.getAttribute && img.getAttribute('height')) || '0', 10);
  if (w > 0 && w < 50) return true;
  if (h > 0 && h < 50) return true;

  // Filename heuristic intentionally NOT applied here. Author wrote substantive
  // alt text AND placed the image in body content — two strong signals of
  // intent. Filename patterns like `og-image-2026.png` or `tracking-pipeline.png`
  // would be misleading in that context (research papers regularly name figures
  // `tracking-pipeline.png` for their actual subject matter).
  return false;
}

/**
 * Walk the DOM and return a structured list of every <img> with classification.
 * Useful for the agent layer to decide which images are worth `download_image`-ing
 * (for Claude vision via the Read tool).
 *
 * @param {Document} document - jsdom document
 * @returns {Array<{url:string, alt:string, position:string, decorative:boolean}>}
 */
function extractImages(document) {
  if (!document || !document.querySelectorAll) return [];
  const imgs = document.querySelectorAll('img');
  const out = [];
  const seen = new Set();
  for (const img of imgs) {
    // `img.src` (IDL attribute) returns the resolved absolute URL via jsdom's
    // base resolution; `getAttribute('src')` returns the raw value. We want
    // resolved. Fall back to lazy-load attributes for sites that defer src.
    let url = img.src || '';
    if (!url || url === 'about:blank') {
      url = img.getAttribute('data-src') || img.getAttribute('data-original')
         || img.getAttribute('data-lazy-src') || img.getAttribute('srcset')?.split(',')[0]?.trim().split(' ')[0]
         || '';
    }
    if (!url) continue;
    // Skip data: URIs — inline icons / tracking pixels, can't `download_image` them anyway.
    if (url.startsWith('data:')) continue;
    // Dedupe — same URL referenced multiple times (lightbox + thumbnail, etc.).
    if (seen.has(url)) continue;
    seen.add(url);

    const alt = ((img.getAttribute && img.getAttribute('alt')) || '').trim();
    const position = detectPosition(img);
    const decorative = isDecorative(img, alt, url, position);
    out.push({ url, alt, position, decorative });
  }
  return out;
}

/**
 * Extract main article content from HTML and convert to markdown.
 *
 * @param {string} html
 * @param {string} url - used by readability for resolving relative links
 * @param {object} [opts]
 * @param {number} [opts.maxChars=20000] - cap output length
 * @returns {object} { markdown, title, byline, excerpt, length, extracted, images, fallbackReason? }
 */
function extractMarkdown(html, url, opts = {}) {
  const maxChars = opts.maxChars || 20000;
  if (!html || typeof html !== 'string') {
    return { markdown: '', title: '', byline: '', excerpt: '', length: 0, truncated: false, extracted: false, images: [], fallbackReason: 'empty_html' };
  }

  let dom;
  try {
    dom = new JSDOM(html, { url: url || 'about:blank' });
  } catch (err) {
    return { markdown: '', title: '', byline: '', excerpt: '', length: 0, truncated: false, extracted: false, images: [], fallbackReason: `jsdom_parse:${err.message}` };
  }

  const document = dom.window.document;
  const td = getTurndown();

  // Extract images from the ORIGINAL document (before Readability mutates it).
  // Position detection works against the full page structure — header/footer/nav
  // images get correctly classified, body images survive into the result.
  const images = extractImages(document);

  // Try readability first — best for article-like pages (blog posts, news,
  // docs, vendor writeups). Skip the readerable check; some valid articles
  // (RE writeups, dense forum-archive pages) trip the heuristic and we'd
  // rather try and fall back than skip.
  let articleHtml = '';
  let title = '';
  let byline = '';
  let excerpt = '';
  let extracted = false;
  let fallbackReason;

  try {
    const reader = new Readability(document, { charThreshold: 200 });
    const article = reader.parse();
    if (article && article.content) {
      articleHtml = article.content;
      title = article.title || '';
      byline = article.byline || '';
      excerpt = article.excerpt || '';
      extracted = true;
    } else {
      fallbackReason = 'readability_returned_null';
    }
  } catch (err) {
    fallbackReason = `readability_threw:${err.message}`;
  }

  // Fallback: when readability fails, take <body> and let turndown strip
  // noise via the boilerplate-drop rule. Less precise but still useful.
  if (!articleHtml) {
    // Re-parse via JSDOM for a fresh document, since Readability mutates it.
    try {
      const dom2 = new JSDOM(html, { url: url || 'about:blank' });
      title = dom2.window.document.title || '';
      const body = dom2.window.document.body;
      if (body) articleHtml = body.innerHTML;
    } catch (_e) { /* */ }
  }

  let markdown;
  try {
    markdown = td.turndown(articleHtml || '');
  } catch (err) {
    // Preserve the images array even on turndown failure — image enumeration
    // already succeeded against the original DOM, and the agent layer may
    // still want to download_image those URLs even if the markdown extract
    // bombed. Consistent return shape across all exit paths.
    return { markdown: '', title, byline, excerpt, length: 0, truncated: false, extracted: false, images, fallbackReason: `turndown_threw:${err.message}` };
  }

  // Collapse runs of blank lines (turndown sometimes emits 4+ newlines).
  markdown = markdown.replace(/\n{3,}/g, '\n\n').trim();

  const truncated = markdown.length > maxChars;
  if (truncated) markdown = markdown.slice(0, maxChars) + '\n\n[…truncated]';

  return {
    markdown,
    title: title.trim(),
    byline: byline.trim(),
    excerpt: excerpt.trim(),
    length: markdown.length,
    truncated,
    extracted,
    images,
    fallbackReason,
  };
}

/**
 * Quick predicate: would the readability extractor be likely to succeed?
 * Cheap heuristic for choosing format='markdown' vs format='raw' default.
 */
function isExtractable(html) {
  if (!html || html.length < 500) return false;
  try {
    const dom = new JSDOM(html);
    return isProbablyReaderable(dom.window.document, { minContentLength: 200 });
  } catch { return false; }
}

module.exports = {
  extractMarkdown,
  isExtractable,
  extractImages,
  // Exported for tests
  _internal: { detectPosition, isDecorative },
};
