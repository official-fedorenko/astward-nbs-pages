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

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MODULE = join(REPO, 'modules', 'pages');
let root, app, db, port, admin, user;
const cap = { write: () => true };

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'nbs-pages1-'));
  for (const d of ['views', 'public', 'i18n', 'packs', 'themes']) cpSync(join(REPO, d), join(root, d), { recursive: true });
  for (const m of ['auth', 'admin']) cpSync(join(REPO, 'modules', m), join(root, 'modules', m), { recursive: true });
  cpSync(MODULE, join(root, 'modules', 'pages'), { recursive: true, filter: (src) => !/[\\/]test([\\/]|$)/.test(src) });
  cpSync(join(REPO, 'package.json'), join(root, 'package.json'));
  // A theme without a "pages" section, a theme that overrides the home template, and a theme with its own template.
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
  const env = { PORT: '0', SITE_URL: 'http://localhost:1', LANGS: 'en', DEFAULT_LANG: 'en', ADMIN_PASSWORD: 'admin-pass-1' };
  assert.equal(await main(['--yes'], { root, env, stdin: { isTTY: false }, stdout: cap }), 0);
  const config = loadConfig({ root, env: { ...env, TRUST_PROXY: '1' } });
  const log = createLogger({ console: Boolean(process.env.TEST_LOG) });
  db = await openDatabases(config, log);
  app = createApp({ config, log, db, passwordOptions: { log2N: 10 }, loginLimitOptions: { ipMax: 1000, loginFree: 1000 } });
  const modules = await loadModules(app, { dir: config.dirs.modules, coreVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version });
  assert.ok(modules.loaded.includes('pages'), `pages not loaded: ${JSON.stringify(modules.skipped)}`);
  await app.initI18n();
  port = (await app.listen(0, '127.0.0.1')).port;
  admin = await login('admin');
});

after(async () => {
  await app.close({ grace: 100 });
  rmdirSync(join(root, 'core')); // removes only the link, never the real core
  rmSync(root, { recursive: true, force: true });
  assert.ok(existsSync(join(REPO, 'core', 'app.js')), 'the real core is untouched');
});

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
  const r = await call('/login', { method: 'POST', form: { login: name, password: 'admin-pass-1' } });
  return (r.headers['set-cookie'] ?? []).find((c) => c.startsWith('sid='))?.split(';')[0];
}
const post = (path, form) => call(path, { method: 'POST', form, headers: { Cookie: admin } });

test('one language: no prefix; pages at /<slug>, the home page at /, routes and static files untouched', async () => {
  assert.match((await call('/')).text, /class="hero"/, 'the stock home page');
  const a = await post('/admin/pages', { slug: 'about', lang: 'en', template: 'page', title: 'About', published: '1', f_body: '<p>Hi</p>' });
  assert.equal(a.status, 303);
  assert.equal((await post('/admin/pages', { slug: '', lang: 'en', template: 'home', title: 'Welcome', published: '1', f_hero_title: 'Hello' })).status, 303);
  const page = await call('/about');
  assert.equal(page.status, 200);
  assert.match(page.text, /<title>About<\/title>/);
  assert.ok(!/hreflang/.test(page.text), 'no alternates with one language');
  assert.match((await call('/')).text, /<h1>Hello<\/h1>/);
  assert.equal((await call('/nothing')).status, 404);
  assert.equal((await call('/login')).status, 200);
  assert.equal((await call('/health')).status, 200);
  assert.equal((await call('/themes/default/site.css')).status, 200);
  assert.equal((await call('/favicon.ico')).status, 404);
  assert.equal((await call('/en/about')).status, 404, 'there is no prefix with one language');
  assert.match((await call('/sitemap.xml')).text, /<loc>http:\/\/localhost:1\/about<\/loc>/);
});
