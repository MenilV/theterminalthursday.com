// Fails the build if the enforcing Content-Security-Policy in public/_headers would block
// something in dist/. The policy has no report-to, so a blocked script, style or image
// would otherwise just silently not work in production. It checks that:
//  - every inline <script> and <style> matches a hash in script-src or style-src (editing
//    the Clarity tag or the theme bootstrap changes its hash)
//  - no page has a style="…" attribute, an on…= event handler or a javascript: URL. With
//    no 'unsafe-inline' or 'unsafe-hashes' in the policy, nothing can allow those.
//  - the images it can find are allowed by img-src: images in the issues (dist/archive/*.md
//    keeps whatever host the Loops email used, and IssueReader may swap in the site's copy
//    from src/data/image_overrides.json); <img>, srcset, SVG <image>, video posters, icons
//    and CSS url() in the built pages; url() in the CSS; and absolute image URLs, data:image/
//    URIs and url() in the JS (Favorites, Hall of Fame). An image URL without a file
//    extension in the JS can't be told apart from a link, so it isn't checked.
//
// Usage: node scripts/check_csp.js [dist directory, default dist/]
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(process.argv[2] ?? path.join(__dirname, '../dist'));
const overrides = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/data/image_overrides.json'), 'utf-8'));

// The page origin: relative URLs and absolute ones to the site itself are 'self'
const SITE = new URL('https://theterminalthursday.com/');

const headersPath = path.join(distDir, '_headers');
if (!fs.existsSync(headersPath)) {
  console.error(`check_csp: ${headersPath} not found. Run the build (vite build copies public/_headers into dist/) first.`);
  process.exit(1);
}

// _headers lists a URL pattern on its own line and that path's headers indented below it.
// Pages are served under /*, so its policy is the one to check; failing that, the first one.
// A Content-Security-Policy-Report-Only header blocks nothing, and "! Content-Security-Policy"
// only removes the header, so neither matches.
const policies = [];
let pattern = null;
for (const line of fs.readFileSync(headersPath, 'utf-8').split('\n')) {
  if (/^[^\s#]/.test(line)) pattern = line.trim();
  const header = line.match(/^\s+Content-Security-Policy\s*:(.*)$/i);
  if (header) policies.push({ pattern, value: header[1] });
}
const policy = (policies.find(p => p.pattern === '/*') ?? policies[0])?.value;
if (!policy) {
  console.error('check_csp: no enforcing Content-Security-Policy found in public/_headers');
  process.exit(1);
}

// As in browsers, the first of a repeated directive wins and a missing one falls back to
// default-src. undefined means the policy doesn't restrict that kind of content at all.
const directives = new Map();
for (const directive of policy.split(';')) {
  const [name, ...sources] = directive.trim().split(/\s+/);
  if (name && !directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), sources);
}
const allowed = (directive) => directives.get(directive) ?? directives.get('default-src');
const allowedScripts = allowed('script-src');
const allowedStyles = allowed('style-src');
const allowedImages = allowed('img-src');

// Whether one source expression allows url, following CSP3's "Does url match expression"
// (https://www.w3.org/TR/CSP3/#match-url-to-source-expression) for a page served over https.
// Keywords, schemes and hosts are case-insensitive; paths aren't.
const DEFAULT_PORT = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' };
const HOST_SOURCE = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*|(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::(\d+|\*))?(\/.*)?$/i;
const schemeMatches = (scheme, url) => url.protocol === scheme || (scheme === 'http:' && url.protocol === 'https:');
const percentDecode = (text) => { try { return decodeURIComponent(text); } catch { return text; } };
const allows = (source, url) => {
  const keyword = source.toLowerCase();
  if (keyword === "'self'") return url.protocol === 'https:' && url.host === SITE.host;
  if (keyword === '*') return url.protocol === 'https:' || url.protocol === 'http:';
  if (/^[a-z][a-z0-9+.-]*:$/.test(keyword)) return schemeMatches(keyword, url); // data:, https:, …
  const parts = source.match(HOST_SOURCE);
  if (!parts) return false; // 'none', hashes, nonces and other keywords allow no URL
  const [, scheme, host, port, sourcePath] = parts;
  const hostname = host.toLowerCase();
  if (!schemeMatches(scheme ? `${scheme.toLowerCase()}:` : SITE.protocol, url)) return false;
  // *.example.com allows subdomains of example.com, but not example.com itself
  if (hostname !== '*' && (hostname.startsWith('*.') ? !url.hostname.endsWith(hostname.slice(1)) : url.hostname !== hostname)) return false;
  if (port !== '*' && (port ?? DEFAULT_PORT[url.protocol]) !== (url.port || DEFAULT_PORT[url.protocol])) return false;
  // A path ending in / allows everything under it; any other path allows only itself
  if (!sourcePath) return true;
  const [want, got] = [percentDecode(sourcePath), percentDecode(url.pathname)];
  return want.endsWith('/') ? got.startsWith(want) : got === want;
};

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', tab: '\t', newline: '\n' };
const decodeEntities = (text) => text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));?/gi, (entity, hex, decimal, name) => {
  if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
  const codePoint = parseInt(hex ?? decimal, hex ? 16 : 10);
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
});

// Each start tag's name and [name, value] attributes. Comments and the text of <script> and
// <style> elements (JSON-LD included) aren't markup, so they're dropped first; the <script>
// and <style> tags themselves stay.
const TAG = /<([a-z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
const startTags = (html) => [
  ...html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(<(script|style)(?=[\s/>])[^>]*>)[\s\S]*?<\/\2\s*>/gi, '$1')
    .matchAll(TAG)
].map(([, name, attributes]) => ({
  name: name.toLowerCase(),
  attributes: [...attributes.matchAll(ATTRIBUTE)].map(([, attribute, ...value]) =>
    [attribute.toLowerCase(), decodeEntities(value.find(v => v !== undefined) ?? '')])
}));

// The URLs a tag has the browser load as images, which img-src governs
const imageUrls = ({ name, attributes }) => {
  const get = (attribute) => attributes.find(([a]) => a === attribute)?.[1];
  const srcset = (value) => (value ?? '').split(',').map(candidate => candidate.trim().split(/\s+/)[0]).filter(Boolean);
  const rel = get('rel') ?? '';
  const urls =
    name === 'img' ? [get('src'), ...srcset(get('srcset'))] :
    name === 'source' ? srcset(get('srcset')) :
    // SVG's <image>; outside SVG, HTML reads <image src> as <img>
    name === 'image' ? [get('href') ?? get('xlink:href') ?? get('src')] :
    name === 'video' ? [get('poster')] :
    name === 'input' && /^image$/i.test(get('type') ?? '') ? [get('src')] :
    name === 'link' && (/\bicon\b/i.test(rel) || (/\bpreload\b/i.test(rel) && get('as') === 'image'))
      ? [get('href'), ...srcset(get('imagesrcset'))] :
    [];
  return urls.filter(src => src !== undefined);
};

// url() targets in CSS, other than fonts (font-src), @import (style-src) and #fragment
// references to the page's own SVG
const CSS_URL = /(?<![\w$.-])url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"'()]*))\s*\)/g;
const cssUrls = (css) => [...css.replace(/@font-face\s*\{[^}]*\}|@import[^;]*;/gi, '').matchAll(CSS_URL)]
  .map(([, double, single, bare]) => double ?? single ?? bare)
  .filter(src => src && !src.startsWith('#'));
// Images written into the JS: absolute image URLs and data: URIs (Vite inlines small imported
// assets as data: unless build.assetsInlineLimit is 0)
const JS_IMAGE = /https?:\/\/[^\s"'`()<>\\]+?\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)(?![\w.-])(?:[?#][^\s"'`()<>\\]*)?|data:image\/[^\s"'`()<>\\]*/gi;

// Attributes a javascript: URL would run from
const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'xlink:href']);
// Browsers drop tabs and newlines anywhere in a URL, and leading spaces and control characters
const isJavascriptUrl = (value) => /^javascript:/i.test(value.replace(/[\t\n\r]/g, '').replace(/^[\0- ]+/, ''));

const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? files(full) : [full];
});
const distFiles = files(distDir);
const ofType = (...extensions) => distFiles.filter(file => extensions.includes(path.extname(file)));

const hash = (text) => `'sha256-${crypto.createHash('sha256').update(text, 'utf8').digest('base64')}'`;
// JSON-LD and other data blocks never run, so the CSP doesn't apply to them
const isDataBlock = (attrs) => /\stype\s*=\s*["']?application\/(ld\+)?json\b/i.test(attrs);

const problems = { hashes: new Map(), inline: new Map(), images: new Map() };
const note = (kind, key, file) => {
  if (!problems[kind].has(key)) problems[kind].set(key, new Set());
  problems[kind].get(key).add(path.relative(distDir, file));
};
const checkedImages = new Set();
const checkImage = (src, file) => {
  let url = null;
  try { url = new URL(src.trim(), SITE); } catch { /* unparseable: reported below */ }
  checkedImages.add(url?.href ?? src);
  if (!allowedImages || (url && allowedImages.some(source => allows(source, url)))) return;
  // A data: URI is reported by its media type; the scheme is what img-src would have to allow
  note('images', /^\s*data:/i.test(src) ? `${src.trim().split(/[,;]/)[0]}…` : src, file);
};

const pages = ofType('.html');
for (const file of pages) {
  const html = fs.readFileSync(file, 'utf-8');
  for (const [, attrs, body] of html.matchAll(/<script(?=[\s/>])([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!allowedScripts || /\ssrc\s*=/i.test(attrs) || isDataBlock(attrs)) continue;
    if (!allowedScripts.includes(hash(body))) note('hashes', `script-src ${hash(body)}`, file);
  }
  for (const [, body] of html.matchAll(/<style(?=[\s/>])[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    if (allowedStyles && !allowedStyles.includes(hash(body))) note('hashes', `style-src ${hash(body)}`, file);
    for (const src of cssUrls(body)) checkImage(src, file);
  }
  for (const tag of startTags(html)) {
    for (const [attribute, value] of tag.attributes) {
      const blocked = (allowedStyles && attribute === 'style') ||
        (allowedScripts && (/^on[a-z]+$/.test(attribute) || (URL_ATTRIBUTES.has(attribute) && isJavascriptUrl(value))));
      if (blocked) note('inline', `<${tag.name} ${attribute}="${value.length > 50 ? `${value.slice(0, 50)}…` : value}">`, file);
    }
    for (const src of imageUrls(tag)) checkImage(src, file);
  }
}

// Issue Markdown, rendered by the same library and with the same URL handling as IssueReader
// and the pre-rendered pages: every Markdown image syntax counts, while URLs in code blocks,
// prose and links, and raw HTML (which react-markdown escapes), don't
const issues = ofType('.md').filter(file => path.dirname(file) === path.join(distDir, 'archive'));
for (const file of issues) {
  const rendered = renderToStaticMarkup(createElement(Markdown, null, fs.readFileSync(file, 'utf-8')));
  for (const src of startTags(rendered).flatMap(imageUrls)) {
    checkImage(src, file);
    if (overrides[src]) checkImage(overrides[src], file);
  }
}

for (const file of ofType('.css')) {
  for (const src of new Set(cssUrls(fs.readFileSync(file, 'utf-8')))) checkImage(src, file);
}

// The JS also carries content: the archive search index (issue text), posts.json, image sizes
// and the privacy notice. A URL in that text, e.g. in a code block, isn't an image, and the
// images in it are checked above where they render, so JS URLs that appear in it are skipped.
const contentText = [
  ...issues,
  ...files(path.join(__dirname, '../src/data')),
  ...files(path.join(__dirname, '../src/content'))
].map(file => fs.readFileSync(file, 'utf-8')).join('\n').toLowerCase();
for (const file of ofType('.js')) {
  const js = fs.readFileSync(file, 'utf-8');
  const found = new Set([...[...js.matchAll(JS_IMAGE)].map(([src]) => src), ...cssUrls(js)]);
  for (const src of found) if (!contentText.includes(src.toLowerCase())) checkImage(src, file);
}

const where = (found) => `${[...found].slice(0, 3).join(', ')}${found.size > 3 ? ` and ${found.size - 3} more` : ''}`;
const report = (kind, heading) => {
  if (!problems[kind].size) return;
  console.error(`check_csp: ${heading}`);
  for (const [key, found] of problems[kind]) console.error(`  ${key}  (${where(found)})`);
};
report('hashes', 'inline code the CSP in public/_headers would block. Add these hashes:');
report('inline', "inline event handlers, style attributes and javascript: URLs, which the CSP blocks (it has no 'unsafe-inline' or 'unsafe-hashes'). Move them into a script or stylesheet:");
report('images', `images the CSP would block, since img-src in public/_headers doesn't allow them (img-src ${allowedImages?.join(' ')}). Add the host to img-src, or copy the image into public/img/ and link to that:`);
if (Object.values(problems).some(found => found.size)) process.exit(1);

console.log(`CSP check passed: inline scripts and styles in ${pages.length} pages match a hash, none use style=, on…= or javascript: URLs, and the ${checkedImages.size} image URLs found in issues, pages, CSS and JS are allowed by img-src.`);
