---
title: Wallet development and tests
description: Component-owned capabilities, shared keyring ownership and test safety.
guide: developer
version: 0.2.0
last_updated: 2026-12-19
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/wallet/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Development and tests

The package owns its manifest/layout, root component, approval/selection model,
guides and host suite. Command/state fields use the common SDK and executor;
human bindings retain their existing rendering, serialized actions and error
dialogs. Shared escaping is imported from the SDK, not copied into the app.
Keyring RPCs and service remain platform-owned because the browser password
manager and keyring prompt consume them too. No private backend is required.

Stored values never reach the window in a listing: `KeyringRpc.getSecrets`
returns labels, attributes and a `hasSecret` flag (in-process callers such as
the Secret Service keep using `KeyringService.getSecrets`). A value comes only
from `KeyringRpc.revealSecret`, which needs a grant from
`KeyringRpc.confirmOwnPassword`. That method checks the person's own login
password with `helpers/own-password.js`, the check the lock screen uses. A grant
lasts 2 minutes from the check and does not extend with use. It is held by one
window and ends on any keyring lock, on a session lock (the lock screen unit,
logind `LockedHint` when that is unknown, `SystemRpc.lockSession`, the desktop "lock" action) or
through `KeyringRpc.endRevealGrant` when the window closes. All three methods
are `agent: false` and refuse an Assistant or automation actor (`HUMAN_ONLY`). A grant is bound to the RPC connection (socket id) and
the window's own random `windowId`. Another connection or window is refused, and
the grant ends when its connection disconnects. Each lock bumps an epoch. A password
check still waiting on PAM when a lock lands, or whose connection closed, gives no
grant (`LOCKED_DURING_CHECK`, `CONNECTION_CLOSED`). In the window, a lock, a keyring
change or a close moves `secretsGeneration`. A reveal or copy still in flight
across one of these is dropped, and an open password prompt is closed. A password
is copied only with the secret clipboard write: if that fails, nothing is copied
and the person sees an error.
The prompt is marked `data-human-only`. Saving an edit with an empty password
field sends `keepSecret: true`.

Run `just test-app org.appmage.Wallet` for component registration, stored-text
escaping, strict schemas/redaction, selection/search, confirmation/refusal,
request outcome verification, human binding and lifetime/error cases, and the
own-password gate before show/copy (`tests/wallet-reauth.test.js`). The service
side is `system-ui-server/tests/keyring-reveal-reauth.test.js` (run with bun).
Run `just agent-catalogue --check` for source-derived contract consistency.

On a dev instance nobody else is using, `just test-wallet-live <instance> <uid>` uses
owned synthetic databases/credentials and removes only its fixtures. It refuses
existing Wallet windows, snapshots database membership and verifies cleanup.
Native destructive confirmations and clipboard user activation are separately
human-assisted `human-delete` and `human-copy` gates. A platform refusal is
reported; it is not complete app qualification. Do not use real credentials as
fixtures. Test/readiness evidence and release qualification remain separate.

The package's `tests/qualification.json` maps the reviewed jobs to those checks.
`just qualify-app org.appmage.Wallet --run --instance <instance> --uid <uid>
--owner <owner> --request <request>` runs host checks, then the two manual stages,
then the automatic suite. Arrange a human at the VM before starting: Delete
and clipboard Allow each wait at most 110 seconds. Each manual fixture is brought
forward using its exact native window incarnation; a ready controller alone
does not prove the user can see its window. Do not interact during the final
automatic suite, which deliberately opens and dismisses approval dialogs.

[Overview](../wallet.md) · [Usage](usage.md)
