---
title: Storage Accounts and Provider Health
description: Administrator-owned provider accounts, canonical roots, capability validation and downstream health propagation.
guide: architecture
version: 0.1.0
last_updated: 2026-08-23
maturity: preview
---

# Storage Accounts and Provider Health

## Authority and model

Only an OS administrator may add, authorize, reauthorize, change or revoke a
storage account. Root1 derives the D-Bus sender and enforces polkit; the Bun
facade also requires an admin-scoped elevation grant. Users receive only safe
status for drives shared with them. Credentials, provider configuration and
diagnostic evidence remain root-only.

S3-compatible and Backblaze B2 accounts enter through a one-time root-owned
`0600` staging file. Google Drive and Microsoft Drive use an unprivileged
system-browser authorization-code flow with PKCE, a random state value and a
loopback callback. Root1 does not open the browser or redeem authorization
codes; it consumes only the completed, strictly typed staged account and
machine-encrypts its token. Google continues to support loopback redirects for
desktop clients, while Microsoft recommends PKCE for desktop authorization
code flows and requires `offline_access` for refresh tokens. The AppMageOS
desktop OAuth client registrations are explicit inputs; rclone's shared Google
client ID is not used because its retirement is scheduled during 2026.

References: [Google loopback migration](https://developers.google.com/identity/protocols/oauth2/resources/loopback-migration),
[Microsoft authorization-code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow),
[Microsoft scopes](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc),
[rclone Google Drive](https://rclone.org/drive/), and
[rclone OneDrive](https://rclone.org/onedrive/).

Each account has an opaque `accountId`, provider kind and canonical root. An
object store root is bucket plus normalized prefix. A hierarchical provider
uses a stable provider object/folder ID where available, not a mutable display
path. Every drive, sync and backup path is relative to that root; no API accepts
a raw rclone remote, URL, shell argument or arbitrary local path.

## Validation and health

Validation separately records credential decryption, authentication, root
existence/type, list/read/write/rename/delete capability, checksums, delta or
change-feed support, quota and a private access sentinel. A policy declares
which operations it needs, so an account may support backup while being
unsuitable for a writable drive.

Health states include `validating`, `usable`, `degraded`, `offline`,
`rate-limited`, `needs-auth`, `invalid-root`, `permission-denied` and
`revoked`. Observations expire. Generic Internet state cannot override a
successful private/Supernet provider probe.

Failure propagation is fail-safe: new work is blocked, sync is suspended
without inferring deletions, mounted drives follow their explicit offline
policy, and durable pending writes are preserved. Account removal is refused
while referenced. Credential replacement is validated before atomically
advancing its revision and reconciling dependents.

## Test boundaries

- Unit: root canonicalization, relative-path traversal rejection, provider
  requirement matching, state expiry and dependency propagation.
- Security: non-admin, forged UID, direct D-Bus and cross-user access are
  denied; secrets never occur in argv, environment, logs or API responses.
- Provider contract: local fake providers exercise every error and capability;
  opt-in real-provider tests cover OAuth/PKCE and object/hierarchical roots.
- Failure: expired token, revoked scope, 403, 404 root, empty listing, timeout,
  DNS failure and rate limit cannot be mistaken for a valid empty remote.
- Integration: credential revisions restart only affected mounts and defer
  running jobs to their pinned revision.
