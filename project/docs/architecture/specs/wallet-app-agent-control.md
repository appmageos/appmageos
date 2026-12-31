---
schemaVersion: 1
id: architecture/specs/wallet-app-agent-control
title: Wallet App Agent Control
description: Component-owned Wallet capabilities, package structure, secret-handling rules and validation boundaries.
guide: architecture
version: 0.2.0
created: 2026-10-04T17:50:00.000Z
updated: 2026-10-04T17:50:00.000Z
tags:
  - agent-control
  - built-in-apps
  - wallet
links:
  - architecture/specs/built-in-app-agent-manifest
last_updated: 2026-12-23
maturity: preview
---

# Wallet App Agent Control

## Status

The app migration moves Wallet into `apps/wallet` with an authoritative manifest, layout,
component, actual approval/selection model, linked Markdown and app tests.
Twelve command fields and three state fields live in `OsWalletApp`; the common
component lifecycle registers them. The app-specific Feature, CommandRegistry
and `.agent.json` are removed. Rendering, native dialogs, human action queue,
approval gating and secret redaction are preserved. All 25 host tests pass.
The installed default/1000 synthetic-keyring baseline passes 14 jobs, exact
generation/refusal checks, mounted human bindings, independent service readback
and owned-fixture cleanup. Clipboard activation and native Delete confirmation
remain separate human-assisted gates; platform refusal is never reported as a
successful copy. Current evidence is recorded separately, distinct from history below.

Historical 2026-10-04 accepted development qualification on the
default VM/UID 953 preceded this structural
migration. Its 23 host tests and four checks included installed 14-job coverage,
real human Delete and clipboard copy. That evidence is not automatically carried
forward as migrated or release-image qualification.

## Architecture

```text
Component command/state fields -> common ApplicationContract executor -> WalletModel -> window + shared KeyringRpc
```

Human controls run through an ordered queue (`runCommand`) so an action arriving while the contract is busy is not dropped; failures reach the user through an alert.

`app.json` preserves the existing launch route, identity and aliases. No reuse
policy is invented: Wallet previously declared none. Keyring RPC/service stay
shared with Browser/password management and the native keyring prompt; no private
backend is introduced. The SDK re-exports the same shared escaping helper.
Canonical documentation lives in linked package Markdown; generation projects
it into public guides and derives contracts without a parallel app registry.

## Secret rules

No schema, state, list, result or error carries a passphrase or secret value. Lists return ids and labels, with only booleans for username and URL presence. The live script asserts that its synthetic passphrase and secrets never appear in any command output. Passphrase entry, credential creation or editing, reveal, copy and website opening are human-only.

## Fixed defects

- Unescaped database names, paths, labels, usernames and URLs reached `innerHTML`; all interpolations now use the shared `escapeHtml` from `Security.js`, guarded by a hostile-data test and a static check.
- The empty-search state replaced the grid's parent markup and detached the grid, so cards never returned after a no-match search. The empty state is now rendered inside the grid (regression test failed before the fix; also checked live).
- Reveal/copy/open-page approval is bound to the original keyring and credential ID; switching or locking before Allow fails without performing the action. Host regressions cover switching and locking; installed coverage proves the lock-during-prompt rejection.

## Trusted human-approval requests

`wallet.database.unlock.request`, `wallet.database.create.request`, `wallet.credential.compose.request` and `wallet.import.request` (approved for Wallet scope only), plus `wallet.credential.reveal.request`, `wallet.credential.copy.request` and `wallet.credential.open-url.request` (policy: explicit human confirmation, value never exported) open the window's own prompt with non-secret fields prefilled; their schemas have no passphrase or secret field. Execution verification only proves the prompt is rendered and waiting. The outcome is the separate state `wallet.request`: `awaiting-human`, `confirming`, `completed`, `cancelled`, `failed` or `timed-out` (120 s). The window's handlers report outcomes through the domain; "completed" is set only after the keyring service independently confirms (unlock/create: listed and unlocked; compose: the credential exists with a stored secret). Wrong attempts keep the request waiting and are counted. One request at a time; a request is refused while any Wallet dialog is open. The live script uses `os-cfg ui type/click` on an owned synthetic fixture as the stand-in human (wrong then right passphrase, add, edit, create-cancel, create) and asserts no secret in any agent-visible output. The timeout is covered by host tests only. Reveal, copy and open-page requests show an in-window Allow/Deny prompt (`.osa-wallet-approval`); the action runs only after Allow, through the same methods the card buttons use. Copy is verified live by comparing a hash of what reached the clipboard (recorded in the page) with the expected value, never exporting it; open-page requests accept http(s) only and the live test replaces `window.open` with a recorder so no real page opens.

## Supported jobs

list-databases, select-database, lock-database, search-credentials, list-credentials, delete-credential, add-database-reference, remove-database-reference, request-unlock, request-create-database, request-compose-credential, request-reveal-secret, request-copy-credential, request-open-credential-url, request-import, read-request-outcome.

## Explicit gaps

- The native Delete confirmation cannot be driven by `os-cfg ui`; the qualification run included a real human trash-button click and native confirmation, with independent synthetic-record deletion and cleanup checks.
- The human Lock click is exercised live on every run: the fixture is unlocked through the service, the real Lock button is clicked, and the service and window must both report it locked.
- The Browse button (native file chooser) is not driven; the exact-path `wallet.database.add` is the accepted agent alternative.
- `wallet.credential.compose.request` with `generate: true` has the window make a password; the value stays in the covered field, and the person saves it.
- `wallet.import.request` opens the import dialog. The person chooses the file and confirms; the outcome holds counts only.
- `just test-wallet-live <instance> <uid>` runs the owned fixture. Separate `human-copy` and `human-delete` modes require real interaction. The human wait must complete within the qualification runner's per-check timeout; approval timeout is host-tested, not installed-tested.
