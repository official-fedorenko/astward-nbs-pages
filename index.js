// The pages module: editable public pages (including the home page) stored in SQLite and edited in the admin.
// Page templates (a view and a list of fields) come from the active theme: see "pages" in theme.json.
import { localizedPath } from '../../core/lang.js';
import { SLUG_RE, LIMITS, checkSlug, oneLine, readFields, parseStored, mergeFields } from './lib/validate.js';

const OK_MESSAGES = new Set(['ok', 'saved', 'deleted', 'copied']);
const BODY_LIMIT = 4 * 1024 * 1024; // form encoding can triple the size of non-ASCII text
const PAGE_SIZE = 50;
const fmt = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '');
const str = (v) => (typeof v === 'string' ? v : '');
const pageId = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n >= 1 ? n : null; };

export default async function register(app) {
  const { db, router, config, themes } = app;
  const opts = { lang: false, roles: ['admin'], area: 'admin' };
  const saveOpts = { ...opts, bodyLimit: BODY_LIMIT };

  // --- helpers -------------------------------------------------------------------------------------------------
  const label = (map, lang, fallback) => map?.[lang] ?? map?.en ?? fallback;
  const templatesFor = async () => themes.pageTemplates(await themes.pick('site'));
  const publicPath = (page) => localizedPath(config, page.lang, page.slug ? `/${page.slug}` : '/');

  const render = (req, res, view, data = {}, status = 200) => {
    const code = data.code ?? null; // a form re-render; redirects use res.flash
    return app.render(req, res, view, {
      title: app.t(req.lang, `pages.${view.split('/')[1]}.title`),
      message: code ? app.t(req.lang, `pages.msg.${code}`) : '',
      messageOk: OK_MESSAGES.has(code),
      messageBad: code !== null && !OK_MESSAGES.has(code),
      me: req.user,
      uiLangs: config.langs.map((c) => ({ code: c, current: c === req.lang })),
      hasUiLangs: config.langs.length > 1,
      here: req.path,
      extraLinks: app.adminLinks.map((l) => ({ href: l.href, label: app.t(req.lang, l.key) })),
      ...data,
    }, { status });
  };
  const back = (res, to, msg) => { res.flash(OK_MESSAGES.has(msg) ? 'ok' : 'error', `pages.msg.${msg}`); res.redirect(to, 303); };

  async function loadPage(id) {
    return id === null ? undefined : db.sqlite.get('SELECT * FROM pages WHERE id = ?', [id]);
  }

  /** The values the form shows: template fields with their labels in the admin's language. */
  function formFields(req, tpl, values) {
    return (tpl?.fields ?? []).map((f) => ({
      name: f.name, label: label(f.label, req.lang, f.name), value: values[f.name] ?? '',
      isText: f.type === 'text', isTextarea: f.type === 'textarea', isHtml: f.type === 'html', isUrl: f.type === 'url',
    }));
  }

  /** Data for the create and edit form. */
  async function formModel(req, { page, input, tpls, templateKey }) {
    const stored = page ? parseStored(page.fields) : {};
    const key = templateKey ?? page?.template ?? tpls[0]?.key;
    const tpl = tpls.find((t) => t.key === key) ?? tpls[0];
    const values = input ? { ...stored, ...input.values } : stored;
    const src = input?.page ?? page ?? {};
    return {
      page: page ? { id: page.id } : null,
      action: page ? `/admin/pages/${page.id}` : '/admin/pages',
      isNew: !page,
      slug: src.slug ?? '', description: src.description ?? '', pageTitle: src.title ?? '', published: Boolean(src.published),
      showInMenu: Boolean(src.show_in_menu), menuOrder: String(src.menu_order ?? 0), menuTitle: src.menu_title ?? '',
      lang: src.lang ?? (config.langs.includes(req.query.lang) ? req.query.lang : config.defaultLang),
      langOptions: config.langs.map((c) => ({ code: c, selected: c === (src.lang ?? (config.langs.includes(req.query.lang) ? req.query.lang : config.defaultLang)) })),
      templates: tpls.map((t) => ({ key: t.key, title: label(t.title, req.lang, t.key), selected: t.key === tpl?.key })),
      templateKey: tpl?.key ?? '',
      templateMissing: Boolean(page && !tpls.some((t) => t.key === page.template)),
      noTemplates: tpls.length === 0,
      fields: formFields(req, tpl, values),
      hasFields: Boolean(tpl?.fields.length),
      limits: LIMITS,
      copyLangs: page ? config.langs.filter((c) => c !== page.lang).map((c) => ({ code: c })) : [],
      hasCopyLangs: Boolean(page) && config.langs.length > 1,
    };
  }

  /**
   * Reads and checks a submitted page. Returns { error, input } on a refusal (input holds what was typed)
   * or { row, input } with the cleaned values.
   */
  function readInput(req, tpls, stored) {
    const b = req.body ?? {};
    const slug = str(b.slug).trim().toLowerCase();
    const lang = str(b.lang);
    const tpl = tpls.find((t) => t.key === str(b.template));
    const title = oneLine(b.title);
    const description = oneLine(b.description);
    const published = b.published === '1' ? 1 : 0;
    const showInMenu = b.show_in_menu === '1' ? 1 : 0;
    const orderText = str(b.menu_order).trim();
    const menuOrder = orderText === '' ? 0 : Number(orderText);
    const menuTitle = oneLine(b.menu_title);
    const typed = tpl ? readFields(tpl, b) : { values: {}, fields: {}, error: null };
    const input = { values: typed.values, page: { slug, lang, title: str(b.title), description: str(b.description), published, template: tpl?.key ?? '', show_in_menu: showInMenu, menu_order: orderText, menu_title: str(b.menu_title) } };
    const slugError = checkSlug(slug, { routePaths: app.routePaths(), langs: config.langs });
    let error = null;
    if (!tpl) error = tpls.length ? 'bad_template' : 'no_template';
    else if (!config.langs.includes(lang)) error = 'bad_lang';
    else if (slugError) error = slugError;
    else if (!title) error = 'title_required';
    else if (title.length > LIMITS.title) error = 'title_long';
    else if (description.length > LIMITS.description) error = 'description_long';
    else if (!/^\d{0,3}$/.test(orderText) || !Number.isInteger(menuOrder) || menuOrder > 999) error = 'bad_menu_order';
    else if (menuTitle.length > LIMITS.menuTitle) error = 'menu_title_long';
    else error = typed.error;
    if (error) return { error, input };
    const merged = mergeFields(tpl, stored, typed.fields);
    if (merged.error) return { error: merged.error, input };
    return { row: { slug, lang, title, description, template: tpl.key, fields: merged.json, published, show_in_menu: showInMenu, menu_order: menuOrder, menu_title: menuTitle }, input };
  }

  const isUnique = (err) => /UNIQUE/i.test(String(err?.message));

  // --- public pages ----------------------------------------------------------------------------------------------
  /** Renders a page with the template of the site theme; false if the theme has no template at all. */
  async function renderPage(req, res, page) {
    const tpls = await templatesFor();
    const tpl = tpls.find((t) => t.key === page.template); // a template the theme no longer has: not renderable
    if (!tpl) return false;
    const stored = parseStored(page.fields);
    const fields = {};
    for (const f of tpl.fields) fields[f.name] = stored[f.name] ?? '';
    try {
      await app.render(req, res, tpl.view, { title: page.title, description: page.description, fields, slug: page.slug });
    } catch (err) {
      if (res.headersSent) throw err;
      app.log.error(`pages: cannot render page ${page.id} with view "${tpl.view}": ${err.message}`);
      return false; // a missing view file: the stock home page or a 404, never a 500
    }
    return true;
  }

  const findPublished = (slug, lang) => db.sqlite.get('SELECT * FROM pages WHERE slug = ? AND lang = ? AND published = 1', [slug, lang]);

  // The home page: a published page with an empty slug in the request language; otherwise the stock home page.
  app.setHomeHandler(async (req, res) => {
    const page = await findPublished('', req.lang);
    return page ? renderPage(req, res, page) : false;
  });

  // /<lang>/<slug>: a page without a route. Routes and static files are checked first by the core, so a page can
  // never shadow them. The page exists only in the languages it is published in: no silent fallback.
  app.addFallbackHandler(async (req, res) => {
    const slug = req.path.slice(1);
    if (!SLUG_RE.test(slug)) return false;
    const page = await findPublished(slug, req.lang);
    if (!page) return false;
    const langs = (await db.sqlite.all('SELECT lang FROM pages WHERE slug = ? AND published = 1', [slug])).map((r) => r.lang);
    req.route = { options: Object.freeze({ lang: true, langs, area: 'site' }) }; // hreflang only for the languages that have the page
    return renderPage(req, res, page);
  });

  app.addSitemapProvider(async () => {
    const rows = await db.sqlite.all("SELECT slug, lang, updated_at FROM pages WHERE published = 1 AND slug != '' ORDER BY slug, lang");
    const bySlug = new Map();
    for (const r of rows) {
      const e = bySlug.get(r.slug) ?? { path: `/${r.slug}`, langs: [], updated: 0 };
      e.langs.push(r.lang);
      e.updated = Math.max(e.updated, r.updated_at);
      bySlug.set(r.slug, e);
    }
    return [...bySlug.values()].map((e) => ({ path: e.path, langs: e.langs, lastmod: new Date(e.updated).toISOString().slice(0, 10) }));
  });

  // --- admin ---------------------------------------------------------------------------------------------------
  router.get('/admin/pages', async (req, res) => {
    const n = Number(req.query.page);
    const pageNo = Number.isSafeInteger(n) && n >= 1 && n <= 100000 ? n : 1;
    const rows = await db.sqlite.all('SELECT id, slug, lang, title, template, published, show_in_menu, menu_order, updated_at FROM pages ORDER BY slug, lang LIMIT ? OFFSET ?', [PAGE_SIZE + 1, (pageNo - 1) * PAGE_SIZE]);
    const tpls = await templatesFor();
    const routePaths = app.routePaths();
    const pages = rows.slice(0, PAGE_SIZE).map((p) => ({
      id: p.id, inMenu: p.show_in_menu === 1, menuOrder: p.menu_order,
      shadowed: p.published === 1 && p.slug !== '' && checkSlug(p.slug, { routePaths, langs: config.langs }) !== null, slug: p.slug || '/', lang: p.lang, title: p.title, published: p.published === 1,
      template: label(tpls.find((t) => t.key === p.template)?.title, req.lang, p.template),
      updated: fmt(p.updated_at), url: publicPath(p),
    }));
    return render(req, res, 'admin/pages-list', { pages, hasPages: pages.length > 0, page: pageNo, prev: pageNo - 1, next: pageNo + 1, hasPrev: pageNo > 1, hasNext: rows.length > PAGE_SIZE });
  }, opts);

  router.get('/admin/pages/new', async (req, res) => {
    const tpls = await templatesFor();
    const templateKey = typeof req.query.template === 'string' ? req.query.template : undefined;
    return render(req, res, 'admin/page-edit', await formModel(req, { tpls, templateKey }));
  }, opts);

  router.post('/admin/pages', async (req, res) => {
    const tpls = await templatesFor();
    const { error, row, input } = readInput(req, tpls, {});
    if (req.body?.reload === '1') return render(req, res, 'admin/page-edit', { ...(await formModel(req, { tpls, input, templateKey: input.page.template })), code: 'reloaded' });
    if (error) return render(req, res, 'admin/page-edit', { ...(await formModel(req, { tpls, input, templateKey: input.page.template })), code: error }, 400);
    const now = Date.now();
    let id;
    try {
      id = (await db.sqlite.run('INSERT INTO pages (slug, lang, title, description, template, fields, published, show_in_menu, menu_order, menu_title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [row.slug, row.lang, row.title, row.description, row.template, row.fields, row.published, row.show_in_menu, row.menu_order, row.menu_title, now, now])).lastId;
    } catch (err) {
      if (!isUnique(err)) throw err;
      return render(req, res, 'admin/page-edit', { ...(await formModel(req, { tpls, input, templateKey: input.page.template })), code: 'exists' }, 409);
    }
    await app.audit({ userId: req.user.id, action: 'pages.create', target: String(id), details: { slug: row.slug, lang: row.lang }, req });
    if (row.published) await app.audit({ userId: req.user.id, action: 'pages.publish', target: String(id), req });
    return back(res, `/admin/pages/${id}/edit`, 'saved');
  }, saveOpts);

  router.get('/admin/pages/:id/edit', async (req, res) => {
    const page = await loadPage(pageId(req.params.id));
    if (!page) return back(res, '/admin/pages', 'not_found');
    const tpls = await templatesFor();
    return render(req, res, 'admin/page-edit', await formModel(req, { page, tpls }));
  }, opts);

  router.post('/admin/pages/:id', async (req, res) => {
    const page = await loadPage(pageId(req.params.id));
    if (!page) return back(res, '/admin/pages', 'not_found');
    const tpls = await templatesFor();
    const { error, row, input } = readInput(req, tpls, parseStored(page.fields));
    if (req.body?.reload === '1') return render(req, res, 'admin/page-edit', { ...(await formModel(req, { page, tpls, input, templateKey: input.page.template })), code: 'reloaded' });
    const again = async (code, status) => render(req, res, 'admin/page-edit', { ...(await formModel(req, { page, tpls, input, templateKey: input.page.template })), code }, status);
    if (error) return again(error, 400);
    try {
      await db.sqlite.run('UPDATE pages SET slug = ?, lang = ?, title = ?, description = ?, template = ?, fields = ?, published = ?, show_in_menu = ?, menu_order = ?, menu_title = ?, updated_at = ? WHERE id = ?',
        [row.slug, row.lang, row.title, row.description, row.template, row.fields, row.published, row.show_in_menu, row.menu_order, row.menu_title, Date.now(), page.id]);
    } catch (err) {
      if (!isUnique(err)) throw err;
      return again('exists', 409);
    }
    await app.audit({ userId: req.user.id, action: 'pages.update', target: String(page.id), details: { slug: row.slug, lang: row.lang }, req });
    if (row.published !== page.published) await app.audit({ userId: req.user.id, action: row.published ? 'pages.publish' : 'pages.unpublish', target: String(page.id), req });
    return back(res, `/admin/pages/${page.id}/edit`, 'saved');
  }, saveOpts);

  // The preview shows any page, published or not, with the site theme.
  router.get('/admin/pages/:id/preview', async (req, res) => {
    const page = await loadPage(pageId(req.params.id));
    if (!page) return back(res, '/admin/pages', 'not_found');
    req.lang = page.lang;
    req.route = { ...req.route, options: Object.freeze({ ...req.route.options, area: 'site' }) };
    if (!(await renderPage(req, res, page))) return back(res, '/admin/pages', 'no_template');
  }, opts);

  router.get('/admin/pages/:id/delete', async (req, res) => {
    const page = await loadPage(pageId(req.params.id));
    if (!page) return back(res, '/admin/pages', 'not_found');
    return render(req, res, 'admin/page-delete', { page: { id: page.id }, slug: page.slug || '/', lang: page.lang, pageTitle: page.title });
  }, opts);

  router.post('/admin/pages/:id/delete', async (req, res) => {
    const page = await loadPage(pageId(req.params.id));
    if (!page) return back(res, '/admin/pages', 'not_found');
    await db.sqlite.run('DELETE FROM pages WHERE id = ?', [page.id]);
    await app.audit({ userId: req.user.id, action: 'pages.delete', target: String(page.id), details: { slug: page.slug, lang: page.lang }, req });
    return back(res, '/admin/pages', 'deleted');
  }, opts);

  // Copies a page to another language as a draft (same slug, template and fields).
  router.post('/admin/pages/:id/duplicate', async (req, res) => {
    const page = await loadPage(pageId(req.params.id));
    if (!page) return back(res, '/admin/pages', 'not_found');
    const lang = str(req.body?.lang);
    if (!config.langs.includes(lang)) return back(res, `/admin/pages/${page.id}/edit`, 'bad_lang');
    if (lang === page.lang) return back(res, `/admin/pages/${page.id}/edit`, 'same_lang');
    const now = Date.now();
    let id;
    try {
      id = (await db.sqlite.run('INSERT INTO pages (slug, lang, title, description, template, fields, published, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
        [page.slug, lang, page.title, page.description, page.template, page.fields, now, now])).lastId;
    } catch (err) {
      if (!isUnique(err)) throw err;
      return back(res, `/admin/pages/${page.id}/edit`, 'exists');
    }
    await app.audit({ userId: req.user.id, action: 'pages.create', target: String(id), details: { slug: page.slug, lang, copyOf: page.id }, req });
    return back(res, `/admin/pages/${id}/edit`, 'copied');
  }, opts);

  // The site menu: published pages of the request language that ask for it (shadowed pages are unreachable: skipped).
  app.addMenuProvider(async (req) => {
    const rows = await db.sqlite.all("SELECT slug, title, menu_title FROM pages WHERE published = 1 AND show_in_menu = 1 AND lang = ? ORDER BY menu_order, title, id", [req.lang]);
    const routePaths = app.routePaths();
    return rows
      .filter((r) => checkSlug(r.slug, { routePaths, langs: config.langs }) === null)
      .map((r) => ({ title: (r.menu_title || r.title).slice(0, LIMITS.menuTitle), url: localizedPath(config, req.lang, r.slug ? `/${r.slug}` : '/') }));
  });

  app.adminLinks.push({ href: '/admin/pages', key: 'pages.nav' });
}
