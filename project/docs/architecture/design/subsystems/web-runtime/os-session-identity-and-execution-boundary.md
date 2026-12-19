---
title: OS Session Identity and Execution Boundary
status: draft
date: 2026-06-19
description: Technical preview documentation for OS Session Identity and Execution Boundary.
guide: architecture
version: 0.1.0
last_updated: 2026-08-15
maturity: planned
---

# OS Session Identity and Execution Boundary

## Purpose

AppMageOS keeps one global `appmage-framework-desktop` backend so the greeter,
OAuth login flows, and desktop surfaces do not pay the cold-start and memory cost
of one Bun framework instance per user. The global daemon is not the user identity
authority. It accepts only session identity that is derived from the OS login
path and then scopes every user operation through a centralized AppMageOS context.

## Authority Chain

The login authority is `greetd` plus PAM. The web login shell is only a UI. It
submits credentials to the native Rust greeter bridge, and the bridge speaks the
`greetd` IPC protocol over `GREETD_SOCK`. Once PAM authentication succeeds,
`greetd` starts the user session command, currently `uwsm start wayfire`.

The secure production token flow is:

```text
greetd/PAM authenticates user
  -> greetd starts the user's uwsm/Wayland session
  -> native shell runs inside that Unix user session
  -> native shell asks the local AppMageOS session broker for a token
  -> broker validates caller UID/session using kernel identity
  -> broker returns a short-lived signed OS session token
  -> native shell injects token into every WebKit shell window
  -> AppBuilder RPC middleware validates the token
  -> services read trusted identity from AsyncLocalStorage
```

The current development prototype still has a web `AuthRpc.authenticate` preflight
for the single `appmage` user. That preflight must not be treated as production
login authority and does not issue the desktop OS session token. The token is
issued through the native greetd-validated path after PAM authentication succeeds.

## Framework Boundary

The AppBuilder framework already provides the primitives we need:

- RPC middleware loaded from app and plugin paths.
- Role definitions loaded from `server/roles`.
- `ContextManager`, backed by `AsyncLocalStorage`.
- `BaseService.contextManager` for request-scoped identity lookup.

The framework's built-in `AuthRpc` is SaaS/tenant oriented and depends on
`UserService`, `DatabaseService`, subscription records, and OAuth services. The
AppMageOS desktop profile intentionally disables those services, so OS login and
Unix user identity live in the AppMageOS core app instead of in framework code.

## Central Services

`OSIdentityService` is the only service that resolves Unix users. It reads system
identity from `/etc/passwd`, validates regular users, derives `home`,
`XDG_RUNTIME_DIR`, and checks administrative group membership.

`OSSessionService` signs and verifies AppMageOS OS session tokens. A token carries
only server-derived identity:

```js
{
  userId: "unix:1000",
  username: "alice",
  uid: 1000,
  gid: 1000,
  home: "/home/alice",
  runtimeDir: "/run/user/1000",
  roles: ["os:user"],
  sessionType: "desktop",
  issuedAt: 1781800000000,
  expiresAt: 1781807200000
}
```

`OSProcessService` is the only service allowed to launch user processes. It runs
commands with the authenticated user's environment and user systemd manager:

```text
runuser -u <username> -- sh -c '<env> systemd-run --user --collect -- <command>'
```

Direct `exec()` calls for user applications are not allowed outside this service.

`OSPrivilegedActionService` is the only gateway for privileged actions. It accepts
fixed action IDs, not shell commands. Production actions must map to polkit
actions, root-owned helper mechanisms, or locked-down systemd units.

`OSElevationService` issues scoped, short-lived elevation tokens for app/window
lifetimes. Elevation is not a root WebView. It is an authorization capability
attached to the requesting app/window and checked by privileged RPCs. Passwords
are verified through a dedicated `polkit-1` PAM service
(`mkosi.extra/etc/pam.d/polkit-1`) via a small native helper,
`appmage-pam-auth` (`subsystems/web-runtime/pam-auth-helper`), not by relaying
the password to `sudo`. This matters specifically for `systemd-homed` accounts:
`sudo`'s own PAM service (`system-auth`) lets a `pam_systemd_home` failure fall
through to `pam_unix`, which can never succeed for a homed-only account, so a
merely-slow homed unlock (e.g. under I/O pressure from a busy app install) was
indistinguishable from a genuine wrong password and could accumulate
`pam_faillock` strikes into a real lockout. `polkit-1`'s stack avoids that
fallthrough for homed accounts while still letting non-homed accounts (e.g. the
live-mode `appmage` account) authenticate normally. The password prompt itself
is shown through the Rust-shell global dialog bridge, so security-sensitive
prompts use a native shell-owned surface instead of browser `window.prompt()`.
`OSElevationService` also registers a real
`org.freedesktop.PolicyKit1.AuthenticationAgent` for its session (see
`registerPolkitAgent()`), so it is capable of answering standard polkit
`CheckAuthorization` requests too — but `BeginAuthentication` only ever
auto-approves a request that matches the currently logged-in desktop user *and*
already holds a live grant from this same app-driven flow; it does not show a
fresh interactive prompt on behalf of an arbitrary external `pkexec` caller.
That remains a known, separately-scoped gap, not a silently-assumed capability.

## RPC Middleware

`OSSession` middleware validates the token sent by WebKit surfaces and populates
both `socket.session` and the framework async context:

```js
store.userId = "unix:1000";
store.user = { username, uid, gid, home, roles };
store.osUser = { username, uid, gid, home, runtimeDir };
store.roles = ["os:user"];
store.sessionType = "desktop";
```

The framework `RequestContext` and `RoleCheck` middleware then operate on the
trusted session object. Client-provided `username`, `uid`, `home`, `roles`, or
`isSystem` values are never trusted.

## Role Model

- `public`: login, wallpaper reads, and greeter-safe power actions only.
- `os:user`: own settings, desktop window operations, launching own apps,
  lock/logout, and reading own session state.
- `os:admin`: may request privileged actions, but still cannot submit arbitrary
  shell commands.

## New Windows And Pages

Opening Settings or any other shell page in a new WebKit window must preserve the
same permission boundary. The native shell injects the OS token into every window,
and the client stores the token for same-origin framework pages. A new Settings
window therefore makes RPC calls with the same `osUser` identity and role set as
the desktop shell.

This is a bearer token for local shell RPC only. It does not grant Unix file
permissions by itself; user processes still run through `OSProcessService` under
the authenticated Unix UID.

Administrator windows add a second token: `AIOS_ELEVATION_TOKEN`. The token is
scoped to an app ID, optional window ID, and explicit scopes such as
`settings.system` or `app.launch.elevated`. Settings is allowed to request this
mode. Arbitrary third-party `.desktop` entries are not shown "Run as
Administrator" until they explicitly opt in through trusted metadata and a
reviewed launch policy.

All WebKit windows created by the shell also receive `window.AppMageDialog`.
New Settings pages, launcher overlays, and standalone app windows therefore use
the same Rust-owned prompt surface for OS confirmations and elevation prompts.
The dialog bridge only collects user intent or credentials; it does not bypass
RPC session checks, role checks, sudo/PAM checks, polkit checks, or fixed action
execution rules.

## Privilege Escalation

Privileged work follows a request/authorize/execute flow:

```text
user clicks privileged action
  -> RPC checks authenticated user and role
  -> OSElevationService creates or validates a scoped elevation token
  -> OSPrivilegedActionService executes a fixed pending action
  -> polkit-1 PAM (via appmage-pam-auth), or a root-owned mechanism authenticates the operator/admin
  -> a narrow helper/systemd unit performs the exact action
```

The web runtime never exposes a root shell RPC, and it never accepts arbitrary
commands for privileged execution. Developer root shells remain native terminal
operations through PAM/sudo/su.

## Security Invariants

- `greetd`/PAM authorizes login; the web UI does not.
- Session tokens are minted from OS-derived identity, not client identity.
- All per-user paths come from `OSIdentityService`.
- All user process launching goes through `OSProcessService`.
- All privileged jobs go through `OSPrivilegedActionService`.
- RPC events and settings changes are scoped to the authenticated user when a
  user context exists.
- Greeter RPCs can power off/reboot but cannot write user config or launch apps.
- `SystemRpc.executeCommand` is development-only until replaced with fixed action
  RPCs.

## References

- greetd documents that greeters are arbitrary applications speaking the greetd
  IPC protocol over a Unix socket, and that a session tracks authentication then
  command execution with the provided credentials.
- polkit documents the intended model of unprivileged subjects requesting service
  from privileged mechanisms, with authorization delegated to the polkit
  authority and authentication agents.
