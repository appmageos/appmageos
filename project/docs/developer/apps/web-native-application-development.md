---
title: Web-Native Application Development
description: Build AppMageOS applications using the runtime kit's layouts, components, services, and runtime boundaries.
guide: developer
version: 0.1.0
last_updated: 2026-12-19
maturity: preview
---

# Web-Native Application Development

Built-in applications live in `subsystems/web-runtime/apps/system-ui-server`. A route layout uses kebab-case and maps directly to its pathname, such as `text-editor-layout.js` for `/text-editor`. Reusable UI belongs in components rather than being duplicated across layouts.

## Runtime split

- Client layouts and components render inside GTK4/WebKitGTK windows.
- Server-side RPC classes expose bounded operations.
- Services own system integration and persistent coordination.
- The Rust shell owns native Wayland surfaces, lifecycle, privileged bridges, and file hand-over to apps.

Use the existing `this.rpc("ServiceRpc.method", payload)` client contract. Do not add a second transport or bypass the per-user session boundary.

## Internationalization & Localization (i18n)

All user-facing strings across AppMageOS layouts, components, dialogs, buttons, and tooltips must support dynamic runtime translation across all supported languages (English, Spanish, Arabic, Tamil, Hindi).

### DOM Data Attributes
`TranslationManager` scans and translates elements automatically when rendered or on language changes:
- `data-i18n="Token"`: Replaces the element's text content with the translated string.
- `data-i18n-title="Token"`: Replaces the element's `title` tooltip attribute.
- `data-i18n-aria-label="Token"`: Replaces the element's accessibility `aria-label` attribute.
- `data-i18n-placeholder="Token"`: Replaces form input `placeholder` text.

```html
<button class="btn btn-primary" data-i18n="Save" data-i18n-title="Save Changes">
  Save
</button>
<input type="text" data-i18n-placeholder="Search or enter address" />
```

### Programmatic Translation in JavaScript
- In components inheriting from `DesktopComponentBase` / `OsAppShellBase`: use `this.t("Token")`. Placeholders are `{name}` or `{{name}}`: `this.t("Processes for {name}", { name })`. Build whole sentences with placeholders rather than joining fragments, since word order differs between languages.
- Every key must exist, translated, in all five dictionaries (`system-ui-server/src/client/i18n/`). `just check-i18n` enforces this, and new hardcoded text fails it.
- User content (documents, chat text, file names, names of folders, people and devices) is never translated. A language change
  replaces labels by comparing texts, so a conversation called "Files" would change too. Mark its element `data-i18n-skip`, use
  `this.el("span", "row-name", { name: file.name })`, or set `node.dataset.i18nSkip = ""`. Labels beside it stay outside the mark.
  `scripts/check-written-words.mjs` (build and `just sync`) finds a name shown without a mark; for our own label add
  `// label-ok: <reason>` above the line, or `${/* label-ok: <reason> */ title}` inside markup.
  The check doesn't look at `title`, `aria-label` and `placeholder`: mark the element there yourself.
- An app's name comes from `appName(app, t)` with `appNameMark(app)` on its element (`@appmage/app-sdk/app-name`): the system's
  own apps have a name in every language, an installed app keeps its maker's.
- When dynamically generating HTML or updating reactive properties:
```javascript
const label = this.t("Dark Style");
this.element.innerHTML = `<span class="toggle-title" data-i18n="Dark Style">${label}</span>`;
```

### Dynamic Language Changes
Components must respond to runtime locale changes without requiring a full window reload:
- Listen to `this.on("language:changed", (lang) => { this.render(); })` or call `this.translationManager.scanAndTranslateDOM(this.element)`.
- System dialogs, overlays, settings, and native browser WebViews immediately receive updated locale configurations (`LANG`, `LANGUAGE`, `LC_MESSAGES`) upon language change.

See [Built-In App Development Guidelines](/docs/architecture/design/subsystems/web-runtime/built-in-app-development-guidelines) for the complete architecture specifications.

## Web apps that also serve a website (app scope)

If your server hosts the app together with a marketing site, docs or a blog on one origin, declare
which paths are the app. The OS window then shows only those paths. Everything else on the origin,
and every other site, opens in the person's default browser. Sign-in pages from the common identity
providers (Google, Microsoft, Apple, GitHub, Okta, ...) stay in the window so the app gets its
session back. A `window.open` sign-in pop-up opens beside the app with `window.opener` intact.

Put the fields in the `.appmage` `app.json`:

```json
{
  "kind": "web",
  "url": "https://example.org/",
  "start_url": "/app/login",
  "scope": ["/app", "/auth"],
  "scope_exclude": ["/app/help"],
  "sign_in": ["https://sso.example.com/saml"],
  "open_external": "browser"
}
```

Or publish them from the site itself, as the member `app_scope` of the web manifest your pages link
with `<link rel="manifest">`. Browsers ignore the member:

```json
{ "name": "Example", "scope": "/", "app_scope": { "start_url": "/app/login", "scope": ["/app", "/auth"] } }
```

Rules to know:

- Prefixes match on path boundaries: `/app` covers `/app/x`, not `/apples`.
- Query strings and fragments don't count.
- Exclusions win over `scope`.
- The window never opens outside the scope: if `url` is outside it, the window opens `start_url`.
- Server redirects always stay, so OAuth and SSO round trips work.
- Script loads of your own website pages leave, the same as clicks do.

A web app built with a framework that generates its manifest can publish all of this automatically,
for example its SPA routes plus `/auth`, in `site.webmanifest` and in an Electron build. The full rule is in
[App scope and navigation](../../architecture/design/subsystems/web-runtime/app-scope-and-navigation.md).

### Tray icon, closing to the tray and starting at login

A web app or installed app has the same window options as a native app:

- a tray icon in the panel: click it to open the window, right-click it to Open or Quit;
- close or minimize to the tray: the window hides and keeps its page, and the tray icon brings it
  back;
- start at login, optionally minimized (hidden in the tray).

The person sets these for each app from the window's menu (the frame's menu button) or in Settings >
Apps > Startup Applications. Your app can declare defaults with the names common Electron tray
configurations already use:

```json
{ "kind": "web", "url": "https://example.org/", "tray": true, "closeToTray": true, "startMinimized": false }
```

`tray` can also be `{ "enabled": true }`. `minimizeToTray` is accepted too. Closing and minimizing
to the tray only apply when the app has a tray icon. A manifest cannot start the app at login:
that is the person's choice. A site can publish the same defaults as the `app_options` member of its
web manifest, for example generated from an Electron build config (`tray.enabled`,
`closeToTray`, `startMinimized`).
