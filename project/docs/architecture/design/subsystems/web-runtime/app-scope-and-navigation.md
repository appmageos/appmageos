---
title: App Scope and Navigation in App Windows
description: Which pages stay in an app window and which open in the browser. Covers the manifest fields, the AppBuilder defaults, the navigation rule shared by AppMageOS and Electron, and sign-in flows.
guide: architecture
version: 0.1.0
last_updated: 2026-12-22
maturity: preview
status: approved
---

# App scope and navigation in app windows

An app window shows only the app. Many sites serve the app, its marketing website, its docs and
its blog from one server. Every AppBuilder app does this (Brimlight, Omnix): the app lives under
`/entry`, the website at `/`, the docs at `/docs`. Before this design, an installed web app's window
showed whatever its origin served, including the website. Every link to another site went to a
launcher (`/usr/bin/os-app-launch`) that no image ships, so it did nothing. Omnix's
"Login with Google" did nothing for the same reason: its server redirects to `accounts.google.com`
(found 2026-12-08).

The **app scope** says which pages stay in the window. Pages outside it open in the person's default
browser. Sign-in pages stay, so the app gets its session back.

## 1. Platform precedent

| Platform | What it does | What we take |
|---|---|---|
| Web App Manifest (W3C) | `start_url`, `scope` (one path prefix), `display`. An installed PWA shows out-of-scope pages in an in-app bar or in the browser. | `start_url`; `scope` as a path prefix. |
| Chrome/Edge | `scope_extensions` adds other origins to an app's scope. No path exclusions. | Exclusions (`scope_exclude`) are our addition, because the AppBuilder website sits inside the same origin. |
| Epiphany (GNOME Web) web-app mode | Only navigations the person starts (link click, or a script with a user gesture) are checked. Redirects and script loads stay. Extra domains can be allowed. | The "only what the person starts leaves" rule. It keeps OAuth and SSO redirects, and embedded frames, working. |
| Electron | `will-navigate` (renderer-started main-frame loads) and `setWindowOpenHandler` (new windows). Redirects never reach `will-navigate`. | The same rule in AppBuilder's Electron build (§5). |
| Tauri | A per-window navigation guard returns allow or deny. | The same idea. |

## 2. Manifest fields

They can appear in an `.appmage` `app.json` (kind `web`, and kind `app` for its own origin), or in a
site's web manifest as the member `app_scope` (§4).

| Field | Type | Default | Meaning |
|---|---|---|---|
| `start_url` | path, or a URL on the same origin as `url` | `url` | The app's first page. The window opens here when `url` itself is outside the scope (a site whose root is its website). |
| `scope` | path prefix, or a list of them | `"/"` (the whole origin) | Pages that stay. `/entry` matches `/entry`, `/entry/` and `/entry/x`, but not `/entryway`. Query and hash don't count. |
| `scope_exclude` | list of path prefixes | `[]` | Pages that leave even though they are inside `scope` (`/entry/docs`, `/blog`, `/pricing`). Exclusion wins. |
| `sign_in` | list of `https://host/path-prefix` (`*.` for any subdomain) | `[]` | More sign-in pages that stay, such as an organisation's SSO host. The common identity providers always stay (§3). |
| `open_external` | `"browser"` or `"deny"` | `"browser"` | `deny` refuses leaving pages instead of opening the browser (a kiosk app). |

The install check (`creations/AppPackages.js` → `creations/AppScope.js` `checkScopeFields`) refuses
these: a `start_url` on another origin, a prefix that doesn't start with `/` or that has a query, a
non-https sign-in page, and an unknown `open_external`. At most 32 entries per list.

## 3. The navigation rule

This is one rule in two implementations:

- `shell/src/app_scope.rs` (`AppScope::decide`), used by app windows in AppMageOS.
- AppBuilder's `framework/src/common/app-scope.cjs` (`decide`), used by Electron.

Each has its own tests: the Rust unit tests, and `framework/tests/unit/app-scope.test.js` in
AppBuilder. Both cover the same cases.

For each navigation, in this order:

1. `about:`, `blob:` and `data:` stay. A new window for one opens as a pop-up.
   `javascript:` and `file:` are refused. `mailto:`, `tel:` and other schemes go to their handler,
   but only when the person started the navigation.
2. A **server redirect stays**, wherever it points, so an OAuth or SSO hop reaches its end.
3. A page **in scope** stays: same origin, under an included path, under no excluded path.
4. A **sign-in page** stays. These are always included: Google (`accounts.google.com`), Microsoft
   (`login.microsoftonline.com`, `login.live.com`, `login.microsoft.com`), Apple
   (`appleid.apple.com/auth`), GitHub (`/login`, `/sessions`), GitLab, Facebook (dialog and login),
   Discord, X, LinkedIn and Slack OAuth pages, and `*.auth0.com`, `*.okta.com`, `*.onelogin.com`.
   The manifest's `sign_in` adds more.
5. While the window is **away from the app** (its page is on another origin, such as a sign-in
   page), the way back to the app's origin stays.
6. A load on **another origin that nobody clicked** stays. That covers an embedded frame and a
   provider's own hops (Google bouncing through `accounts.youtube.com`). WebKitGTK 2.54 has no
   main-frame flag on a navigation action, so frames have to be treated this way, as in
   Epiphany's web-app mode.
7. A **new window** (`window.open`, `target=_blank`) for a page that stays (rules 3 and 4) opens as
   a **pop-up** beside the app. It shares the app's session and keeps `window.opener`, so a sign-in
   pop-up can post its result back and close. Any other new window leaves.
8. Anything else **leaves**: the person's default browser (`DesktopAppRegistryRpc.openUrl`, which
   follows Open With associations and falls back to the Browser app), or nothing with
   `open_external: deny`. This includes any load of the app's own website pages, even when a
   script started it, so `/docs`, `/pricing` and `/blog` never show inside the app.

"The person started it" means WebKit's `LinkClicked` navigation type, or a user gesture.
Electron's `will-navigate` can't tell a click from a script, so Electron counts every
`will-navigate` as person-started. The only difference this makes: a script that loads another
site's page with no click leaves in Electron, and stays in AppMageOS with the frame naming that
site.

### 3.1 Installed apps are stricter

An installed app's pages reach the network only through the app's backend and the sites the person
allowed. So in its window (`AppScope.installed`, set by `desktop.rs`; never for a web app) these
come before the rules above:

- A script never loads a page outside the app's own origin into the window: not by `location`, a
  form, `link.click()` or a refresh, sign-in pages and `data:` included.
- Such a page is decided by the rules above only when the person really clicks a link: a link click
  with a user gesture. A sign-in page then stays, and other pages open in the Browser.
- A new window opens only with a user gesture. One for another site, sign-in pages included, opens
  in the Browser.
- Once the window is on a sign-in page the person opened, that page's own steps and the way back
  stay. "On a page" means the page shown, not one that is still loading.
- The window has no WebRTC. Camera and microphone (`getUserMedia`) work with the app's permission.

## 4. Where the scope comes from

`DesktopAppRegistryService.launchApp` → `webAppScope(app)`:

1. The installed manifest's fields (above), if it names any.
2. Otherwise, the person's own record: `<data home>/appmage/app-scopes.json`, which maps
   `{ "<appId>": { start_url, scope, scope_exclude, sign_in, open_external } }`. A malformed entry
   is ignored. It covers a site that publishes no scope yet. On the dev VM, Omnix has
   `{start_url: "/entry/login", scope: ["/entry", "/app", "/user", "/admin", "/auth"]}`, which
   matches the start URL its Electron build uses, until the production server serves AppBuilder's `app_scope`.
3. Otherwise, the site's own scope. The service fetches the app's page, follows its
   `<link rel="manifest">` (same origin only, at most 64 KiB) and reads the member `app_scope`.
   AppBuilder serves it for every app (§5). The result is kept for an hour. A site that doesn't
   answer within 2.5 s opens with the whole origin.
4. Otherwise, the whole origin: the old behaviour, but with working sign-in and a working Browser
   hand-off.

`normalizeScope` turns the fields into the shell's form,
`create_window.scope = {include, exclude, signIn, openExternal}`, and picks the page to open. It
never opens a page that would leave the window: when `url` is outside the scope it opens
`start_url`, or the first included path. Installed component apps (`launchMode: "external"`) pass
their manifest scope the same way, against their own `*.app.localhost` origin.

## 5. AppBuilder

`framework/src/common/app-scope.cjs` is the one implementation in AppBuilder:

- `appScopeFromConfig(config)` gives an AppBuilder app this scope: `start_url` is the client's
  default route (`/entry`), `scope` is the SPA routes `/entry`, `/app`, `/user` and `/admin` plus
  the OAuth routes `/auth`, and nothing is excluded. The website (`/`, `/docs`, `/blog`,
  `/pricing`, the static sites) is outside the scope. An app overrides any part with
  `client.appScope` (or `build.appScope`) in its config, in the manifest form above. The start
  page is always added to the scope.
- **Web manifest:** `FileServer` now serves `/site.webmanifest` for every app, not only PWAs.
  Every page already linked it, so non-PWA apps used to get a 404. The manifest gains
  `app_scope`; one the app writes itself is kept. Browsers ignore the member. The W3C `scope`
  stays `/`.
- **Electron:** the build copies `app-scope.cjs` next to `main.js` as `app-scope.js` and lists it
  in electron-builder's `files`. It writes the scope into `config.scope`. `main.js` guards the
  main window and every pop-up it allows: `will-navigate` stays or opens `shell.openExternal`, and
  `setWindowOpenHandler` gives a 520×680 pop-up for sign-in or denies and opens externally. The
  old rule, which sent only `/docs` outside and let the website and every other site in, is gone.
- **Sign-in:** inside a plain window (AppMageOS) `Login.js` redirects to `/auth/<provider>` and the
  window follows it to the provider and back. The window is the browser that started the sign-in, so
  it alone gets the session. The older external-browser session with polling has been removed.
  Provider sign-in is therefore not available in Electron builds, which are being retired. Tauri
  builds use the system browser with PKCE.

## 6. The shell

`shell/src/web_app.rs`:

- `lock_to_scope` attaches `decide-policy` and `create` to every web app and installed-app view.
- `open_popup` makes pop-ups: a view related to the opener, in its own window with the trusted
  frame.
- `watch_site`: while the page is off the app's origin, the trusted frame's subtitle names the site
  (`accounts.google.com`) and shows a back-to-app button that loads the window's start page. The
  page can't draw over the frame, so a sign-in page can't pretend to be the app.
- `open_in_browser` asks the desktop page to open the URL. The desktop page receives an
  `appmage-open-url` event, and `OsDesktopRoot` calls `DesktopAppRegistryRpc.openUrl`.

## 7. Sign-in and Google's embedded-webview policy

Since 2021 Google has refused OAuth from embedded webviews, with `disallowed_useragent` at the
authorization endpoint. App windows and the Browser app use the same WebKitGTK engine and the same
default (Safari-style) user agent, the same as GNOME Web. On the VM (2026-12-08) Omnix's
`/auth/google` reached Google's real "Sign in to continue to appmage.online" form inside the app
window.

Google has at times fingerprinted WebKitGTK itself, not by user agent (WebKit bug 240041). If it
blocks a later step, the fallback is OAuth with PKCE in the person's default browser, returning to a
loopback address that belongs to the window that started it. An app must never poll for a session
or receive one from another window. This fallback is not built; it is an open item.

## 8. Tests

- Shell: `cargo test` covers `app_scope::tests` (prefixes, excludes, query and hash, trailing
  slash, dot segments, sign-in patterns, the OAuth redirect flow, pop-ups, schemes, `deny`, installed apps) and
  `web_app::tests`.
- System UI server: `tests/app-scope.test.js` covers the install check, normalisation and the
  start page, web-manifest discovery (same origin only, malformed ignored), and the scope sent at
  launch.
- AppBuilder: `framework/tests/unit/app-scope.test.js` covers the same decision cases, the
  AppBuilder defaults and overrides, and BrimLight's web manifest and rendered Electron build
  carrying the scope.

## 9. Open items

- The default-browser PKCE fallback for app windows (§7), if Google blocks.
- An in-scope `window.open` opens a pop-up, not a second full app window.
- An out-of-scope click inside an unnamed iframe opens the browser instead of loading in the frame
  (the frame limitation in rule 6).
