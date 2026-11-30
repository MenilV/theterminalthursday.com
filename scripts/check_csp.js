// Fails the build if the enforcing Content-Security-Policy in public/_headers would block
// something in dist/. The policy has no report-to, so a blocked script, style or image
// would otherwise just silently not work in production. It checks that:
//  - every inline <script> and <style> matches a hash in script-src or style-src (editing
//    the Clarity tag or the theme bootstrap changes its hash)
//  - no page has a style="…" attribute, an on…= event handler or a javascript: URL. With
//    no 'unsafe-inline' or 'unsafe-hashes' in the policy, nothing can allow those.
//  - every image the site can show is allowed by img-src: issue images (dist/archive/*.md
//    keeps whatever host the Loops email used, and IssueReader may swap in the site's copy
//    from src/data/image_overrides.json), <img> and icons in the built pages, and image
//    URLs written into the JS and CSS bundles (Favorites, Hall of Fame)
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

// The enforcing policy; a Report-Only header (e.g. one trialling a stricter policy) blocks nothing
const headers = fs.readFileSync(path.join(distDir, '_headers'), 'utf-8');
const policy = headers.split('\n').find(line => /^\s*Content-Security-Policy:.*script-src/.test(line));
if (!policy) {
  console.error('check_csp: no enforcing Content-Security-Policy with script-src found in public/_headers');
  process.exit(1);
}

// As in browsers, the first of a repeated directive wins and a missing one falls back to default-src
const directives = new Map();
for (const directive of policy.replace(/^\s*Content-Security-Policy:/i, '').split(';')) {
  const [name, ...sources] = directive.trim().split(/\s+/);
  if (name && !directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), sources);
}
const allowed = (directive) => directives.get(directive) ?? directives.get('default-src');
const allowedScripts = allowed('script-src') ?? [];
const allowedStyles = allowed('style-src') ?? [];
const allowedImages = allowed('img-src'); // undefined: the policy doesn't restrict images

// Whether one source expression allows url, following CSP3's "Does url match expression"
// (https://www.w3.org/TR/CSP3/#match-url-to-source-expression) for a page served over https
const DEFAULT_PORT = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' };
const HOST_SOURCE = /^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*|(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::(\d+|\*))?(\/.*)?$/;
const schemeMatches = (scheme, url) => url.protocol === scheme || (scheme === 'http:' && url.protocol === 'https:');
const allows = (source, url) => {
  const expression = source.toLowerCase();
  if (expression === "'self'") return url.protocol === 'https:' && url.host === SITE.host;
  if (expression === '*') return url.protocol === 'https:' || url.protocol === 'http:';
  if (/^[a-z][a-z0-9+.-]*:$/.test(expression)) return schemeMatches(expression, url); // data:, https:, …
  const parts = expression.match(HOST_SOURCE);
  if (!parts) return false; // 'none', hashes, nonces and other keywords allow no URL
  const [, scheme, host, port, sourcePath] = parts;
  if (!schemeMatches(scheme ? `${scheme}:` : SITE.protocol, url)) return false;
  // *.example.com allows subdomains of example.com, but not example.com itself
  if (host !== '*' && (host.startsWith('*.') ? !url.hostname.endsWith(host.slice(1)) : url.hostname !== host)) return false;
  if (port !== '*' && (port ?? DEFAULT_PORT[url.protocol]) !== (url.port || DEFAULT_PORT[url.protocol])) return false;
  // A path ending in / allows everything under it; any other path allows only itself
  return !sourcePath || (sourcePath.endsWith('/') ? url.pathname.startsWith(sourcePath) : url.pathname === sourcePath);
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
  if (name === 'img') return [get('src'), ...srcset(get('srcset'))].filter(src => src !== undefined);
  if (name === 'source') return srcset(get('srcset'));
  if (name === 'link' && (/\bicon\b/i.test(rel) || (/\bpreload\b/i.test(rel) && get('as') === 'image'))) {
    return [get('href'), ...srcset(get('imagesrcset'))].filter(src => src !== undefined);
  }
  return [];
};

// Attributes a javascript: URL would run from
const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'xlink:href']);
// Browsers drop tabs and newlines anywhere in a URL, and leading spaces and control characters
const isJavascriptUrl = (value) => /^javascript:/i.test(value.replace(/[\t\n\r]/g, '').replace(/^[\0- ]+/, ''));

// Absolute image URLs in the JS and CSS bundles: string literals in components, url() in CSS
const BUNDLED_IMAGE = /https?:\/\/[^\s"'`()<>\\]+?\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)(?![\w.-])/gi;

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
  if (allowedImages && !(url && allowedImages.some(source => allows(source, url)))) note('images', src, file);
};

const pages = ofType('.html');
for (const file of pages) {
  const html = fs.readFileSync(file, 'utf-8');
  for (const [, attrs, body] of html.matchAll(/<script(?=[\s/>])([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\ssrc\s*=/i.test(attrs) || isDataBlock(attrs)) continue;
    if (!allowedScripts.includes(hash(body))) note('hashes', `script-src ${hash(body)}`, file);
  }
  for (const [, body] of html.matchAll(/<style(?=[\s/>])[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    if (!allowedStyles.includes(hash(body))) note('hashes', `style-src ${hash(body)}`, file);
  }
  for (const tag of startTags(html)) {
    for (const [attribute, value] of tag.attributes) {
      const blocked = attribute === 'style' || /^on[a-z]+$/.test(attribute) || (URL_ATTRIBUTES.has(attribute) && isJavascriptUrl(value));
      if (blocked) note('inline', `<${tag.name} ${attribute}="${value.length > 50 ? `${value.slice(0, 50)}…` : value}">`, file);
    }
    for (const src of imageUrls(tag)) checkImage(src, file);
  }
}

// Issue Markdown, rendered by the same library as IssueReader and the pre-rendered pages so
// every Markdown image syntax counts. Keeping every URL (react-markdown blanks data: and other
// schemes by default) reports them too; raw <img> tags in the Markdown are checked as well.
const issues = ofType('.md').filter(file => path.dirname(file) === path.join(distDir, 'archive'));
for (const file of issues) {
  const markdown = fs.readFileSync(file, 'utf-8');
  const rendered = renderToStaticMarkup(createElement(Markdown, { urlTransform: url => url }, markdown));
  for (const src of [...startTags(rendered), ...startTags(markdown)].flatMap(imageUrls)) {
    checkImage(src, file);
    if (overrides[src]) checkImage(overrides[src], file);
  }
}

for (const file of ofType('.js', '.css')) {
  for (const [src] of fs.readFileSync(file, 'utf-8').matchAll(BUNDLED_IMAGE)) checkImage(src, file);
}

const where = (found) => `${[...found].slice(0, 3).join(', ')}${found.size > 3 ? ` and ${found.size - 3} more` : ''}`;
const report = (kind, heading) => {
  if (!problems[kind].size) return;
  console.error(`check_csp: ${heading}`);
  for (const [key, found] of problems[kind]) console.error(`  ${key}  (${where(found)})`);
};
report('hashes', 'inline code the CSP in public/_headers would block. Add these hashes:');
report('inline', "inline event handlers, style attributes and javascript: URLs, which the CSP blocks (it has no 'unsafe-inline' or 'unsafe-hashes'). Move them into a script or stylesheet:");
report('images', `images the CSP would block, since img-src in public/_headers doesn't allow their host (img-src ${allowedImages?.join(' ')}). Add the host to img-src, or copy the image into public/img/ and link to that:`);
if (Object.values(problems).some(found => found.size)) process.exit(1);

console.log(`CSP check passed: inline scripts and styles in ${pages.length} pages match a hash, none use style=, on…= or javascript: URLs, and all ${checkedImages.size} image URLs (issues, pages, bundles) are allowed by img-src.`);
