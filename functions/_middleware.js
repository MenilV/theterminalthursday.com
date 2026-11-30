// Content negotiation for agents: a request that prefers text/markdown in its Accept
// header gets the Markdown copy of a page instead of the HTML. Browsers never ask for
// text/markdown, so they get the same HTML as before.
//
// public/_routes.json limits this Function to /, /archive and /archive/* minus the .md
// files, so every other request is served as a static asset without invoking it.

const SITE = 'https://theterminalthursday.com';

// The asset holding a path's Markdown and the HTML page it stands in for, or null if the
// path has no Markdown version. /archive has no page of its own (it's the static 404),
// so like / it gets llms.txt, the index of every issue, with the homepage as canonical.
const markdownFor = (pathname) => {
  if (pathname === '/' || pathname === '/archive' || pathname === '/archive/') {
    return { asset: '/llms.txt', canonical: `${SITE}/` };
  }
  const issue = pathname.match(/^\/archive\/(\d+)\/?$/);
  if (issue) {
    return { asset: `/archive/${issue[1]}.md`, canonical: `${SITE}/archive/${issue[1]}` };
  }
  return null;
};

// Media ranges in an Accept header and their q-values:
// "text/markdown, text/html;q=0.9" -> text/markdown => 1, text/html => 0.9
const parseAccept = (header) => {
  const ranges = new Map();
  for (const part of (header ?? '').split(',')) {
    const [range, ...params] = part.split(';').map(s => s.trim().toLowerCase());
    if (!range) continue;
    const qParam = params.find(p => /^q\s*=/.test(p));
    const q = qParam === undefined ? 1 : Number.parseFloat(qParam.replace(/^q\s*=\s*/, ''));
    if (Number.isNaN(q)) continue; // malformed, ignore it
    ranges.set(range, Math.max(ranges.get(range) ?? 0, Math.min(Math.max(q, 0), 1)));
  }
  return ranges;
};

// Markdown only when the client names text/markdown with at least the q of text/html,
// or, when text/html isn't listed, of the wildcard that covers it. Browsers never name
// text/markdown, so a tie goes to Markdown: agents often send "text/markdown, text/html".
// "*/*", browser headers and "text/html, text/markdown;q=0.5" get HTML.
const prefersMarkdown = (accept) => {
  const ranges = parseAccept(accept);
  const markdown = ranges.get('text/markdown') ?? 0;
  if (markdown === 0) return false;
  if (ranges.has('text/html')) return markdown >= ranges.get('text/html');
  return markdown >= (ranges.get('text/*') ?? ranges.get('*/*') ?? 0);
};

const markdownResponse = async (request, asset, canonical) => {
  const text = await asset.text();
  // Start from the asset's own headers: Pages applied public/_headers when it served the
  // asset, so HSTS, CSP, X-Frame-Options and the rest carry over without a copy here.
  const headers = new Headers(asset.headers);
  headers.delete('Content-Length');
  headers.delete('Content-Encoding');
  headers.set('Content-Type', 'text/markdown; charset=utf-8');
  headers.append('Vary', 'Accept');
  headers.set('x-markdown-tokens', String(Math.ceil(text.length / 4)));
  // Same terms as robots.txt (Cloudflare's own converter would say ai-train=yes)
  headers.set('Content-Signal', 'search=yes, ai-input=yes, ai-train=no, use=reference');
  headers.set('Link', `<${canonical}>; rel="canonical"`);
  return new Response(request.method === 'HEAD' ? null : text, { status: 200, headers });
};

export async function onRequest(context) {
  // Fail open: if anything below throws, Pages serves the static asset instead of a 500
  context.passThroughOnException();
  const { request, env, next } = context;
  const markdown = markdownFor(new URL(request.url).pathname);
  if (!markdown) return next();

  if ((request.method === 'GET' || request.method === 'HEAD') && prefersMarkdown(request.headers.get('Accept'))) {
    // A fresh GET, so the client's If-None-Match (for the HTML) can't turn this into a 304
    const asset = await env.ASSETS.fetch(new URL(markdown.asset, request.url));
    if (asset.ok) return markdownResponse(request, asset, markdown.canonical);
    await asset.body?.cancel();
  }

  // The static response as before (the HTML page, or the 404 page), plus Vary so a cache
  // never hands the HTML to an agent or the Markdown to a browser
  const response = await next();
  response.headers.append('Vary', 'Accept');
  return response;
}
