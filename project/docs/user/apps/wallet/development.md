---
title: Wallet development and tests
description: Component-owned capabilities, shared keyring ownership and test safety.
guide: developer
version: 0.4.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/wallet/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/wallet-app-agent-control.md`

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

Every change of a keyring's items goes through `KeyringService.changeItems`: one after
another per keyring, written to the disk first and shown afterwards, so a failed write
leaves memory and disk as they were. Refusals carry a `code`; `WalletWords.js` has the
words for a person, and a service's own message never reaches the window.

What Wallet saves goes through `KeyringService.saveCredential`, which links the entry to
the site of its address (`helpers/saved-login.js`: `kind` and `origin`, what
`BrowserLoginStore` looks for) and refuses a second login for the same username and
site, because the Browser would then offer neither. The address decides
where a password is filled in, so `saveCredential` refuses the Assistant and every dialog
is `data-human-only`. An item of another program keeps its attributes unless its address
was changed. Entries saved before this are linked
when the default keyring opens; items of other programs are left alone.

`KeyringRpc.readLoginImport` reads an exported CSV file once (`helpers/login-import.js`),
holds its logins in the service for one connection and window, and answers with counts
only; `finishLoginImport` saves them in one write and `cancelLoginImport` forgets them.
Both human-only methods refuse an Assistant actor. Every error is a code: no line, value or
parser message is logged or returned. The held logins end after five minutes, on any
lock, on a disconnect and on a new file.

New passwords have one maker, `RandomPassword.js` (Web Crypto), shared by the dialog and
the Assistant's `secrets generate`. In the dialog the value goes into the covered field
and nowhere else until the entry is saved.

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
human-assisted `human-delete` and `human-copy` gates. Showing or copying a password needs the
person's own login password, which no script types: the automatic run opens each request, checks that
the password is asked for and that nothing is shown or copied, and cancels. In `human-copy` a person
presses Allow and types it; the script then shows one password within the same two minutes. A platform refusal is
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
