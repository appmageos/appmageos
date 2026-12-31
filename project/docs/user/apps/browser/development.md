---
title: Browser development
description: App ownership, native bridge, helper composition and validation.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/browser/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/apps/browser-app.md`

# Browser development

## Profile isolation contract

Each window binds to one profile before creating any tab or spare view.
Opening a different profile creates a separate window. New windows,
restored tabs and links opened from a window retain its profile. An
unqualified launch uses the default profile. Reject malformed explicit
IDs and unknown profiles before loading pages. If a requested profile is
missing or its registry cannot be read, render a measured, closable error
in the window chrome. Start no tab, spare, profile store or sync. Only an
explicit **Open Default profile** action may open a separate fresh window.
Never forward the failed request's URL or restore state to Default.

The default profile adopts existing data in place. Keep all original
`appmage.browser.*` keys, keyring attributes and the existing WebKit
directory under `$XDG_DATA_HOME/appmage/browser` including `cookies.sqlite`.
First use must neither copy nor rewrite existing stores. New profiles use
lowercase random UUIDv4 IDs, independent of display names. Use
`appmage.browser.profiles.<id>.<key>` for chrome data and
`profiles/<id>/` under the existing browser directory for website data.
Keep the profile directory of IDs and names separate from saved content.
Do not expose other profiles through history suggestions, restore, site
permissions, password lookup, downloads, clear-data actions or account sync.

Bind the [WebKit network session](https://webkitgtk.org/reference/webkit2gtk/2.39.7/migrating-to-webkitgtk-6.0.html)
when constructing the view. Share persistent sessions only within one
profile. Private windows use ephemeral website data and in-memory chrome
state. Read initial permission decisions from the same profile (B-PERM-4).
Never save or sync private changes. Keep OS theme and language global.

On native close, detach each content view from its GTK stack and disconnect
the window's download handler. The last window of a profile must release
its WebKit session and database handles without a shell restart. To verify,
open two synthetic profiles, close one and check the shell and its WebKit
processes for open files under the closed profile. The other profile must
retain its cookies. Repeat after closing its last window.
Closing a window must also stop late chrome requests and popups from
creating new views. A spare tab can be reused only when its full URL
matches the window's profile and private mode.

## Saved logins (5b)

Browser uses the OS default keyring. Only the Browser backend may select
that database. Match the browser-password kind, profile ID, exact HTTPS
origin (including port) and username. Keep legacy untagged browser logins
in Default. Disallow ambiguous matches, locked stores, opaque origins and
foreign IDs. Allow loopback HTTP for local development. List only account
metadata. Keep other keyring entries, password values and keyring paths
out of lists, panels, agent state, automation results and diagnostics.

Login panels request keyboard focus on demand. Alt+ArrowDown on a login
field or the toolbar key explicitly requests suggestions. An outside click dismisses
the panel and keeps focus at the click target. Escape on a removal confirmation
returns to the account list without deleting anything. After dismissal, suppress
repeat offers from the same form on the same page until the person requests
suggestions explicitly or focuses a different form. Use only the matching
local PNG favicon, never fetch a remote icon.

When matching Assistant commands, prefer an exact normalized declared
intent over partial word matches, preserving command grants and policy.

For sign-in requests the Assistant calls `secret_fill` directly with the
requested username or asks which account to use if several match. For
inventory questions `secret_list` includes Browser login metadata from the
unlocked default keyring. Its current-site filter binds to the active Browser
profile and exact origin including port. Fail closed if the target is
ambiguous. Only the origin, profile, username and creator identify a Browser
login. Never include the password, keyring path, raw label or item ID.

A page may request an offer, never automatic fill. For a visible login
form, including one mounted after startup, offer matching accounts in
an anchored Browser transient. Picker, unlock, save, update, exclusions,
manager and removal confirmation share the toolbar anchor. Never render
a saved-login prompt inline or inject one into a page. Use semantic
action identifiers and translated labels. The picker lists every matching
username, ordered by last successful fill in this local profile, with
unused accounts last. No account is preselected. Only a trusted choice
authorizes a fill. Acknowledge success before recording a timestamp,
and never persist one from private browsing. The manager groups accounts
by site and deletes only the confirmed account. Revalidate the active tab, site,
document and login target before applying a choice. Do not overwrite typed
passwords or fill registration, reset, hidden or unrelated fields. Do not
submit the form. Recheck on navigation, history restoration and late form
insertion. Ignore unrelated mutations after dismissal. Retire a replaced
target before a new offer.

Compare submissions in the backend only. Return Save for a new account,
Update for a changed password and no prompt for identical credentials.
Reject ambiguous matches. Anchor the decision to the toolbar, showing
the exact site and account separately. Preserve it through the initial
same-origin submission result and cancel it on further navigation, even
if the comparison is pending. The native event batch retains the latest
event per tab and kind, in order of last occurrence. Chrome settles
submission results only after the batch, even on an older shell that
reports completion before the result URL. Require a trusted human gesture. A generic
panel result cannot approve a write. Offer Never per profile for new logins.
Wait for WebKit to release profile files after window close before deletion.
Report a busy profile if the wait expires and preserve it for a retry.
Dropping the final content view releases that window's network session
and download listener. Other windows on the same profile keep their own
references. The session pool and window keyboard controller must not
retain a closed window. Resolve abandoned WebKit requests on teardown.
Do not clear cookies, purge website data or stop a shared process as
a substitute for releasing references.

Private windows must
never save logins or alter exclusions. The manager lets a person review
accounts by site, confirm deletion and undo exclusions. Reveal belongs
to Wallet.

The Assistant follows the local saved-login policy in the account sync
specification. It must resolve Browser records by kind, exact origin and
Browser profile, including Default for legacy untagged records. For
generated website records verify the stored origin and profile too.
Site-only metadata cannot establish an exact origin. Never broaden the
match or rewrite existing entries. Browser records remain outside generic
secret typing and environment tools. Human-only Browser RPCs remain
unavailable to the Assistant. Keep values out of panel results, URLs,
logs and generated capabilities. Test with synthetic records only.

## Form autofill, planned

Not implemented. The specification, with testable rule IDs (`B-AF-*`),
the test plan and the slices, is
[Browser form autofill](/docs/architecture/design/subsystems/web-runtime/browser-form-autofill).
Summary of the decisions it records:

- Addresses, standalone phones and cards are Wallet keyring items of kinds
  `browser-address` and `browser-card`, bound to one Browser profile like
  saved logins. The CVC is never stored.
- Classification uses `autocomplete` tokens, then heuristics for all five
  UI locales at once. Unknown, hidden and person-typed fields stay untouched.
- The person picks from the toolbar-anchored panel, with an in-panel
  preview. Each manual card fill first asks for the person's own password, using a
  Wallet-style 2-minute grant held by the window.
- Cross-origin frames receive card fields only when the person focused a
  field inside that frame.
- Browser edits entries and Wallet displays them. The Assistant follows
  the same permission profile and Auto rule as saved passwords. It chooses
  by label and, for cards, last four digits. Full values stay out of model
  context. The Browser never stores or fills the CVC.
- HTTP address and phone fills show **Not secure**. Cards require HTTPS,
  including in local tests. Filling does not authorize a purchase.

Build in slice order: 5c-1 addresses, 5c-2 cards, 5c-3 the Assistant.

## Implementation overview

The package owns the root/layout, chrome children and transient panel renderers,
real settings/history/password stores, native bus, private RPC/controller backend,
guides and tests. Native WebKit implementation remains in the shared Rust shell.
No app-local Domain/Feature/CommandRegistry or separate AI-description file.
Component command/state fields read and invoke actual browser state. Human
navigation events and menus reach that same executor once, without layering a
second click listener over a direct native callback. Ordinary rendering/native
transport methods remain normal code, not a command for every function.

New Tab and shared-host Browser panels are manifest component contributions,
resolved by the common loader. New Tab deliberately retains its lightweight
bootstrap and native NetworkSession; it does not start another ApplicationClient.
Its component SDK subpath does not import the full application-shell barrel.
The tabs' web session has a storage of its own, so the page can't read the window's history,
icons or settings. The window hands them over (`BrowserNewTabContent.js`), only into its own New
Tab page and only while that tab is on show.
Cached shared-host components require admitted refresh. Real state updates use
existing native events and bounded component journals, not per-frame polling.

The private BrowserControllerService has explicit session startup because its
registration and memory-pressure listeners must exist before browser windows
emit events. RPC schemas and shared dependency access use the common backend
loader. Development automation policy is read asynchronously at initialization,
not via synchronous filesystem calls on requests. Other apps cannot resolve its
unqualified private service name. Shared identity/keyring/desktop services stay
shared; this source move does not implement untrusted third-party sandboxing.

Browser windows can run in the Browser's own process instead of the desktop
shell: set the `desktop-behavior` key `browserProcess` to
`"own"`. The default is `"own"` since 0.3 (for stability and
isolation from the desktop shell, for about 200 MB more memory, and the
network switches below then apply to the Browser alone); `"shell"` keeps it in
the desktop shell, and the desktop shell also opens it there when the own
process cannot be reached. Each launch reads the setting.

The profile's network session lives as long as the Browser process: closing
the last window keeps its memory cache, connections and DNS cache warm.
Removing a profile must first send the `release_profile {profileId}` chrome
action to every Browser process, which drops the pooled session when nothing
else holds it (`released`, `busy` or `INVALID_PROFILE`).
`appmage-browser.service` runs `shell --browser-mode --service`, with its own
WebKit context and per-tab memory limit. The log is `~/shell-browser.log`. In
that process the page also carries location and not-responding reports
(`src/client/BrowserProcessBridge.js`), which the desktop page carries in the
shell. Design and numbers:
[browser engine review](/docs/architecture/design/subsystems/web-runtime/browser-engine-review-2026-12).

Run `just test-app org.appmage.Browser`, generated-contract drift checks and the
owned migration runner. Migration/host evidence does not qualify all external
sites, cookies, passwords, native approvals, downloads, media or security flows.
Keep native/human/account gaps explicit and test owned fixtures, not user history.

## What a tab may load

`shell/src/tab_policy.rs` decides it, for every frame, redirect, new window, download and history
step, before any other rule. A tab shows websites and the Browser's own New Tab page; the other
pages of the system belong to the shell's views, and a tab asked for one shows a short notice
(cause `reserved`). Developer pages on localhost with another port are ordinary websites.

- Whether an address is one of ours is decided by parsing it and comparing origin, path and
  parameters exactly, in the one helper (`isNewTabUrl` in `BrowserTabLifecycle.js`, `is_new_tab`
  and `is_gateway_address` in the shell). Never compare a prefix or search in the text.
- Open an address in a tab with `open_in_tab`, never `load_uri`.
- A tab's content manager holds page helpers only, never the session token.

## Links for other apps

The shell never loads an address of another app in a tab. It reports a person's click, and
`BrowserAppLinks.js` decides: `mailto:`, `tel:` and `sip:` open Mail or Phone filled in, where
nothing is sent or dialled without the person. Every other scheme starts a program the page
chose, so it is asked about each time and the answer is not kept. One question is open at a time.

## Load errors and offline

Rules B-NET-1 to B-NET-6 and B-TAB-3 in [usage](usage.md). The engine decides and
renders in `shell/src/network_notice.rs`; it holds no translations and never
probes the network.

- **Signal and words.** `BrowserNetworkNotice.js` subscribes to the component's
  `onConnectivity` (the one signal, First-Run spec §2) and sends
  `set_network_notice` `{ state, blocked, captivePortalUrl, clockSuspect, lang,
  dir, text }` on every change and language change. `text.errors` has one
  `{ title, body }` per cause and `text.certificate` the warning's texts, all
  through `t()`; the engine keeps English fallbacks with the same keys (a test
  compares them).
- **Cause.** `classify()` maps WebKit's `load-failed` error by its GIO domain:
  resolver errors and `HOST_NOT_FOUND` are *not found*, `CONNECTION_REFUSED`
  *refused*, `BROKEN_PIPE`/`CLOSED`/`NOT_CONNECTED`/`PARTIAL_INPUT` *reset*,
  `TIMED_OUT` *timed out*, `HOST_UNREACHABLE`/`NETWORK_UNREACHABLE`
  *unreachable*, any TLS error *secure*, else *other*. When the signal says
  `unavailable` the page says *offline*, except for local addresses. `unknown`
  is never offline. The raw message goes to the Browser's log only.
- **Pages.** Load failures, the sign-in and clock pages and the certificate
  warning all use `load_alternate_html(html, failed_uri, failed_uri)`, as
  Epiphany does (`ephy_web_view_load_error_page`): no history entry, and the
  address bar keeps the failed address. Try again is `location.reload()`,
  which reloads the failed address in place. The certificate warning keeps its
  nonce-checked Proceed (`tls_bypass`), now translated.
- **Reload on reconnect.** `BrowserState.failed_loads` holds each tab showing
  an error page. When `set_network_notice` changes the state to `available`
  from anything but `degraded`, `reload_failed_tabs` reloads each load-failure
  tab still on its failed address, once. Certificate pages are never reloaded.
- **History.** The chrome records a visit on `tab:url`, before the load can
  fail. `tab:load-error {tabId, url, cause}` takes it back
  (`OsBrowserHistoryStore.undoVisit`, earlier visit restored) and the error
  page's title is not written to history. `tab:load-recovered {tabId, url}`
  (a real page committed after an error page) records the visit.
- **Address bar icon.** An error page is the Browser's own page (Epiphany sets
  `EPHY_SECURITY_LEVEL_LOCAL_PAGE` for it). `errorPageBadge(cause)` in
  `BrowserNetworkNotice.js` gives a neutral icon: Wi-Fi off for *offline* and
  *network sign-in*, a globe for the other network causes. The certificate
  warning (red triangle) stays only for `certificate` and `secure`. The
  omnibox applies it while its URL is the tab's failed address
  (`setPageProblem`), so the later `tab:tls {secure: false}` of the error page
  does not turn it into a warning.
- **Open Wi-Fi settings.** The offline page has it next to Try again. The click
  is caught in the private script world (`network_action` handler), relayed as
  `tab:network-action` only while the tab shows an error page
  (`failed_loads`), and the chrome runs the availability resolver's action for
  `network.internet` (`BrowserNetworkNotice.runNetworkAction`), the same shared
  action Settings, the panel and App Center run.
- **No white flash.** A WebKit view paints its background colour until the
  page's first frame. `shell/src/browser_background.rs` decides it: our pages
  (New Tab, about:, error pages) take the theme surface, which the chrome sends
  with `set_theme {theme, background}` (computed `--os-surface-0`); web pages
  keep the near-white canvas (a site that leaves its canvas transparent
  expects white). It is set at tab creation from the first URL, on every load
  commit (before that page's first frame), and before each error page loads.
  The error pages keep their own canvas transparent and follow the light or
  dark scheme, so they match that background exactly.

## Confirm form resubmission

When WebKit reports FormResubmitted on reload or history traversal,
keep its original navigation decision in the owning tab. Send only a
one-use request ID, tab ID and destination origin to Browser chrome.
Never send the form body, query, path or fragment. An anchored prompt with on-demand keyboard focus
offers Cancel and Resubmit. Only a trusted Resubmit action for the
still-active tab may release that exact decision once. Ignore stale
answers. Cancel on dismissal, panel failure, tab switch or close, a
new navigation, or timeout. Ordinary submissions and GET reloads
keep their normal handling. Never replay a POST by building a request.

WebKitGTK distinguishes resubmission from initial submission in
[NavigationType](https://webkitgtk.org/reference/webkitgtk/stable/enum.NavigationType.html).
The inspected Epiphany web view and window policy handlers have no
explicit FORM_RESUBMITTED branch. Use the engine signal, not a guess
based on page address or method.

### Browser controller trust boundary

Only the person may patch or answer a transient prompt. Observing its request
ID grants no authority to Assistant or automation. Raw script evaluation also
requires a development image marker at dispatch, even with automation enabled.
A controller carrying a login must be the authenticated Browser connection
for that window. A snapshot of a tab, URL or profile cannot prove ownership.

For both native hosts, Browser chrome receives a random per-window capability
only in its top frame. The host registers a disabled GApplication action named
with the SHA-256 digest of the native window ID and capability. Only the
digest appears on D-Bus. The session accepts a registration from a system
socket only after checking that action on the native host. A connection owns
one window until disconnect. Updates cannot register a window or switch it.
Before delivering credentials the service checks the host again and rejects
a missing or replaced binding. Destroying the native window removes the action.

On release and development images, the authenticated controller supports
tab listing, navigation, page commands and permission-checked login fills.
Only the internal website operation supplies a verified website target.
Raw scripts, including the developer RPC, require the development marker.
Profile changes, login decisions and resubmission prompts are human controls.

Password fill and generation approvals apply once. Both the timeline and
the current-turn banner offer one approval or denial and point to the
permission profile. The server rejects remembered or timed answers before
claiming a pending decision. A rejected answer leaves the decision pending.
