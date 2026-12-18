/**
 * LinkedIn post text, as LinkedIn shows it.
 *
 * Bright Data's `post_text` flattens every line break into a space, so a post with paragraphs and bullets
 * arrives as one block. `post_text_html` keeps the structure: `<br/>` for breaks, `<a>` for @mentions,
 * hashtags and links, `<strong>` for bold. We turn that HTML into plain text (with real newlines, for
 * search and for MCP clients) and into a list of segments the web app renders. No HTML is ever passed
 * through to the browser.
 */

export type RichKind = 'mention' | 'hashtag' | 'link';

/** One run of text. `href` makes it a link; `b` makes it bold. */
export interface RichSeg {
  t: string;
  href?: string;
  k?: RichKind;
  b?: 1;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const attr = (tag: string, name: string) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  return m ? decodeEntities(m[2] ?? m[3] ?? '') : null;
};

/** LinkedIn wraps links for logged-out readers in a sign-up redirect and adds tracking params; undo both. */
function resolveHref(href: string, text: string): { href: string; k: RichKind } | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const redirect = url.searchParams.get('session_redirect');
  if (redirect) {
    try {
      url = new URL(redirect);
    } catch {
      /* keep the original */
    }
  }
  for (const p of ['trk', 'trackingId', 'lipi', 'midToken', 'midSig']) url.searchParams.delete(p);
  if (!/^https?:$/.test(url.protocol)) return null;

  const isLinkedIn = /(^|\.)linkedin\.com$/i.test(url.hostname);
  const hashtag = url.pathname.match(/^\/feed\/hashtag\/([^/]+)/i);
  if ((isLinkedIn && hashtag) || /^#\S/.test(text.trim())) {
    const raw = hashtag?.[1] ?? text.trim().slice(1);
    let tag = raw;
    try {
      tag = decodeURIComponent(raw);
    } catch {
      /* malformed escape: use it as is */
    }
    return { href: `https://www.linkedin.com/feed/hashtag/${encodeURIComponent(tag.toLowerCase())}/`, k: 'hashtag' };
  }
  if (isLinkedIn && /^\/(in|company|school|showcase)\//i.test(url.pathname)) {
    // Country subdomains (il.linkedin.com) all point at the same profile.
    return { href: `https://www.linkedin.com${url.pathname}`, k: 'mention' };
  }
  return { href: url.toString(), k: 'link' };
}

/** Tidy whitespace without touching line structure: trim line ends, at most one blank line in a row. */
const tidyRun = (s: string) => s.replace(/[ \t\u00a0]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');

export function parseLinkedInHtml(html: string): { text: string; rich: RichSeg[] } {
  const segs: RichSeg[] = [];
  let bold = 0;
  let link: { href: string; text: string; b: boolean } | null = null;

  const push = (t: string, extra: Partial<RichSeg> = {}) => {
    if (!t) return;
    const seg: RichSeg = { t, ...extra };
    if (bold > 0 && !seg.b) seg.b = 1;
    const last = segs[segs.length - 1];
    // Merge plain runs with the same weight so the list stays short.
    if (last && !last.href && !seg.href && !!last.b === !!seg.b) last.t += t;
    else segs.push(seg);
  };

  const closeLink = () => {
    if (!link) return;
    const text = link.text;
    const resolved = text.trim() ? resolveHref(link.href, text) : null;
    if (resolved) push(text, { href: resolved.href, k: resolved.k, ...(link.b ? { b: 1 } : {}) });
    else push(text);
    link = null;
  };

  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>|([^<]+)|</g;
  for (const m of html.matchAll(re)) {
    const [whole, closing, name, rest, text] = m;
    if (text !== undefined || whole === '<') {
      const t = decodeEntities(text ?? '<');
      if (link) link.text += t;
      else push(t);
      continue;
    }
    const tag = name.toLowerCase();
    if (tag === 'br') {
      if (link) link.text += '\n';
      else push('\n');
    } else if (tag === 'p' || tag === 'div' || tag === 'li') {
      if (closing) push('\n');
    } else if (tag === 'strong' || tag === 'b') {
      bold = Math.max(0, bold + (closing ? -1 : 1));
    } else if (tag === 'a') {
      if (closing) closeLink();
      else {
        closeLink();
        const href = attr(` ${rest}`, 'href');
        link = href ? { href, text: '', b: bold > 0 } : null;
      }
    }
  }
  closeLink();

  // Tidy whitespace inside plain runs (links keep their text), then trim the ends.
  for (const s of segs) if (!s.href) s.t = tidyRun(s.t);
  while (segs.length && !segs[0].href && !segs[0].t.trim()) segs.shift();
  while (segs.length && !segs[segs.length - 1].href && !segs[segs.length - 1].t.trim()) segs.pop();
  if (segs[0] && !segs[0].href) segs[0].t = segs[0].t.trimStart();
  const last = segs[segs.length - 1];
  if (last && !last.href) last.t = last.t.trimEnd();
  return { text: segs.map((s) => s.t).join(''), rich: segs };
}

/**
 * Text Bright Data only gives us flattened (the quoted post in a repost, comments): mentions leave a space
 * before the next punctuation mark ("Salesforce , built"). Close those gaps; nothing else can be recovered.
 */
export function tidyFlatText(s: string | null | undefined): string | null {
  if (!s) return s ?? null;
  return s.replace(/(\S) +([,.!?;])(?=\s|$)/g, '$1$2').trim();
}

/** The text and segments to store for one Bright Data post record. */
export function postTextOf(row: Record<string, any>): { text: string | null; rich: string | null } {
  const html = typeof row.post_text_html === 'string' ? row.post_text_html : '';
  if (html.trim()) {
    // Never let one odd record break a pull or a start-up: fall back to the flat text.
    try {
      const { text, rich } = parseLinkedInHtml(html);
      if (text) return { text, rich: JSON.stringify(rich) };
    } catch (e) {
      console.warn(`[richtext] could not read post HTML: ${(e as Error).message}`);
    }
  }
  const flat = row.post_text ?? row.original_post_text ?? null;
  return { text: flat ? String(flat) : null, rich: null };
}
