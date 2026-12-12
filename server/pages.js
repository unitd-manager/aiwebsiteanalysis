// Pure HTML/text helpers for the daily page scan (no network, easy to test).

const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));

export function pageText(html) {
  return decode(String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h\d|\/section|\/tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

export function pageTitle(html) {
  return decode(String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim();
}

// All http(s) links on the page, resolved and without #fragments.
export function extractLinks(html, baseUrl) {
  const out = new Set();
  // Images are checked separately (extractImages), so they get their own "missing image" issue.
  for (const m of String(html).matchAll(/<(?:a|link|script|iframe)\b[^>]*?\s(?:href|src)\s*=\s*["']([^"'#][^"']*)["']/gi)) {
    if (/<link\b/i.test(m[0]) && /rel\s*=\s*["'][^"']*(icon|image_src)/i.test(m[0])) continue;
    const raw = decode(m[1].trim());
    if (/^(mailto|tel|javascript|data|whatsapp|sms):/i.test(raw)) continue;
    try {
      const u = new URL(raw, baseUrl);
      if (!/^https?:$/.test(u.protocol)) continue;
      u.hash = '';
      out.add(u.toString());
    } catch { /* ignore malformed */ }
  }
  return [...out];
}

const textOf = (html) => decode(String(html).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const AREAS = { header: 'the header', nav: 'the menu', footer: 'the footer', aside: 'the sidebar' };

/**
 * For each link on a page: the clickable text and where it sits (menu, footer, or the heading
 * it is under), so someone can find a broken link on the page. Returns { [url]: { text, where } }.
 */
export function extractLinkDetails(html, baseUrl) {
  html = String(html);
  const areas = [];
  for (const tag of Object.keys(AREAS)) {
    for (const m of html.matchAll(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'))) areas.push({ name: tag, start: m.index, end: m.index + m[0].length });
  }
  // Themes often use <div class="site-footer"> instead of <footer>: treat those as areas too.
  // Only whole class/id names like "footer" or "site-footer": "card-header" inside content is not the site header.
  for (const m of html.matchAll(/<div\b[^>]*\b(?:class|id)\s*=\s*["'](?:[^"']*\s)?(?:site-|main-|page-)?(footer|header)(?:\s[^"']*)?["'][^>]*>/gi)) {
    const name = m[1].toLowerCase();
    if (areas.some((a) => a.name === name && m.index >= a.start && m.index < a.end)) continue;
    // A div's closing tag can't be found with a regex: a footer runs to the end of the page,
    // a header to the main content (or 20k characters at most).
    const main = html.slice(m.index).search(/<main\b/i);
    const end = name === 'footer' ? html.length : m.index + Math.min(20_000, main > 0 ? main : 20_000);
    areas.push({ name, start: m.index, end });
  }
  const headings = [...html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)].map((m) => ({ at: m.index, text: textOf(m[2]).slice(0, 90) })).filter((h) => h.text);
  const out = {};
  for (const m of html.matchAll(/<(a|link|script|iframe)\b([^>]*?)\s(?:href|src)\s*=\s*["']([^"'#][^"']*)["']([^>]*)>(?:([\s\S]*?)<\/a>)?/gi)) {
    let url;
    try { const u = new URL(decode(m[3].trim()), baseUrl); u.hash = ''; url = u.toString(); } catch { continue; }
    if (out[url]) continue;
    const tag = m[1].toLowerCase();
    const tagHtml = m[2] + ' ' + m[4];
    let text = '';
    if (tag === 'a') {
      text = textOf(m[5] || '') || attr(tagHtml, 'aria-label') || attr(tagHtml, 'title') || '';
      if (!text && /<img\b/i.test(m[5] || '')) {
        const alt = (attr((m[5].match(/<img\b[^>]*>/i) || [''])[0], 'alt') || '').trim();
        text = alt ? `(image: ${alt})` : '(image link)'; // in brackets: not visible text, so no "Find on page"
      }
      if (!text) text = '(icon or empty link)';
    } else text = `(${tag === 'link' ? 'stylesheet or page resource' : tag} in the page code)`;
    // Innermost area wins: a menu inside the header is "the menu".
    const area = areas.filter((a) => m.index >= a.start && m.index < a.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
    const heading = headings.filter((h) => h.at < m.index).pop();
    const where = tag !== 'a' ? 'Page code (not visible on the page)'
      : area ? `In ${AREAS[area.name]}`
        : heading ? `Under the heading "${heading.text}"`
          : 'In the page body';
    out[url] = { text: decode(text).replace(/\s+/g, ' ').trim().slice(0, 200), where };
  }
  return out;
}

const attr = (tag, name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i'))?.[2];
const firstSrcsetUrl = (srcset) => String(srcset || '').split(',').map((s) => s.trim().split(/\s+/)[0]).find(Boolean);
const TRACKERS = /facebook\.com\/tr|bat\.bing\.com|px\.ads\.linkedin|google-analytics\.com|googletagmanager\.com|doubleclick\.net|analytics\.twitter|t\.co\/i\/adsct|pixel\.wp\.com/i;

// Production pages should not depend on a test/dev server: when it is switched off, the images vanish.
export const isDevHost = (url) => {
  try {
    const host = new URL(url).hostname;
    return /^(dev|staging|stage|test|uat|qa|preview|sandbox)[.-]/i.test(host) || /\.(hstgr\.cloud|localhost|local|test)$/i.test(host) || /^(localhost|127\.|10\.|192\.168\.)/.test(host);
  } catch { return false; }
};
const isPlaceholder = (src) => /^data:/i.test(src) || /(placeholder|blank|spacer|lazy|pixel)\.(gif|png|svg)/i.test(src);

/**
 * WordPress asks Gravatar for author photos with d=404 ("send 404 if this author has no photo")
 * and shows a default picture instead. That 404 is by design, not a broken image or link.
 */
export const isOptionalAvatar = (url) => /(^|\.)gravatar\.com\/avatar\//i.test(String(url).replace(/^https?:\/\//, '')) && /[?&]d=404\b/i.test(String(url));

/** Dated news / press articles: dates in them are history, not an expired event or offer. */
export const isNewsArticle = (url) => { try { return /^\/(newsroom|news|press|press-releases?|insights?|media)\/./i.test(new URL(url).pathname); } catch { return false; } };

/**
 * Every image a visitor should see on the page, with where it came from.
 * Returns { images: [{ url, alt, source }], emptyTags: [snippet] }. emptyTags are <img> tags
 * with no usable address at all, which always show as a missing image.
 */
export function extractImages(html, baseUrl) {
  const found = new Map();
  const emptyTags = [];
  const add = (raw, alt, source) => {
    const value = decode(String(raw || '').trim());
    if (!value || isPlaceholder(value) || isOptionalAvatar(value)) return false;
    try {
      const u = new URL(value, baseUrl);
      if (!/^https?:$/.test(u.protocol) || TRACKERS.test(u.toString())) return false;
      u.hash = '';
      const key = u.toString();
      if (!found.has(key)) found.set(key, { url: key, alt: alt || '', source });
      return true;
    } catch { return false; }
  };
  const text = String(html).replace(/<!--[\s\S]*?-->/g, '');
  for (const [tag] of text.matchAll(/<img\b[^>]*>/gi)) {
    // Invisible 1x1 tracking pixels (Facebook, LinkedIn, Bing...) are not content images.
    if (/\s(width|height)\s*=\s*["']?1["'\s>\/]/i.test(tag) || TRACKERS.test(tag)) continue;
    const alt = decode(attr(tag, 'alt') || '').trim();
    // Lazy-loading plugins keep the real address in data-* attributes and a placeholder in src.
    const candidates = [attr(tag, 'data-src'), attr(tag, 'data-lazy-src'), attr(tag, 'data-original'), firstSrcsetUrl(attr(tag, 'data-srcset')), attr(tag, 'src'), firstSrcsetUrl(attr(tag, 'srcset'))];
    // An image embedded in the page itself (data:image/png;base64,... of real size) shows fine.
    // Tiny data: values are lazy-load placeholders and don't count.
    const embedded = candidates.some((c) => {
      const v = decode(String(c || '').trim());
      return (/^data:image\//i.test(v) && v.length > 200) || isOptionalAvatar(v);
    });
    if (!candidates.some((c) => add(c, alt, 'img')) && !embedded) emptyTags.push(tag.slice(0, 200));
  }
  for (const [tag] of text.matchAll(/<source\b[^>]*>/gi)) {
    if (/type\s*=\s*["'](video|audio)/i.test(tag)) continue;
    add(firstSrcsetUrl(attr(tag, 'srcset') || attr(tag, 'data-srcset')), '', 'picture');
  }
  // Inline style attributes encode quotes as &#x27; / &quot;, so decode before reading url(...).
  // A declaration can hold several layers, e.g. "linear-gradient(...), url('/hero.jpg')".
  for (const [decl] of decode(text).matchAll(/background(?:-image)?\s*:[^;}>]*/gi)) {
    for (const m of decl.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) add(m[2], '', 'background');
  }
  for (const [tag] of text.matchAll(/<meta\b[^>]*>/gi)) {
    if (/(property|name)\s*=\s*["'](og:image|twitter:image)["']/i.test(tag)) add(attr(tag, 'content'), '', 'share image');
  }
  return { images: [...found.values()], emptyTags };
}

export const isPageLink = (url) => !/\.(png|jpe?g|gif|webp|svg|ico|css|js|pdf|zip|mp4|mp3|woff2?|ttf|xml|json)(\?|$)/i.test(url);

// Visible server/CMS error messages that mean a page is broken even with HTTP 200.
const ERROR_PATTERNS = [
  [/\b(Fatal error|Parse error|Warning|Notice|Deprecated):\s.{0,80}\bon line \d+/i, 'PHP error shown on page'],
  [/There has been a critical error on this website/i, 'WordPress critical error'],
  [/Error establishing a database connection/i, 'Database connection error'],
  [/\b(Uncaught (?:TypeError|ReferenceError|Exception))\b/i, 'Uncaught error shown on page'],
  [/\b(502 Bad Gateway|503 Service (?:Temporarily )?Unavailable|504 Gateway Time-?out)\b/i, 'Gateway error page'],
  [/\bApplication error: a client-side exception has occurred\b/i, 'Front-end crash'],
  [/\b(Page not found|404 not found)\b/i, 'Shows a "not found" message']
];

export function findErrorMessages(text) {
  const found = [];
  for (const [re, label] of ERROR_PATTERNS) {
    const m = text.match(re);
    if (m) found.push({ label, evidence: m[0].slice(0, 200) });
  }
  return found;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const EVENT_WORDS = /\b(upcoming|join us|register|registration|rsvp|book (?:now|your)|webinar|event|conference|summit|meetup|workshop|offer ends|sale ends|ends on|ending on|limited offer|deadline|last date|valid (?:till|until)|open until|expires? on|coming soon|launching|save the date|book tickets|get tickets)\b/i;

/** Dates written on the page, with the sentence around them. */
export function findDates(text) {
  const results = [];
  const patterns = [
    // 12 October 2026, 12th Oct, 2026
    [new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}\\.?,?\\s+(\\d{4})\\b`, 'gi'), (m) => [m[3], m[2], m[1]]],
    // October 12, 2026
    [new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi'), (m) => [m[3], m[1], m[2]]],
    // 2026-10-12
    [/\b(20\d{2})-(\d{2})-(\d{2})\b/g, (m) => [m[1], Number(m[2]) - 1, m[3]]]
  ];
  for (const [re, parts] of patterns) {
    for (const m of text.matchAll(re)) {
      const [y, mon, d] = parts(m);
      const month = typeof mon === 'number' ? mon : MONTHS[String(mon).toLowerCase().slice(0, 3)];
      const date = new Date(Date.UTC(Number(y), month, Number(d)));
      if (Number.isNaN(date.getTime()) || date.getUTCDate() !== Number(d)) continue;
      // Context = the line the date is on (a banner, a sentence), capped to 120 chars each side.
      const lineStart = Math.max(text.lastIndexOf('\n', m.index) + 1, m.index - 120);
      const nl = text.indexOf('\n', m.index + m[0].length);
      const lineEnd = Math.min(nl === -1 ? text.length : nl, m.index + m[0].length + 120);
      const context = text.slice(lineStart, lineEnd).replace(/\s+/g, ' ').trim();
      results.push({ raw: m[0], date, context });
    }
  }
  return results;
}

/**
 * Dates written without a year, e.g. "October 26th | 11:00 AM" on a webinar banner.
 * The year is inferred: this year, unless that is more than ~6 months ahead (then last year,
 * e.g. "December 15th" read in January). Month names must be capitalised so the verb "may" and
 * similar words don't count. Context includes the line above, where banner titles usually sit.
 */
export function findYearlessDates(text, now = new Date()) {
  const results = [];
  const patterns = [
    // 26 October / 26th Oct (not followed by a year)
    [new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_RE}\\b(?!\\.?,?\\s*\\d{4})`, 'gi'), (m) => [m[2], m[1]]],
    // October 26 / October 26th (not followed by a year or more digits)
    [new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!,?\\s*\\d{4})(?![\\d:])`, 'gi'), (m) => [m[1], m[2]]]
  ];
  const seen = new Set();
  for (const [re, parts] of patterns) {
    for (const m of text.matchAll(re)) {
      const [monthWord, day] = parts(m);
      if (!/^[A-Z]/.test(monthWord) || seen.has(m.index)) continue;
      seen.add(m.index);
      const month = MONTHS[monthWord.toLowerCase().slice(0, 3)];
      let date = new Date(Date.UTC(now.getUTCFullYear(), month, Number(day)));
      if (Number.isNaN(date.getTime()) || date.getUTCDate() !== Number(day)) continue;
      if (date - now > 183 * 86_400_000) date = new Date(Date.UTC(now.getUTCFullYear() - 1, month, Number(day)));
      const prevNl = text.lastIndexOf('\n', m.index);
      const lineStart = Math.max(prevNl > 0 ? text.lastIndexOf('\n', prevNl - 1) + 1 : 0, m.index - 160);
      const nl = text.indexOf('\n', m.index + m[0].length);
      const lineEnd = Math.min(nl === -1 ? text.length : nl, m.index + m[0].length + 120);
      results.push({ raw: m[0], date, context: text.slice(lineStart, lineEnd).replace(/\s+/g, ' ').trim(), yearless: true });
    }
  }
  return results;
}

const NOT_EVENT = /(©|copyright|posted on|published|updated on|last updated)/i;

/**
 * Past dates that sit next to event/offer wording, e.g. "Join our webinar on 12 Oct 2025".
 * Copyright lines and blog post dates are ignored. Dates without a year only count when they
 * passed within the last 120 days (older ones most likely mean next year).
 */
export function expiredEventDates(text, now = new Date()) {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const withYear = findDates(text).filter(({ date, context }) => date.getTime() < today && EVENT_WORDS.test(context) && !NOT_EVENT.test(context));
  const yearless = findYearlessDates(text, now).filter(({ date, context }) =>
    date.getTime() < today && today - date.getTime() <= 120 * 86_400_000 && EVENT_WORDS.test(context) && !NOT_EVENT.test(context));
  return [...withYear, ...yearless];
}

/** "© 2023" in the footer when it is already a later year. */
export function staleCopyright(text, now = new Date()) {
  const m = text.match(/(?:©|&copy;|copyright)\s*(?:\d{4}\s*[-–]\s*)?(20\d{2})/i);
  if (!m) return null;
  const year = Number(m[1]);
  return year < now.getUTCFullYear() ? { year, evidence: m[0] } : null;
}

// ---- Wrong-place links and SEO tags ----
const siteBase = (url) => new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
const hostOf = (url, baseUrl) => { try { return new URL(url, baseUrl).hostname.replace(/^www\./i, '').toLowerCase(); } catch { return null; } };
// Sub-sites that are a back end or test copy, not the public site (admin.example.com, dev.example.com...).
const BACKEND_LABEL = /^(admin|cms|wp|wordpress|backend|dev|develop|staging|stage|test|uat|qa|preview|sandbox|old|beta|demo)$/i;

/** Link pointing at the site's own back-end or test sub-site, e.g. admin.example.com from www.example.com. */
export function backendHost(link, siteUrl) {
  const base = siteBase(siteUrl);
  const host = hostOf(link);
  if (!host || host === base || !host.endsWith(`.${base}`)) return null;
  return BACKEND_LABEL.test(host.slice(0, -base.length - 1).split('.').pop()) ? host : null;
}

/** Plain-language reason when a link address itself is typed wrong (not just a dead page). */
export function malformedLinkReason(link, siteUrl) {
  let host;
  try { host = new URL(link).hostname.toLowerCase(); } catch { return null; }
  const base = siteBase(siteUrl);
  const bare = host.replace(/^www\./, '');
  if (bare !== base && bare.startsWith(base) && bare[base.length] !== '.') return `Missing "/" after ${base} in the link address`;
  if (!host.includes('.') && host !== 'localhost') return `Link address is not valid: "${host}" looks like a page name typed without the "/" at the start`;
  return null;
}

/** SEO problems in a page's <head>: canonical/og:url on another site, noindex, missing title or description. */
export function seoProblems(html, siteUrl) {
  const s = String(html);
  const tag = (re) => s.match(re)?.[0] || null;
  const base = siteBase(siteUrl);
  const out = [];
  const canonical = attr(tag(/<link\b[^>]*\brel\s*=\s*["']canonical["'][^>]*>/i) || '', 'href');
  const canonicalHost = canonical && hostOf(canonical, siteUrl);
  if (canonicalHost && canonicalHost !== base) {
    out.push({ severity: 'high', detail: `Google is told the main copy of this page is on ${canonicalHost}, not ${base} (canonical tag). Search results can show or rank the wrong site.`, evidence: `canonical tag points to ${canonicalHost}` });
  }
  const ogUrl = attr(tag(/<meta\b[^>]*\bproperty\s*=\s*["']og:url["'][^>]*>/i) || '', 'content');
  const ogHost = ogUrl && hostOf(ogUrl, siteUrl);
  if (ogHost && ogHost !== base) {
    out.push({ severity: 'medium', detail: `When this page is shared (WhatsApp, LinkedIn...), the preview links to ${ogHost}, not ${base} (og:url tag).`, evidence: `og:url tag points to ${ogHost}` });
  }
  const robots = attr(tag(/<meta\b[^>]*\bname\s*=\s*["']robots["'][^>]*>/i) || '', 'content') || '';
  if (/noindex/i.test(robots)) out.push({ severity: 'high', detail: 'Page is hidden from Google (robots "noindex").', evidence: 'robots meta tag says noindex' });
  if (!pageTitle(s)) out.push({ severity: 'medium', detail: 'Page has no title (the <title> shown in Google and browser tabs).', evidence: 'page has no <title>' });
  const desc = attr(tag(/<meta\b[^>]*\bname\s*=\s*["']description["'][^>]*>/i) || '', 'content');
  if (!desc || !desc.trim()) out.push({ severity: 'low', detail: 'Page has no meta description (the summary Google shows under the title).', evidence: 'page has no meta description' });
  return out;
}
