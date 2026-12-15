import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, rmdirSync, cpSync, readFileSync, symlinkSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../../config.js';
import { createLogger } from '../../../core/log.js';
import { createApp } from '../../../core/app.js';
import { openDatabases } from '../../../core/db/index.js';
import { loadModules } from '../../../core/modules.js';
import { main } from '../../../core/setup/index.js';
import { checkSlug, validUrl, readFields, mergeFields } from '../lib/validate.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MODULE = join(REPO, 'modules', 'pages');
let root, app, db, port, admin, user;
const cap = { write: () => true };

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-pages-'));
  for (const d of ['views', 'public', 'i18n', 'packs', 'themes']) cpSync(join(REPO, d), join(root, d), { recursive: true });
  for (const m of ['auth', 'admin']) cpSync(join(REPO, 'modules', m), join(root, 'modules', m), { recursive: true });
  cpSync(MODULE, join(root, 'modules', 'pages'), { recursive: true, filter: (src) => !/[\\/]test([\\/]|$)/.test(src) });
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  // A theme without a "pages" section, a theme that overrides the home template, and a theme with its own template.
  mkdirSync(join(root, 'themes', 'night', 'public'), { recursive: true });
  writeFileSync(join(root, 'themes', 'night', 'theme.json'), JSON.stringify({ name: 'night', title: 'Night', version: '1.0.0' }));
  for (const f of ['site.css', 'admin.css']) writeFileSync(join(root, 'themes', 'night', 'public', f), 'body {}');
  mkdirSync(join(root, 'themes', 'plain', 'public'), { recursive: true });
  writeFileSync(join(root, 'themes', 'plain', 'theme.json'), JSON.stringify({ name: 'plain', title: 'Plain', version: '1.0.0', kind: ['site'] }));
  mkdirSync(join(root, 'themes', 'own', 'views', 'pages'), { recursive: true });
  writeFileSync(join(root, 'themes', 'own', 'theme.json'), JSON.stringify({
    name: 'own', title: 'Own', version: '1.0.0', kind: ['site'],
    pages: { templates: { landing: { title: { en: 'Landing' }, view: 'pages/landing', fields: [{ name: 'slogan', type: 'text', label: { en: 'Slogan' } }] } } },
  }));
  writeFileSync(join(root, 'themes', 'own', 'views', 'pages', 'landing.html'), "{{layout 'base'}}<p class=\"slogan\">{{fields.slogan}}</p>");
  // The module imports ../../core/lang.js: link the real core so the module and the app share one code base.
  symlinkSync(join(REPO, 'core'), join(root, 'core'), 'junction');
  const env = { PORT: '0', SITE_URL: 'http://localhost:1', LANGS: 'en,ru', DEFAULT_LANG: 'en', ADMIN_PASSWORD: 'admin-pass-1' };
  assert.equal(await main(['--yes'], { root, env, stdin: { isTTY: false }, stdout: cap }), 0);
  const config = loadConfig({ root, env: { ...env, TRUST_PROXY: '1' } });
  const log = createLogger({ console: Boolean(process.env.TEST_LOG) });
  db = await openDatabases(config, log);
  app = createApp({ config, log, db, passwordOptions: { log2N: 10 }, loginLimitOptions: { ipMax: 1000, loginFree: 1000 } });
  const modules = await loadModules(app, { dir: config.dirs.modules, coreVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version });
  assert.ok(modules.loaded.includes('pages'), `pages not loaded: ${JSON.stringify(modules.skipped)}`);
  await app.initI18n();
  port = (await app.listen(0, '127.0.0.1')).port;
  await db.sqlite.run('INSERT INTO users (login, password_hash, role, created_at) VALUES (?, ?, ?, ?)', ['alice', await app.hashPassword('long-enough-1'), 'user', Date.now()]);
  admin = await login('admin');
  user = await login('alice');
});

after(async () => {
  await app.close({ grace: 100 });
  rmdirSync(join(root, 'core')); // removes only the link, never the real core
  rmSync(root, { recursive: true, force: true });
  assert.ok(existsSync(join(REPO, 'core', 'app.js')), 'the real core is untouched');
});

// --- helpers ---------------------------------------------------------------------------------------------------
const call = (path, { method = 'GET', form, headers = {} } = {}) => new Promise((resolve, reject) => {
  const data = form ? new URLSearchParams(form).toString() : undefined;
  const req = http.request({ port, host: '127.0.0.1', path, method, headers: { 'Sec-Fetch-Site': 'same-origin', ...(data !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
    const parts = [];
    res.on('data', (c) => parts.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
  });
  req.on('error', reject);
  req.end(data);
});
async function login(name) {
  const r = await call('/login', { method: 'POST', form: { login: name, password: name === 'admin' ? 'admin-pass-1' : 'long-enough-1' } });
  return (r.headers['set-cookie'] ?? []).find((c) => c.startsWith('sid='))?.split(';')[0];
}
const flashCookie = (r) => (r.headers['set-cookie'] ?? []).find((c) => c.startsWith('flash='))?.split(';')[0];
/** Follows a redirect with its flash cookie and returns the page; the toast text is in its HTML. */
const follow = async (r, cookie = admin) => {
  const f = flashCookie(r);
  assert.ok(f, 'the redirect sets a flash cookie');
  return call(r.headers.location, { headers: { Cookie: `${cookie}; ${f}` } });
};
const toast = (page, type, text) => assert.match(page.text, new RegExp(`class="toast ${type}"[^]*?${text}`));
const as = (cookie) => ({ headers: { Cookie: cookie } });
const post = (path, form, cookie = admin) => call(path, { method: 'POST', form, headers: { Cookie: cookie } });
const idFrom = (r) => Number(/\/admin\/pages\/(\d+)\/edit/.exec(r.headers.location)?.[1]);
const make = async (form) => {
  const r = await post('/admin/pages', { slug: '', lang: 'en', template: 'page', title: 'T', published: '1', ...form });
  assert.equal(r.status, 303, `create ${JSON.stringify(form)}: ${r.text.slice(0, 200)}`);
  return idFrom(r);
};
const wipe = () => db.sqlite.run('DELETE FROM pages');
const useTheme = (name) => app.themes.select('site', name);

// --- unit: validation ------------------------------------------------------------------------------------------
test('slugs: the format, reserved words, language codes and routes of other modules', () => {
  const ctx = { routePaths: ['/', '/files', '/shop/:id', '/:lang'], langs: ['en', 'ru'] };
  assert.equal(checkSlug('', ctx), null, 'the empty slug is the home page');
  for (const ok of ['about', 'about-us', 'a', '2024', 'x'.repeat(64), 'about2']) assert.equal(checkSlug(ok, ctx), null, ok);
  for (const bad of ['About', '-x', 'a b', 'a/b', 'a.b', 'x'.repeat(65), 'ä', '../x', 'a_b']) assert.equal(checkSlug(bad, ctx), 'bad_slug', bad);
  for (const reserved of ['api', 'admin', 'login', 'files', 'health', 'themes', 'scheduler', 'ws', 'en', 'ru', 'de', 'zz', 'faq', 'abc', 'shop', 'sitemap']) assert.equal(checkSlug(reserved, ctx), 'reserved', reserved);
});

test('urls: relative paths and http, https, mailto only', () => {
  for (const ok of ['', '/about', '/a?x=1#y', '#top', 'https://example.com/x', 'http://example.com', 'mailto:me@example.com']) assert.ok(validUrl(ok), ok);
  for (const bad of ['//evil.example', 'javascript:alert(1)', 'JaVaScript:alert(1)', 'data:text/html,x', 'ftp://x.example', 'about', 'https://', '/a b', '/a\\b', 'java\nscript:x', 'mailto:']) assert.ok(!validUrl(bad), bad);
});

test('fields: cleaning by type, limits and merging with hidden fields', () => {
  const tpl = { fields: [{ name: 'a', type: 'text' }, { name: 'b', type: 'textarea' }, { name: 'c', type: 'html' }, { name: 'd', type: 'url' }] };
  const r = readFields(tpl, { f_a: ' one\ntwo\u0000 ', f_b: ' x\r\ny\u0001 ', f_c: '<b>z</b>\n', f_d: '/ok' });
  assert.deepEqual(r.fields, { a: 'one two', b: 'x\ny', c: '<b>z</b>\n', d: '/ok' });
  assert.equal(r.error, null);
  assert.equal(readFields(tpl, { f_d: 'javascript:x' }).error, 'bad_url');
  assert.equal(readFields(tpl, { f_c: 'x'.repeat(100 * 1024 + 1) }).error, 'field_long');
  assert.equal(readFields(tpl, { f_c: 'x'.repeat(100 * 1024) }).error, null);
  assert.deepEqual(readFields(tpl, { f_a: ['x', 'y'] }).fields.a, '', 'repeated keys are not accepted');
  const merged = mergeFields({ fields: [{ name: 'a' }] }, { a: 'old', gone: 'kept' }, { a: 'new' });
  assert.deepEqual(JSON.parse(merged.json), { a: 'new', gone: 'kept' }, 'fields of another template are kept');
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`o${i}`, 'v']));
  assert.equal(Object.keys(JSON.parse(mergeFields({ fields: [{ name: 'a' }] }, many, { a: '' }).json)).length, 50, 'at most 50 names');
  const big = { fields: Array.from({ length: 11 }, (_, i) => ({ name: `f${i}` })) };
  assert.equal(mergeFields(big, {}, Object.fromEntries(big.fields.map((f) => [f.name, 'x'.repeat(100 * 1024)]))).error, 'too_big');
});

// --- migration and loading -------------------------------------------------------------------------------------
test('the migration creates the table with the unique slug and language pair', async () => {
  const cols = (await db.sqlite.all('PRAGMA table_info(pages)')).map((c) => c.name);
  assert.deepEqual(cols, ['id', 'slug', 'lang', 'title', 'description', 'template', 'fields', 'published', 'created_at', 'updated_at', 'show_in_menu', 'menu_order', 'menu_title']);
  const id = await make({ slug: 'dup-page' });
  assert.ok(id > 0);
  const again = await post('/admin/pages', { slug: 'dup-page', lang: 'en', template: 'page', title: 'X' });
  assert.equal(again.status, 409);
  assert.match(again.text, /already exists/);
  assert.equal((await make({ slug: 'dup-page', lang: 'ru' })) > 0, true, 'the same slug in another language is fine');
  await wipe();
});

// --- admin: access and CRUD ------------------------------------------------------------------------------------
test('admin access: a guest is redirected, a user gets 403, the menu links to the pages', async () => {
  for (const p of ['/admin/pages', '/admin/pages/new', '/admin/pages/1/edit', '/admin/pages/1/preview', '/admin/pages/1/delete']) {
    const g = await call(p);
    assert.equal(g.status, 302, p);
    assert.match(g.headers.location, /^\/login\?next=/);
    assert.equal((await call(p, as(user))).status, 403, p);
  }
  for (const p of ['/admin/pages', '/admin/pages/1', '/admin/pages/1/delete', '/admin/pages/1/duplicate']) {
    assert.equal((await post(p, { slug: 'x' }, user)).status, 403, p);
  }
  const list = await call('/admin/pages', as(admin));
  assert.equal(list.status, 200);
  assert.match(list.text, /href="\/admin\/pages"[^>]*>Pages</);
  assert.match((await call('/admin/log', as(admin))).text, /href="\/admin\/pages"/, 'the link is on the other admin pages too');
  assert.match(list.headers['x-robots-tag'], /noindex/);
  assert.deepEqual(app.adminLinks.filter((l) => l.href === '/admin/pages'), [{ href: '/admin/pages', key: 'pages.nav', section: 'content' }], 'the link carries its menu section');
});

test('create, edit, publish, delete: forms, audit log and messages', async () => {
  await wipe();
  const form = await call('/admin/pages/new?template=page', as(admin));
  assert.equal(form.status, 200);
  for (const name of ['slug', 'lang', 'template', 'title', 'description', 'published', 'f_body']) assert.match(form.text, new RegExp(`name="${name}"`), name);
  const home = await call('/admin/pages/new?template=home', as(admin));
  for (const name of ['f_hero_title', 'f_hero_text', 'f_button_text', 'f_button_url']) assert.match(home.text, new RegExp(`name="${name}"`), name);
  assert.match(home.text, /Heading/);

  const id = await make({ slug: 'about', title: 'About us', description: 'All about us', f_body: '<p>Hello</p>', published: '' });
  const row = await db.sqlite.get('SELECT * FROM pages WHERE id = ?', [id]);
  assert.deepEqual([row.slug, row.lang, row.title, row.template, row.published, row.description], ['about', 'en', 'About us', 'page', 0, 'All about us']);
  assert.deepEqual(JSON.parse(row.fields), { body: '<p>Hello</p>' });
  const edit = await call(`/admin/pages/${id}/edit`, as(admin));
  assert.match(edit.text, /value="about"/);
  assert.doesNotMatch(edit.text, /class="toast/);
  assert.match(edit.text, /&lt;p&gt;Hello&lt;\/p&gt;/, 'the stored HTML is escaped inside the textarea');
  assert.match((await call('/admin/pages', as(admin))).text, /About us/);

  const upd = await post(`/admin/pages/${id}`, { slug: 'about', lang: 'en', template: 'page', title: 'About', published: '1', f_body: '<p>New</p>' });
  assert.equal(upd.status, 303);
  assert.equal((await db.sqlite.get('SELECT published, title FROM pages WHERE id = ?', [id])).published, 1);
  assert.equal((await post(`/admin/pages/${id}`, { slug: 'about', lang: 'en', template: 'page', title: 'About', published: '1', f_body: '<p>New</p>' })).status, 303);
  assert.equal((await post(`/admin/pages/${id}`, { slug: 'about', lang: 'en', template: 'page', title: 'About', f_body: 'x' })).status, 303);

  const confirm = await call(`/admin/pages/${id}/delete`, as(admin));
  assert.equal(confirm.status, 200);
  assert.match(confirm.text, new RegExp(`action="/admin/pages/${id}/delete"`));
  assert.ok(await db.sqlite.get('SELECT 1 FROM pages WHERE id = ?', [id]), 'a GET does not delete');
  const del = await post(`/admin/pages/${id}/delete`, {});
  assert.equal(del.headers.location, '/admin/pages');
  toast(await follow(del), 'ok', 'Page deleted\.');
  assert.equal(await db.sqlite.get('SELECT 1 FROM pages WHERE id = ?', [id]), undefined);

  const actions = (await db.sqlite.all("SELECT action, target FROM audit_log WHERE action LIKE 'pages.%' AND target = ? ORDER BY id", [String(id)])).map((l) => l.action);
  assert.deepEqual(actions, ['pages.create', 'pages.update', 'pages.publish', 'pages.update', 'pages.update', 'pages.unpublish', 'pages.delete']);
  for (const r of [await post('/admin/pages/999/delete', {}), await post('/admin/pages/abc/delete', {}), await call('/admin/pages/999/edit', as(admin))]) {
    assert.equal(r.headers.location, '/admin/pages');
    toast(await follow(r), 'error', 'Page not found\.');
  }
  // An old ?msg= URL shows nothing; the failure path above showed an error toast.
  assert.doesNotMatch((await call('/admin/pages?msg=ok', as(admin))).text, /class="toast/);
});

test('validation: every refusal shows the form again with what was typed', async () => {
  await wipe();
  const base = { slug: 'valid-slug', lang: 'en', template: 'page', title: 'T' };
  const cases = [
    [{ slug: 'Bad Slug' }, 'address may contain only'],
    [{ slug: 'admin' }, 'reserved'], [{ slug: 'login' }, 'reserved'], [{ slug: 'files' }, 'reserved'], [{ slug: 'en' }, 'reserved'], [{ slug: 'zz' }, 'reserved'],
    [{ lang: 'de' }, 'Unknown language'], [{ template: 'nope' }, 'Unknown template'], [{ title: '  ' }, 'The title is required'],
    [{ title: 'x'.repeat(201) }, 'too long'], [{ description: 'x'.repeat(301) }, 'too long'],
    [{ f_body: 'x'.repeat(100 * 1024 + 1) }, 'too long'],
  ];
  for (const [over, text] of cases) {
    const r = await post('/admin/pages', { ...base, title: 'Kept title', ...over });
    assert.equal(r.status, 400, JSON.stringify(over).slice(0, 80));
    assert.ok(r.text.includes(text), `${JSON.stringify(over).slice(0, 60)}: ${text}`);
    if (over.title === undefined) assert.match(r.text, /value="Kept title"/, 'typed values stay');
  }
  const bad = await post('/admin/pages', { slug: 'u', lang: 'en', template: 'home', title: 'T', f_button_url: 'javascript:alert(1)' });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /relative path/);
  assert.equal((await db.sqlite.get('SELECT COUNT(*) AS n FROM pages')).n, 0, 'nothing was stored');
  // The total size: 11 fields of 100 KB do not fit in 1 MB, a template with 11 fields is simulated by a custom theme in the unit test above.
  const big = await post('/admin/pages', { ...base, f_body: 'a'.repeat(100 * 1024) });
  assert.equal(big.status, 303);
  await wipe();
});

test('the stored page keeps the typed text safe: a title with markup is escaped in the admin and on the site', async () => {
  await wipe();
  const id = await make({ slug: 'xss-page', title: '<script>alert(1)</script>', description: '"><img src=x>', f_body: 'b' });
  assert.ok(id);
  const edit = await call(`/admin/pages/${id}/edit`, as(admin));
  assert.ok(!edit.text.includes('<script>alert(1)</script>'));
  assert.match(edit.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  const site = await call('/en/xss-page');
  assert.equal(site.status, 200);
  assert.ok(!site.text.includes('<script>alert(1)</script>'));
  assert.ok(!site.text.includes('<img src=x>'));
  await wipe();
});

test('duplicate to another language: a draft copy, no overwrite, bad languages refused', async () => {
  await wipe();
  const id = await make({ slug: 'dupe', title: 'Original', f_body: '<p>Body</p>' });
  const copy = await post(`/admin/pages/${id}/duplicate`, { lang: 'ru' });
  assert.equal(copy.status, 303);
  assert.match(copy.headers.location, /^\/admin\/pages\/\d+\/edit$/);
  toast(await follow(copy), 'ok', 'Copied as a draft');
  const row = await db.sqlite.get('SELECT * FROM pages WHERE id = ?', [idFrom(copy)]);
  assert.deepEqual([row.slug, row.lang, row.title, row.published, row.fields], ['dupe', 'ru', 'Original', 0, '{"body":"<p>Body</p>"}']);
  for (const [lang, text] of [['ru', 'already exists'], ['en', 'Choose another language'], ['de', 'Unknown language']]) {
    toast(await follow(await post(`/admin/pages/${id}/duplicate`, { lang })), 'error', text);
  }
  assert.match((await call(`/admin/pages/${id}/edit`, as(admin))).text, /action="\/admin\/pages\/\d+\/duplicate"/);
  await wipe();
});

// --- public pages ----------------------------------------------------------------------------------------------
test('a published page is served in its language; missing language, unpublished and unknown slugs are 404', async () => {
  await wipe();
  await make({ slug: 'about', title: 'About us', description: 'Meta text', f_body: '<p class="x">Hello <b>there</b></p>' });
  await make({ slug: 'draft', title: 'Draft', published: '' });
  await make({ slug: 'only-ru', lang: 'ru', title: 'Russian only' });
  const r = await call('/en/about');
  assert.equal(r.status, 200);
  assert.match(r.text, /<title>About us<\/title>/);
  assert.match(r.text, /<meta name="description" content="Meta text">/);
  assert.match(r.text, /<p class="x">Hello <b>there<\/b><\/p>/, 'the html field is output raw');
  assert.match(r.text, /<h1>About us<\/h1>/);
  assert.equal((await call('/en/about', { method: 'HEAD' })).status, 200);
  assert.equal((await call('/ru/about')).status, 404, 'no silent fallback to another language');
  assert.equal((await call('/en/draft')).status, 404);
  assert.equal((await call('/ru/draft')).status, 404);
  assert.equal((await call('/en/draft', as(admin))).status, 404, 'even for an admin: the preview is separate');
  assert.equal((await call('/en/nothing')).status, 404);
  assert.equal((await call('/en/only-ru')).status, 404);
  assert.equal((await call('/ru/only-ru')).status, 200);
  assert.equal((await call('/en/about/')).status, 301);
  assert.equal((await call('/en/about', { method: 'POST', form: { a: 'b' } })).status, 404, 'only GET and HEAD show pages');
  assert.equal((await call('/about')).status, 404, 'unprefixed paths are not pages');
  assert.equal((await call('/en/About')).status, 404);
  assert.equal((await call('/en/a%2fb')).status, 404);
  await wipe();
});

test('hreflang lists only the languages that have the page, and the language switcher too', async () => {
  await wipe();
  await make({ slug: 'both', title: 'Both' });
  await make({ slug: 'both', lang: 'ru', title: 'Oba' });
  await make({ slug: 'single', title: 'Single' });
  const both = (await call('/en/both')).text;
  assert.match(both, /hreflang="ru" href="http:\/\/localhost:1\/ru\/both"/);
  assert.match(both, /hreflang="en" href="http:\/\/localhost:1\/en\/both"/);
  const single = (await call('/en/single')).text;
  assert.match(single, /hreflang="en"/);
  assert.ok(!/hreflang="ru"/.test(single));
  assert.ok(!/href="\/ru\/single"/.test(single), 'no switcher link to a missing translation');
  assert.match(single, /<link rel="canonical" href="http:\/\/localhost:1\/en\/single">/);
  await wipe();
});

test('the sitemap lists published pages with alternates only for their languages', async () => {
  await wipe();
  await make({ slug: 'both', title: 'Both' });
  await make({ slug: 'both', lang: 'ru', title: 'Oba' });
  await make({ slug: 'single', title: 'Single' });
  await make({ slug: 'hidden', title: 'Hidden', published: '' });
  // The core caches the sitemap for a minute; this is the first request for it in this test file.
  const xml = (await call('/sitemap.xml')).text;
  assert.match(xml, /<loc>http:\/\/localhost:1\/en<\/loc>/, 'the home route stays');
  assert.match(xml, /<loc>http:\/\/localhost:1\/ru\/both<\/loc>/);
  assert.match(xml, /<loc>http:\/\/localhost:1\/en\/both<\/loc>/);
  assert.match(xml, /<loc>http:\/\/localhost:1\/en\/single<\/loc>/);
  assert.match(xml, /hreflang="ru" href="http:\/\/localhost:1\/ru\/both"/);
  assert.ok(!/\/ru\/single/.test(xml), 'no alternate for a language without the page');
  assert.ok(!/hidden/.test(xml), 'drafts are not listed');
  await wipe();
});

// --- home page -------------------------------------------------------------------------------------------------
test('the home page: the stock one without a published page, then the page of the request language', async () => {
  await wipe();
  const stock = await call('/en');
  assert.equal(stock.status, 200);
  assert.match(stock.text, /class="hero"/);
  await make({ slug: '', template: 'home', title: 'Welcome', f_hero_title: 'Hello <world>', f_hero_text: 'Line one\nLine two', f_button_text: 'Go', f_button_url: '/en/about' });
  const home = await call('/en');
  assert.equal(home.status, 200);
  assert.match(home.text, /<title>Welcome<\/title>/);
  assert.match(home.text, /<h1>Hello &lt;world&gt;<\/h1>/, 'text fields are escaped');
  assert.match(home.text, /<p class="lead pre">Line one\nLine two<\/p>/);
  assert.match(home.text, /<a class="button big" href="\/en\/about">Go<\/a>/);
  assert.equal((await call('/en', { method: 'HEAD' })).status, 200);
  const ru = await call('/ru');
  assert.match(ru.text, /class="hero"/);
  assert.ok(!ru.text.includes('Hello'), 'a language without a published home page keeps the stock home');
  await db.sqlite.run('UPDATE pages SET published = 0');
  assert.ok(!(await call('/en')).text.includes('Hello &lt;world&gt;'), 'unpublished: the stock home again');
  await wipe();
});

test('a url field cannot carry a script: javascript links are refused on save and neutralised by the engine', async () => {
  await wipe();
  await make({ slug: '', template: 'home', title: 'W', f_hero_title: 'H', f_button_text: 'Go', f_button_url: 'https://example.com/x?a=1&b=2' });
  assert.match((await call('/en')).text, /href="https:\/\/example\.com\/x\?a=1&amp;b=2"/);
  // A value written to the database by other means is still checked by the template engine.
  await db.sqlite.run("UPDATE pages SET fields = ?", [JSON.stringify({ hero_title: 'H', button_text: 'Go', button_url: 'javascript:alert(1)' })]);
  const html = (await call('/en')).text;
  assert.ok(!/javascript:/i.test(html));
  await wipe();
});

// --- unaffected routes -----------------------------------------------------------------------------------------
test('routes, static files and service paths are never taken over by a page', async () => {
  await wipe();
  // Pages that would collide are impossible to create, so the database is written directly to prove the routing.
  const now = Date.now();
  for (const slug of ['login', 'admin', 'health', 'themes', 'files', 'css', 'robots', 'favicon-ico']) {
    for (const lang of ['en', 'ru']) await db.sqlite.run("INSERT INTO pages (slug, lang, title, template, fields, published, created_at, updated_at) VALUES (?, ?, 'PAGE-TAKEOVER', 'page', '{}', 1, ?, ?)", [slug, lang, now, now]);
  }
  const login = await call('/login');
  assert.equal(login.status, 200);
  assert.ok(!login.text.includes('PAGE-TAKEOVER'));
  assert.equal((await call('/en/login')).status, 301, 'the prefix of a lang:false route still redirects');
  assert.equal((await call('/admin', as(admin))).status, 200);
  assert.ok(!(await call('/admin', as(admin))).text.includes('PAGE-TAKEOVER'));
  assert.equal((await call('/admin')).status, 302);
  const health = await call('/health');
  assert.equal(health.status, 200);
  assert.match(health.text, /"status":"ok"/);
  const css = await call('/themes/default/site.css');
  assert.equal(css.status, 200);
  assert.match(css.text, /--bg/);
  assert.equal((await call('/themes/default/nothing.css')).status, 404);
  assert.equal((await call('/robots.txt')).status, 200);
  assert.match((await call('/robots.txt')).text, /Sitemap:/);
  assert.equal((await call('/sitemap.xml')).status, 200);
  assert.match((await call('/sitemap.xml')).headers['content-type'], /xml/);
  assert.equal((await call('/css/nothing.css')).status, 404);
  assert.ok(!(await call('/css/nothing.css')).text.includes('PAGE-TAKEOVER'));
  assert.equal((await call('/favicon.ico')).status, 404);
  assert.ok(!(await call('/favicon.ico')).text.includes('PAGE-TAKEOVER'));
  assert.equal((await call('/logo.png')).status, 404, 'an unprefixed unknown path is a plain 404, not a redirect');
  // A prefixed path that matches a route is still handled by the route, never by the page of the same slug.
  assert.equal((await call('/en/health')).status, 301, 'the route redirects to /health, the page of that slug is never reached');
  await wipe();
});

// --- preview ---------------------------------------------------------------------------------------------------
test('the preview shows any page in its language, with the site theme, for admins only', async () => {
  await wipe();
  const id = await make({ slug: 'secret', lang: 'ru', title: 'Draft RU', published: '', f_body: '<p>Preview body</p>' });
  const r = await call(`/admin/pages/${id}/preview`, as(admin));
  assert.equal(r.status, 200);
  assert.match(r.text, /<title>Draft RU<\/title>/);
  assert.match(r.text, /<p>Preview body<\/p>/);
  assert.match(r.text, /<html lang="ru"/);
  assert.match(r.text, /\/themes\/default\/site\.css/, 'the site theme, not the admin one');
  assert.match(r.headers['x-robots-tag'], /noindex/);
  assert.equal((await call('/ru/secret')).status, 404, 'still not public');
  assert.equal((await call(`/admin/pages/${id}/preview`, as(user))).status, 403);
  assert.equal((await call(`/admin/pages/${id}/preview`)).status, 302);
  assert.equal((await call('/admin/pages/9999/preview', as(admin))).headers.location, '/admin/pages');
  await wipe();
});

// --- themes ----------------------------------------------------------------------------------------------------
test('theme switch: a theme without views inherits the templates, a theme without the section falls back, an own template is offered', async () => {
  await wipe();
  try {
    await useTheme('night');
    assert.match((await call('/admin/pages/new?template=home', as(admin))).text, /name="f_hero_title"/, 'night inherits the default templates');
    await make({ slug: 'dark-page', title: 'Dark page', f_body: '<p>In dark</p>' });
    const page = await call('/en/dark-page');
    assert.match(page.text, /\/themes\/night\/site\.css/);
    assert.match(page.text, /<p>In dark<\/p>/);

    await useTheme('plain');
    const plain = await call('/en/dark-page');
    assert.equal(plain.status, 200, 'a theme without a pages section: the default templates and views');
    assert.match(plain.text, /\/themes\/plain\/site\.css/);

    await useTheme('own');
    const form = await call('/admin/pages/new', as(admin));
    assert.match(form.text, /<option value="landing"/);
    assert.match(form.text, /<option value="home"/, 'the default templates are still offered');
    const id = await make({ slug: 'land', template: 'landing', title: 'Land', f_slogan: 'Just <do> it' });
    const land = await call('/en/land');
    assert.match(land.text, /<p class="slogan">Just &lt;do&gt; it<\/p>/);

    // The theme changes back: the page keeps its template key, which is gone. The page is not rendered (404)
    // and the admin shows a warning instead of crashing.
    await useTheme('default');
    assert.equal((await call('/en/land')).status, 404, 'a template the theme lacks is not rendered with another one');
    const edit = await call(`/admin/pages/${id}/edit`, as(admin));
    assert.equal(edit.status, 200);
    assert.match(edit.text, /not available in the current theme/);
    assert.match(edit.text, /name="f_hero_title"/, 'the fields of the first available template are shown');
    // Saving with another template keeps the values of the fields that are no longer shown.
    assert.equal((await post(`/admin/pages/${id}`, { slug: 'land', lang: 'en', template: 'page', title: 'Land', published: '1', f_body: '<p>Now</p>' })).status, 303);
    assert.equal((await call('/en/land')).status, 200, 'renderable again after choosing an available template');
    assert.deepEqual(JSON.parse((await db.sqlite.get('SELECT fields FROM pages WHERE id = ?', [id])).fields), { body: '<p>Now</p>', slogan: 'Just <do> it' });
    assert.match((await call(`/admin/pages/${id}/edit`, as(admin))).text, /name="f_body"/);
    assert.ok(!/name="f_slogan"/.test((await call(`/admin/pages/${id}/edit`, as(admin))).text), 'hidden');
  } finally {
    await useTheme('default');
    await wipe();
  }
});

test('labels come from the theme in the admin language, falling back to English and then the field name', async () => {
  const ru = await call('/admin/pages/new?template=home', { headers: { Cookie: `${admin}; lang=ru` } });
  assert.match(ru.text, /Heading/, 'the theme has only English labels');
  assert.match(ru.text, /<html lang="ru"/);
});

// --- review fixes ----------------------------------------------------------------------------------------------
const rawPost = (path, form, headers = {}) => new Promise((resolve, reject) => {
  const data = new URLSearchParams(form).toString();
  const req = http.request({ port, host: '127.0.0.1', path, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(data), Cookie: admin, ...headers } }, (res) => {
    res.resume(); res.on('end', () => resolve(res.statusCode));
  });
  req.on('error', reject);
  req.end(data);
});

test('a missing theme view file never gives a 500: the stock home page or a 404', async () => {
  await wipe();
  const dir = join(root, 'themes', 'ghost');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'theme.json'), JSON.stringify({ name: 'ghost', title: 'Ghost', version: '1.0.0', kind: ['site'], pages: { templates: { phantom: { title: { en: 'Phantom' }, view: 'pages/phantom', fields: [] } } } }));
  app.themes.rescan();
  try {
    await useTheme('ghost');
    await make({ slug: '', template: 'phantom', title: 'Home' });
    await make({ slug: 'boo-page', template: 'phantom', title: 'Boo' });
    assert.equal((await call('/en/boo-page')).status, 404);
    const home = await call('/en');
    assert.equal(home.status, 200);
    assert.match(home.text, /class="hero"/, 'the stock home page');
    assert.equal((await call(`/admin/pages/${(await db.sqlite.get("SELECT id FROM pages WHERE slug = 'boo-page'")).id}/preview`, as(admin))).status, 303, 'the preview says there is nothing to render');
  } finally {
    await useTheme('default');
    await wipe();
  }
});

test('shadowed pages are marked in the admin list', async () => {
  await wipe();
  const now = Date.now();
  await db.sqlite.run("INSERT INTO pages (slug, lang, title, template, fields, published, created_at, updated_at) VALUES ('files', 'en', 'Shadowed', 'page', '{}', 1, ?, ?), ('fine-page', 'en', 'Fine', 'page', '{}', 1, ?, ?), ('abc', 'ru', 'Abc', 'page', '{}', 0, ?, ?)", [now, now, now, now, now, now]);
  const html = (await call('/admin/pages', as(admin))).text;
  const rows = html.split('<tr>').filter((r) => /Shadowed|Fine|Abc/.test(r));
  assert.equal(rows.length, 3);
  assert.match(rows.find((r) => r.includes('Shadowed')), /shadowed: a route/);
  assert.ok(!/shadowed: a route/.test(rows.find((r) => r.includes('Fine'))));
  assert.ok(!/shadowed: a route/.test(rows.find((r) => r.includes('Abc'))), 'drafts are not flagged');
  await wipe();
});

test('one template select; the reload button keeps typed values and saves nothing', async () => {
  await wipe();
  const form = (await call('/admin/pages/new?template=page', as(admin))).text;
  assert.equal((form.match(/<select[^>]*name="template"/g) ?? []).length, 1);
  assert.match(form, /name="reload" value="1"/);
  const r = await post('/admin/pages', { reload: '1', slug: 'typed', lang: 'en', template: 'home', title: 'Typed title', description: 'Typed desc', f_hero_title: 'Kept heading', f_body: 'dropped' });
  assert.equal(r.status, 200);
  assert.match(r.text, /Nothing is saved yet/);
  assert.match(r.text, /value="Typed title"/);
  assert.match(r.text, /value="Kept heading"/);
  assert.match(r.text, /name="f_button_url"/, 'fields of the chosen template');
  assert.ok(!/name="f_body"/.test(r.text));
  assert.equal((await db.sqlite.get('SELECT COUNT(*) AS n FROM pages')).n, 0);
  const id = await make({ slug: 'swap', title: 'Swap', f_body: '<p>stored</p>' });
  const e = await post(`/admin/pages/${id}`, { reload: '1', slug: 'swap', lang: 'en', template: 'home', title: 'Changed', f_hero_title: 'H' });
  assert.match(e.text, /value="Changed"/);
  assert.equal((await db.sqlite.get('SELECT title FROM pages WHERE id = ?', [id])).title, 'Swap', 'not saved');
  await wipe();
});

test('the list is paginated, 50 per page', async () => {
  await wipe();
  const now = Date.now();
  for (let i = 0; i < 120; i++) await db.sqlite.run("INSERT INTO pages (slug, lang, title, template, fields, published, created_at, updated_at) VALUES (?, 'en', ?, 'page', '{}', 0, ?, ?)", [`p${String(i).padStart(3, '0')}-x`, `Title ${i}`, now, now]);
  const rows = (html) => (html.match(/\/edit"/g) ?? []).length;
  const one = (await call('/admin/pages', as(admin))).text;
  assert.equal(rows(one), 50);
  assert.match(one, /href="\?page=2"/);
  assert.equal(rows((await call('/admin/pages?page=3', as(admin))).text), 20);
  assert.ok(!/href="\?page=4"/.test((await call('/admin/pages?page=3', as(admin))).text));
  assert.equal(rows((await call('/admin/pages?page=abc', as(admin))).text), 50, 'a bad page number means page 1');
  await wipe();
});

test('CSRF: a POST without Origin, Referer and Sec-Fetch-Site is rejected', async () => {
  await wipe();
  const form = { slug: 'csrf-x', lang: 'en', template: 'page', title: 'T' };
  assert.equal(await rawPost('/admin/pages', form), 403);
  assert.equal(await rawPost('/admin/pages', form, { 'Sec-Fetch-Site': 'cross-site' }), 403);
  assert.equal((await db.sqlite.get('SELECT COUNT(*) AS n FROM pages')).n, 0);
  assert.equal(await rawPost('/admin/pages', form, { 'Sec-Fetch-Site': 'same-origin' }), 303);
  await wipe();
});

test('two concurrent creates of the same slug and language: one succeeds, one gets 409', async () => {
  await wipe();
  const form = { slug: 'race', lang: 'en', template: 'page', title: 'T' };
  const codes = (await Promise.all([post('/admin/pages', form), post('/admin/pages', form)])).map((r) => r.status).sort();
  assert.deepEqual(codes, [303, 409]);
  assert.equal((await db.sqlite.get("SELECT COUNT(*) AS n FROM pages WHERE slug = 'race'")).n, 1);
  await wipe();
});

// --- site menu -------------------------------------------------------------------------------------------------
const menuLinks = (html) => [...(/<nav class="site-menu"[^>]*>(.*?)<\/nav>/s.exec(html)?.[1] ?? '').matchAll(/<a href="([^"]*)"( aria-current="page")?>([^<]*)<\/a>/g)].map((m) => `${m[3]}|${m[1]}${m[2] ? '|current' : ''}`);

test('the menu: order, language, drafts, shadowed pages, home entry, label and title fallback, current page', async () => {
  await wipe();
  await make({ slug: 'zeta', title: 'Zeta', show_in_menu: '1', menu_order: '2' });
  await make({ slug: 'alpha', title: 'Alpha', show_in_menu: '1', menu_order: '2' });
  await make({ slug: 'first', title: 'First page', show_in_menu: '1', menu_order: '1', menu_title: 'Start <here>' });
  await make({ slug: 'plain', title: 'Plain, not in menu' });
  await make({ slug: 'drafty', title: 'Draft', published: '', show_in_menu: '1' });
  await make({ slug: 'russian', lang: 'ru', title: 'Only RU', show_in_menu: '1' });
  await make({ slug: '', template: 'home', title: 'Home page', show_in_menu: '1', menu_order: '0', f_hero_title: 'H' });
  const now = Date.now();
  await db.sqlite.run("INSERT INTO pages (slug, lang, title, template, fields, published, show_in_menu, created_at, updated_at) VALUES ('files', 'en', 'Shadowed', 'page', '{}', 1, 1, ?, ?)", [now, now]);
  const html = (await call('/en/alpha')).text;
  assert.deepEqual(menuLinks(html), ['Home page|/en', 'Start &lt;here&gt;|/en/first', 'Alpha|/en/alpha|current', 'Zeta|/en/zeta']);
  assert.deepEqual(menuLinks((await call('/en')).text).slice(0, 1), ['Home page|/en|current']);
  assert.deepEqual(menuLinks((await call('/ru/russian')).text), ['Only RU|/ru/russian|current']);
  assert.ok(!(await call('/admin', as(admin))).text.includes('site-menu'), 'the admin has no site menu');
  assert.match((await call('/admin/pages', as(admin))).text, /in menu \(2\)/);
  await wipe();
});

test('no menu items: no nav element', async () => {
  await wipe();
  assert.ok(!(await call('/en')).text.includes('class="site-menu"'), 'no items: no nav');
  await wipe();
});

test('menu fields: validated on save, kept on reload, copy to another language is not in the menu', async () => {
  await wipe();
  const base = { slug: 'mf-page', lang: 'en', template: 'page', title: 'T' };
  for (const [over, text] of [[{ menu_order: '1000' }, 'whole number from 0 to 999'], [{ menu_order: '-1' }, 'whole number'], [{ menu_order: 'x' }, 'whole number'], [{ menu_order: '1.5' }, 'whole number'], [{ menu_title: 'x'.repeat(61) }, 'menu label is too long']]) {
    const r = await post('/admin/pages', { ...base, ...over });
    assert.equal(r.status, 400, JSON.stringify(over));
    assert.ok(r.text.includes(text), JSON.stringify(over));
  }
  const keep = await post('/admin/pages', { ...base, reload: '1', show_in_menu: '1', menu_order: '7', menu_title: 'Typed label' });
  assert.match(keep.text, /name="show_in_menu" value="1" checked="checked"/);
  assert.match(keep.text, /name="menu_order" value="7"/);
  assert.match(keep.text, /name="menu_title" value="Typed label"/);
  const id = await make({ ...base, show_in_menu: '1', menu_order: '', menu_title: '  Label  ' });
  const row = await db.sqlite.get('SELECT show_in_menu, menu_order, menu_title FROM pages WHERE id = ?', [id]);
  assert.deepEqual({ ...row }, { show_in_menu: 1, menu_order: 0, menu_title: 'Label' });
  const copy = await post(`/admin/pages/${id}/duplicate`, { lang: 'ru' });
  assert.equal((await db.sqlite.get('SELECT show_in_menu FROM pages WHERE id = ?', [idFrom(copy)])).show_in_menu, 0);
  await post(`/admin/pages/${id}`, { ...base, published: '1' });
  assert.equal((await db.sqlite.get('SELECT show_in_menu FROM pages WHERE id = ?', [id])).show_in_menu, 0, 'an unchecked box turns it off');
  await wipe();
});
