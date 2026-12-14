// Input rules of the pages module: slugs, texts, template fields. Pure functions, no I/O.

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const LIMITS = Object.freeze({ title: 200, description: 300, menuTitle: 60, field: 100 * 1024, fields: 50, page: 1024 * 1024 });

// Slugs that are never allowed: service paths, module names and common static folders.
const RESERVED = new Set([
  'api', 'admin', 'login', 'logout', 'register', 'account', 'files', 'scheduler', 'ws', 'health', 'themes', 'robots', 'robots.txt',
  'sitemap', 'sitemap.xml', 'favicon', 'favicon.ico', 'static', 'public', 'assets', 'css', 'js', 'img', 'images', 'fonts',
  'data', 'logs', 'i18n', 'views', 'modules', 'packs', 'new',
]);

/**
 * Checks a slug. Returns null if it is acceptable, otherwise a code: "bad_slug" or "reserved".
 * An empty slug is the home page. routePaths: paths of the registered routes (the first segment of each is reserved),
 * langs: language codes of the site. Every two- or three-letter slug is refused (the shape of a language code: it could be a language prefix).
 */
export function checkSlug(slug, { routePaths = [], langs = [] } = {}) {
  if (slug === '') return null;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return 'bad_slug';
  if (RESERVED.has(slug) || langs.includes(slug) || /^[a-z]{2,3}$/.test(slug)) return 'reserved';
  for (const p of routePaths) {
    const first = String(p).split('/')[1];
    if (first === slug) return 'reserved';
  }
  return null;
}

const CONTROL_ALL = /[\u0000-\u001f\u007f]/g;
const CONTROL_KEEP_LINES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** One line of plain text: control characters become spaces, the ends are trimmed. */
export const oneLine = (v) => (typeof v === 'string' ? v.replace(CONTROL_ALL, ' ').trim() : '');
/** Multi-line text: line breaks are normalised to \n, other control characters are dropped. */
export const multiLine = (v, { trim = true } = {}) => {
  if (typeof v !== 'string') return '';
  const s = v.replace(/\r\n?/g, '\n').replace(CONTROL_KEEP_LINES, '');
  return trim ? s.trim() : s;
};

/** A link: empty, a relative path ("/x", not "//host"), or an absolute http, https or mailto address. */
export function validUrl(v) {
  if (v === '') return true;
  if (typeof v !== 'string' || v.length > 2000 || /[\x00-\x20\x7f\\]/.test(v)) return false;
  if (v.startsWith('/')) return !v.startsWith('//');
  if (v.startsWith('#')) return true;
  let u;
  try { u = new URL(v); } catch { return false; }
  if (u.protocol === 'mailto:') return v.length > 7;
  return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
}

/**
 * Reads the fields of a template from a submitted form (inputs named f_<field>).
 * Returns { values, fields, error }: values keep what was typed (to show the form again), fields are the cleaned strings;
 * error is a code ("field_long", "bad_url") or null.
 */
export function readFields(template, body) {
  const values = {};
  const fields = {};
  let error = null;
  for (const f of template.fields) {
    const raw = typeof body?.[`f_${f.name}`] === 'string' ? body[`f_${f.name}`] : '';
    values[f.name] = raw;
    const clean = f.type === 'text' || f.type === 'url' ? oneLine(raw) : multiLine(raw, { trim: f.type === 'textarea' });
    if (Buffer.byteLength(clean) > LIMITS.field) error ??= 'field_long';
    if (f.type === 'url' && !validUrl(clean)) error ??= 'bad_url';
    fields[f.name] = clean;
  }
  return { values, fields, error };
}

/** Takes stored fields (JSON text) back to a plain object of strings with valid names; garbage is dropped. */
export function parseStored(text) {
  let data;
  try { data = JSON.parse(text); } catch { return {}; }
  const out = {};
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return out;
  for (const [k, v] of Object.entries(data)) if (/^[a-z][a-z0-9_]{0,31}$/.test(k) && typeof v === 'string') out[k] = v;
  return out;
}

/**
 * Merges new field values over the stored ones. Values of fields the template no longer has are kept (hidden),
 * but at most LIMITS.fields names are stored: extra orphans are dropped. Returns { json } or { error: "too_big" }.
 */
export function mergeFields(template, stored, fresh) {
  const names = new Set(template.fields.map((f) => f.name));
  const merged = { ...fresh };
  for (const [k, v] of Object.entries(stored)) if (!names.has(k) && Object.keys(merged).length < LIMITS.fields) merged[k] = v;
  const json = JSON.stringify(merged);
  if (Buffer.byteLength(json) > LIMITS.page) return { error: 'too_big' };
  return { json };
}
