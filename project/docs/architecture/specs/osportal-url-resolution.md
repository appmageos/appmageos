---
title: OSPortal URL Resolution
description: The single canonical way every AppMageOS component learns where OSPortal is, and why nothing else may hardcode or re-derive it.
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# OSPortal URL Resolution

OSPortal is AppMageOS's single external connection point — release/subsystem
artifacts, the development provisioning profile, enrollment and OS updates all go through it. There is exactly **one**
function in the entire OS that actually *resolves* "where is OSPortal":
`resolve_portal_url()` in
`mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_config.py`, a module
of the always-running `org.appmage.Root1` daemon.

**2026-09-12 update:** resolution moved from the session layer
(`OSSupernet.getPortalUrl()`) to Root1. The OS-update engine
(`system_update.py`) has no user session to ask — `appmage-os-update-check
.timer` fires as root with nobody logged in — so it cannot receive an
already-resolved value from a Node caller the way subsystem installs do (see
rule 3 below, which still holds for *that* direction). Root1 is the only
component guaranteed running regardless of session state, so it now owns the
one resolution function, and everything downstream — including the session
layer — is a caller that receives an already-resolved value from it, not an
independent resolver.

- `resolve_portal_url()`: admin-set override
  (`/var/lib/appmage/config/portal-url-override.json`, absent by default) →
  the profile's baked default (`/etc/appmage/endpoints.env`, written once at
  build time by `scripts/build-os.sh` from `scripts/lib/image-portal-url.sh`,
  never touched at runtime) → hardcoded `https://os.appmage.online`.
- The baked default per profile: development images
  `https://osportal-dev.appmage.online` (the dev portal's https origin through
  the Cloudflare tunnel, where it signs people in; since 2026-12-14),
  distributable profiles `https://os.appmage.online`. Until 2026-12-14 dev
  images baked `http://os-dev.appmage.online:4035`, the dev host's LAN port.
  Links the OS builds from the portal URL (Quick Settings' remote desktop)
  then opened on that http origin, which has no session after a sign-in on
  `https://osportal-dev`. An explicit build URL (release automation, or
  `http://os-dev…`/localhost for a LAN-only dev host) still overrides it.
  Dev images built before that keep the old value until
  rebuilt or until an admin sets the override.
- `Root1.GetPortalUrl` / `Root1.SetPortalUrl` (D-Bus; `appmage-rootctl
  system-portal-get` / `system-portal-set <url>`) expose it. `SetPortalUrl`
  requires polkit `auth_admin` (`org.appmage.system.portal.policy`) — no
  session-agent bypass, matching `org.appmage.system.update.policy`'s own
  precedent, because which portal a machine talks to is machine-wide, not a
  per-desktop-account preference (the Settings UI already required admin
  elevation for this before the resolution mechanics were fixed to match).
- `OSSupernet.getPortalUrl()` (session layer) is now a thin caller: it shells
  out to `appmage-rootctl system-portal-get` and falls back to the build-time
  constant only if Root1 itself is unreachable. There is no per-user
  `OSConfigurationService` override anymore — that was always the wrong
  scope for a machine-level fact, and dropped rather than kept as a legacy
  fallback.
- `appmage-os-update-finalize` (a separate sandboxed process,
  `ProtectSystem=strict`) imports `system_config` directly and calls
  `resolve_portal_url()` in-process — no D-Bus round trip needed, same
  daemon's package. `ProtectSystem=strict` only blocks writes; reading the
  override file still works.

## Why this document exists

On 2026-08-14 it was found that `appmage-dbus-server.py` (the privileged D-Bus
daemon) had its own, entirely independent default —
`APPMAGE_SUBSYSTEM_UPDATE_URL=http://10.0.2.2:4035/artifacts/subsystems` —
hardcoded directly into `appmage-dbus-server.service`'s `Environment=` line,
**unconditionally for every build profile, including release**. `10.0.2.2`
is QEMU's SLIRP gateway address; it does not exist outside a QEMU dev VM. On
any real machine or on the production server, subsystem install/update would have silently
tried to reach a nonexistent host. Two further, quieter duplicates of the
same pattern were found alongside it: `SubsystemService.resolveUpdateUrl()`
checked `process.env.APPMAGE_SUBSYSTEM_UPDATE_URL` directly before ever
calling `OSSupernet.getPortalUrl()`, and `config.js` independently seeded
that same env var into `SubsystemService`'s constructor config — two more
places that could have silently disagreed with the real resolved value.
`scripts/mirror-waydroid-ota.py` had the identical default-to-QEMU-IP
pattern too.

None of these were exercised by anything that would have surfaced the
mismatch — each had its own plausible-looking fallback, so nothing ever
errored, it just silently used the wrong host. This is the same failure
shape as the `APPMAGEOS_SUBSYSTEM_ARTIFACT_ROOT` bug documented in
[Release Engineering](release-engineering.md): **a value with more than one
place it could be defined will eventually have those places disagree, and
nothing will tell you.**

## The rule

1. **Resolving the OSPortal URL happens in exactly one function**:
   `resolve_portal_url()` in Root1's `system_config.py` (see the 2026-09-12
   update above). Priority order: admin-set override
   (`/var/lib/appmage/config/portal-url-override.json`, set via
   `Root1.SetPortalUrl`, polkit `auth_admin`) → the profile's baked default
   (`/etc/appmage/endpoints.env`, written once at build time by
   `scripts/build-os.sh`) → hardcoded `https://os.appmage.online`.
2. **Every other component — Node or Python — either calls into Root1
   (`GetPortalUrl` / `appmage-rootctl system-portal-get`, or imports
   `system_config.resolve_portal_url()` directly if it's already a module of
   the same daemon) or receives an already-resolved value from something
   that did.** Never read `APPMAGE_PORTAL_URL`/`APPMAGE_SUBSYSTEM_UPDATE_URL`
   directly and never maintain a second default for either.
   `OSSupernet.getPortalUrl()` (session layer) and `machine-agent`'s own
   `getPortalUrl()` shim both do this now; `CommandExecutionService` calls
   `OSSupernet.getPortalUrl()` with no fallback of its own. Root1's
   connectivity probe (`platform.py` / `connectivity.py`) imports
   `resolve_portal_url()` in-process; an unusable value makes the portal
   step `unknown`, never a default of its own.
3. **Subsystem installs still use the caller-resolves-and-passes-down
   pattern**, and that's correct for them specifically: they always run from
   a live user session, so there's always a Node-side caller available.
   `appmage-dbus-server.py`'s `Install(subsystem, update_url)` /
   `Update(subsystem, update_url)` D-Bus methods are the pattern:
   `SubsystemService.resolveUpdateUrl()` calls `OSSupernet.getPortalUrl()`
   once and passes the value down; the daemon does zero resolution of its
   own for *these* calls. OS updates can't use this pattern (no session may
   exist when the daily timer fires), which is exactly why they go through
   Root1's own `resolve_portal_url()` instead — see the update at the top.
4. **Host-side build/publish scripts** (`publish-release.sh`, `publish-subsystems.sh`) run outside any live
   OSPortal process and can't call `getPortalUrl()` either — they must be
   told the target URL explicitly (an env var with **no fallback default**,
   or an explicit flag) and fail loudly if it's missing, rather than
   guessing. A build script silently defaulting to the QEMU dev address is
   exactly how this bug happened in the first place. The Android mirror only
   stages verified upstream archives. It has no portal URL to resolve.
5. **`10.0.2.2` (the QEMU gateway) must never appear as a fallback/default
   value anywhere except the actual dev-VM launch scripts**
   (`scripts/build-os.sh`'s dev-profile branch, `scripts/run-vm.sh`). If you
   find it as a `.get(..., "http://10.0.2.2:...")`-style default anywhere
   else, that's this bug recurring.

## Checking for a recurrence

```bash
grep -rn "10\.0\.2\.2" --include="*.py" --include="*.sh" --include="*.js" .
grep -rn "APPMAGE_PORTAL_URL\|APPMAGE_SUBSYSTEM_UPDATE_URL" --include="*.py" --include="*.js" .
```
Review every hit for a second independent default. Android bootstrap receives its
mirror URL from Root1 after portal resolution. The offline staging script and
guest archive verifier never select a portal origin.
