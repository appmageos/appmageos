---
title: App Isolation Audit (December 2026)
description: What app, applet, widget, experience and web-page code can reach outside the RPC permission gate — shell bridges, the gateway, shared origin storage and legacy loaders — with two urgent gateway findings.
guide: architecture
version: 1.0.0
last_updated: 2026-12-23
maturity: implemented
---

# App Isolation Audit (December 2026)

Read-only audit of installed apps and permissions and of legacy
applets. Question: once every RPC carries a permission tag, what can
code still reach **without** going through that gate?

Short answer: today the RPC gate is not the boundary. Two gateway gaps let
any local process, and any website, call every RPC as the logged-in user.
All first-party windows share one origin and one full-power token. Fix those
first; per-RPC permission tags only matter after them.

Live checks were run on the `default` VM on 2026-12-06 with read-only calls
(`OSConfigurationRpc.getSettings {"name":"dock"}`) and a token request for a
user that does not exist. No token was minted and nothing was changed.

## URGENT

### U1. Any process or website can call any RPC without a token

**Fixed 2026-12-06.** `SessionRouter.resolve()` accepts only a valid token whose login is still active; the login screen (`/login`) reaches only the greeter's own runtime; `Referer`/`originPath` never grant a user's identity. State-changing requests and WebSocket upgrades with a foreign `Origin` (including `null`) get 403. Refusals are logged by route. Before/after on a test VM and a test laptop: every request in the table below now returns 401, the `evil.example` POST 403.

`SessionRouter.resolve()` (`user-session-server/src/gateway/SessionRouter.js:78`)
treats a request as a "local shell request" when the path, the `Referer`, or
the `originPath` query parameter mentions `/desktop`. With no token — or an
invalid one — it then routes the request to the first active user's session
as `appId: "os-core"`. The session server gives every non-greeter caller
`permissions: ["*"]` (`session/main.js:44`).

Live result (VM):

| Request to `127.0.0.1:7070/rpc` | Result |
|---|---|
| no token | 502 |
| no token, `?originPath=/desktop` | **200, full result** |
| same, run as user `nobody` | **200** |
| `Authorization: Bearer junk`, `?originPath=/desktop` | **200** |
| `Origin: https://evil.example`, `text/plain` body | **200** |

Impact:

- Any local user or service account acts as the logged-in person.
- Any website open in the Browser can send a `text/plain` POST (a CORS
  "simple request", no preflight). It cannot read the reply, but every
  side effect runs: settings, files, mail, the Assistant, outward actions.
  WebKitGTK does not block public pages from calling localhost (no Private
  Network Access). Not yet tried from a real page in the Browser.
- The sandboxed extension iframes and experiences can do the same,
  so their sandbox does not hold.

Fix direction: remove the no-token fallback for `/rpc`, `/runtime` and every
proxied route. The desktop and panels already get a token from the shell;
the greeter path stays limited to its own allow-list. Refuse
`originPath`/`Referer` as identity. Add a regression test that fails on the
current code.

### U2. Anyone can mint a session token for any user

**Fixed 2026-12-06.** The gateway identifies the minting caller by the kernel UID of its loopback socket (`/proc/net/tcp`, `CallerIdentity.js`): root may mint for any person, an account for itself and only with its session secret (`/run/appmage/session-secrets/<uid>`, readable by that account alone, made by the gateway), the greeter only with a per-boot secret (`/run/appmage-greeter-token/secret`, root:greeter 0640, from `user-session-runtime-key.service`). Requests with an `Origin`, for system accounts, or from anyone else are refused; with no secret file greeter minting fails closed. Only a greeter login starts a new login generation; other mints reuse the active one, so `os-cfg` and remote sessions no longer invalidate the running desktop. The session runtime's `AuthRpc.issueGreetdSessionToken` no longer has a development-mode fallback. Sessions without a greeter token (live autologin, remote sessions) use `/usr/lib/appmage/appmage-session-token`.

`handleIssueGreetdSessionToken` (`GatewayServer.js:452`) checks the greeter
secret only when `APPMAGE_GREETER_TOKEN_SECRET` is set:
`if (expectedSecret && greeterSecret !== expectedSecret)`. The gateway
service on the VM has no such variable (only `APPMAGE_SESSION_KEY`). A request
for a made-up user got past the secret check and failed only at the user
lookup (`USER_NOT_FOUND`). With a real name it would return a full session
token. `AuthRpc.js:66` has the same "accept in development mode" fallback.

Fix direction: provision the secret as a systemd credential for the gateway
and greeter, and fail closed when it is missing. Better still, let the gateway
check the caller's UID (`SO_PEERCRED` on a Unix socket) instead of a shared
secret.

## Shared origin and token

### F1. One origin, one token, full power

Every first-party window loads from `http://localhost:7070`.
`bridge::inject_token` (`shell/src/bridge.rs:245`) runs in **all frames** of
every trusted window. It writes the session token to `localStorage`
(`appmage.osSessionToken`), a cookie (`appmage_session`, `SameSite=Lax`,
readable by script) and `window.AIOS_OS_TOKEN`, plus the elevation token in
`sessionStorage`. The token's `appId` is `user-session-server` for every
window, and permissions are `*`.

So any code that runs on that origin holds the person's full rights.
Per-app permissions cannot work until each app has its own identity.

Fix direction (phases 2 and 4): one origin per app (for example
`<app-id>.app.localhost:7070`, or a custom scheme per app), a token scoped to
that app id, and an `HttpOnly` cookie. The gateway turns the app id into the
caller identity the permission gate checks.

### F2. Experiences share the same origin

Experience windows get no token and no desktop bridge (`desktop.rs:490`),
only `experienceBridge`. But they are served from the same origin
(`/experience-host/`, `/experience-project/`), so the token other windows
stored in `localStorage` is readable to them (inferred from code; not yet
checked live). With U1 they also do not need it.

Fix direction: serve experiences from their own origin or scheme, with an
opaque-origin host, and give them only the declared `experienceBridge` calls.

## Native shell bridges (local access without RPC)

Message handlers a page can post to, and who gets them:

| Handler | Given to | What a page can do |
|---|---|---|
| `desktop`, `overlay`, `loader` | desktop, every first-party app window | `create_window` (any URL or **inline HTML**, which then gets a trusted window with the token), `destroy_window` (any window id, including other apps'), `configure_window`, `experience_eval` (run any script in the experience overlay), memory/cache policy, window probes |
| `appmageWindow` | every non-layer-shell app window | its own window actions |
| `appmageDialog`, `appmageDialogResult` | first-party apps | native dialogs |
| `appmageFS` | file-access windows | open/list/read/write files the policy allows, via handles |
| `experienceBridge` | experience windows | input regions (`exclusive`, `passthrough`, `regions`) |
| `browser`, `password_manager`, `tls_bypass` | Browser chrome / tab worlds | Browser control, password manager, TLS exception |
| `greeter`, `lock` | login and lock screens | authentication flow |

### F3. Every app window can drive every other window

`desktop`/`overlay` are registered for every non-experience, non-web-app
window (`desktop.rs:505`). `create_window` with `html` bypasses the web-app
check (`desktop.rs:138`, `html.is_null()`), so an app can open a new trusted
window with any content. `destroy_window` and `experience_eval` take any id
or script.

Fix direction: an installed app's window gets only `appmageWindow` (its own
window), `appmageDialog` and `appmageFS`. `desktop`/`overlay` stay with the
desktop shell's own surfaces. Native handlers check the sender's window id
against the action's target.

Done since: no window is made with inline HTML, apps make no windows, one list says who may send each
action, and the handlers are out of every frame's reach
([App specification](../design/subsystems/web-runtime/app-spec.md), "Bridge checks").

### F4. Browser developer tools are always on

`browser.rs:2051` sets `enable_developer_extras(true)` for tabs. Low risk
for a person, but it should follow the developer setting.

## Applets, widgets and extensions

### F5. Legacy `custom/` applets run as the desktop

`OsDesktopPanel` maps an applet id `custom/<name>` to
`panel-applets/custom/<name>` and loads it with `createManagedComponent`.
`OSDesktopInitService` (`:230`) serves it from
`~/.config/appmage/applets/<name>.js`. The script runs inside the desktop
page with the token, the `desktop` bridge and every RPC. Any process that can
write the person's home can therefore run code as the desktop on next login.
`OSConfigurationRpc.listCustomApplets` and Settings > Dock still offer them.
The route also uses `fs.existsSync` on a request path.

Fix direction: remove the `custom/` loader and route; convert any existing
file into a sandboxed extension (`ext:`) or drop it with a notice.

### F6. New extensions are sandboxed, but not isolated yet

`ExtensionFrame.js` uses `sandbox="allow-scripts"` with no
`allow-same-origin` and `srcdoc` from `UserExtensionRpc.read`. That is the
right shape. Two holes remain: U1 (a blind POST to the gateway works from an
opaque origin) and the user script from F1, injected into all frames. Check
whether WebKit runs user scripts in `srcdoc` frames. If it does, the token is
in the extension.

Fix direction: after U1, add a test that an extension frame cannot reach
`/rpc` and has no `AIOS_OS_TOKEN`. Inject the token only into the top frame.

### F7. Mail bodies

`MailDetailPane.js` uses `sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin"`
without `allow-scripts`. Scripts in mail do not run. `allow-same-origin`
plus an escaping popup is still more than a mail body needs; a CSP in the
`srcdoc` (`default-src 'none'; img-src` as chosen; `style-src 'unsafe-inline'`)
would close remote loads when images are off.

## Headers

### F8. No CSP or framing headers

Pages from the gateway carry no `Content-Security-Policy`,
`X-Frame-Options`/`frame-ancestors` or `Cross-Origin-*` headers (checked on
`/desktop`). Any site can frame a localhost page. After F1, each app origin
should get a CSP (`script-src 'self'`, no inline script for installed apps)
and `frame-ancestors 'none'` unless it is meant to be framed.

## Web apps

`web_app.rs` (in progress, uncommitted) gives a pinned remote page its own
session with no token, no bridge and no handlers. That matches the
rule that web apps are plain web pages. U1 still applies to them (they can
POST to localhost), so U1 is a prerequisite for shipping web apps.

## What this means for per-RPC permission tags

Tagging every RPC (phase 3) is right, and the gate can refuse
untagged ones. It only protects anything once:

1. U1 and U2 are closed (no tokenless or self-minted access).
2. Each app has its own origin and app-scoped token (F1), so the gate knows
   which app is calling.
3. Installed app windows lose the `desktop`/`overlay` bridge (F3) and
   experiences/extensions lose same-origin access (F2, F6).
4. The `custom/` applet loader is gone (F5).

## Order of work

1. U1, U2 — small changes, regression tests that fail on old code, then
   sync to the VM and hardware.
2. F5.
3. F3, F6 token-in-top-frame-only.
4. F1, F2, F8 with phases 2 and 4.
5. F4, F7.
