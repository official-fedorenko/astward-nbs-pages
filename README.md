# pages

Editable public pages for astward-nbs, including the home page. Content lives in SQLite and is edited in the admin; the look comes from the active site theme. Requires the `auth` and `admin` modules. SQLite only.

## How it works

- A page is a row of the `pages` table: slug (empty = home page), language, title, description, template, fields (JSON), published flag. `(slug, lang)` is unique.
- Page templates are declared by the **theme** (`pages.templates` in `theme.json`): a view name plus the editable fields. The active site theme's templates come first, then the default theme's for the keys it lacks (so the `dark` theme inherits them). The stock theme ships `home` and `page`.
- Public addresses: `/<lang>/<slug>` (just `/<slug>` with one language) and the home page at `/<lang>`. A published home page replaces the stock home page; without one in the request language the stock page is shown.
- A page that does not exist in the requested language, and any unpublished page, is a 404 for everybody (no silent fallback). Admins look at drafts with the preview: `/admin/pages/<id>/preview`.
- `hreflang` and the sitemap list only the languages in which the slug is published. `sitemap.xml` gets the published non-home pages through a sitemap provider.

## Admin

`/admin/pages` (admin role): list, create, edit (the form is built from the chosen template), preview, delete (a confirmation page, then POST), copy to another language (as a draft). Every change is written to the action log: `pages.create`, `pages.update`, `pages.delete`, `pages.publish`, `pages.unpublish`. The "Pages" link is added to the admin menu through `app.adminLinks` in the `content` section (`section: 'content'`; requires core 0.5.0, which groups the menu by section and builds it itself).

When the template of a page is changed, the fields of the new template appear after saving. Values of fields the new template does not have stay in the stored JSON (hidden) and come back if the old template is chosen again.

## Field types (`theme.json`)

| Type | Input | Output |
|---|---|---|
| `text` | one line | escaped |
| `textarea` | plain text, line breaks kept | escaped (the stock theme shows line breaks with `white-space: pre-line`) |
| `html` | trusted HTML | **raw**, with `{{{fields.name}}}` |
| `url` | relative path (`/about`), `http://`, `https://`, `mailto:` | checked on save and again by the template engine |

Security note: `html` fields are output without escaping. Only admins can edit pages, so the risk is the admin's own HTML (and a stolen admin session); there is no sanitiser. Do not give the admin role to people you do not trust with the site's markup. Everything else (title, description, text, textarea, url) goes through the escaping engine.

## Site menu

Each page has "Show in the site menu" (`show_in_menu`), "Menu order" (`menu_order`, whole number 0-999, default 0) and an optional "Menu label" (`menu_title`, up to 60 characters; the page title is used when empty). The module registers a menu provider: published pages of the request language with the flag set, ordered by menu order and then title, at `/<lang>/<slug>` (`/<slug>` with one language; a home page with the flag is `/<lang>` or `/`). Drafts and shadowed pages are never listed. A copy to another language starts outside the menu. The core limits the menu to 12 items.

## Caveats

- Changing a slug does not create a redirect: the old address becomes a 404.
- `html` fields are trusted, admin-only content, output raw. The template sets no Content-Security-Policy, so nothing limits what such HTML (or a script in it) can do.
- A published page whose slug later collides with a route or a language code is marked "shadowed" in the admin list; it is not reachable until the slug is changed.

## Slugs and limits

- Slug: `^[a-z0-9][a-z0-9-]{0,63}$`, one level, or empty for the home page.
- Refused: service and module names (`api`, `admin`, `login`, `files`, `themes`, `health`, ...), the language codes of the site, every two- or three-letter slug, and the first segment of any registered route. A page can never shadow a route or a static file: the core asks the pages only when no route and no static file matched.
- Title 200 characters, description 300, a field value 100 KB, at most 50 fields, 1 MB of fields per page.

## Core hooks used

`app.setHomeHandler(fn)`, `app.addFallbackHandler(fn)`, `app.routePaths()`, `app.adminLinks`, `app.addSitemapProvider(fn)`, `themes.pageTemplates(theme)`.

## Tests

`node --disable-warning=ExperimentalWarning --test modules/pages/test/` from the template root (the tests use a temporary project root with a link to the real core).
