---
title: Mail development
description: Real state-store ownership, shared mail engine boundaries and deterministic migration tests.
guide: developer
version: 0.2.0
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/mail/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


# Development and testing

The package owns its root, sidebar/list/detail/composer, actual client state store,
layout, linked Markdown and tests. The store remains ordinary app logic; there is
no new Domain/Feature/CommandRegistry or parallel AI description. Root command/state
fields invoke/observe that same store, and stable menus retain their real callbacks.
Do not expose arbitrary store internals as public state or clone Mail RPCs into UI.

MailRpc, unified storage/providers, online-account services and shared TipTap
remain OS infrastructure also consumed elsewhere. This frontend package does
not own them merely because it renders them. Existing RPC ownership/runtime
validation stays authoritative. Component helpers use the shared validation,
incarnation, readiness, execution and cleanup path; generation parses source.

Destroy the app's exact socket/window observers, store subscribers, resize/sync
timers and editor work. Listener removal needs the same callback identity and
capture setting ([DOM API](https://developer.mozilla.org/en-US/docs/Web/API/EventTarget/removeEventListener)).
Use `just test-app org.appmage.Mail` plus `just test-mail-live <instance> <uid>`
after a reserved source-derived sync. The native runner refuses any existing Mail
window/account/message/draft/outbox, verifies exact-incarnation commands and real
menu/composer bindings, remounts, then checks preferences and mailbox unchanged.
It does not type message content or install an account. Empty-account native proof is not provider/send/
attachment/delivery qualification. No genuine mailbox is a disposable fixture.

The mail database is changed for a new version with `changeOnce`
(`system-ui-server/src/server/database/changeOnce.js`): one transaction, after a
checked copy (`mail.db.before-update`, removed after 30 days). Without room for
the copy nothing is changed: every use of the database is then refused with the
code `WAITS_TO_OPEN` and its `details` (`database/opensByItself.js`), the service
tries again every 10 seconds, starts the rest once it is open and sends
`mail-changed` with the action `opened`. The words for all apps are in
`@appmage/app-sdk/waiting-to-open`. Mail's own state has the phase `waiting`. The previous version can run
on the changed database, so a change must keep W8 true: never write the Outbox
status `pending`, which 0.3.0 sends, and never store a draft with neither
preview nor sender address, which 0.3.0 deletes. The copy is older than what was
sent since; putting it back can send mails again.

## Receiving

A provider that can receive has `openMailbox(creds, onRenewed)`. It returns an
object that speaks for one account on its server (`mail/boxes/GmailMailbox.js`,
`mail/boxes/ImapMailbox.js`, `mail/boxes/GraphMailbox.js` for Microsoft):

- `changes(state, known)`, `older(state, count, place)` and `search(query, count)`
  name mails by the server's own reference;
- `read(refs)` gives whole mails, `file(ref, part)` one file;
- `change(ref, { unread, starred, place })` changes one mail there;
- `readsBack` lists the places whose older mail is read by itself. A place is
  `inbox`, `sent`, `archive`, `trash`, `spam`, `drafts`, `own:<path>` (a folder of
  the person's own; for Microsoft its id) or `label:<id>` (Gmail);
- `folders()`, `createFolder(name)`, `deleteFolder(path)` and `empty(place)`;
- `keepSent(messageId, build)`, only where the server doesn't keep sent mails
  itself;
- `close()`.

`mail/MailSync.js` uses it the same way for every provider. It keeps one queue per
account, stores each batch before it notes how far it has read (`mail_sync`), and
fetches files only when they are wanted. `mail/ReceivedMails.js` decides which row
a mail is: by reference, else by Message-ID in the same account.
`mail/MailChanges.js` keeps what a server could not be told yet (`mail_changes`).
`mail/mailText.js` turns what other programs wrote into text and people. 

Microsoft tells what changed per folder since a mark. Making the first mark of a
large folder takes several checks; meanwhile new mail is asked for by date. A mail
that left a folder and turned up in no other is asked for by its id before it is
taken as deleted. Sending makes a draft there, adds the files and then sends it:
what fails before the last step was not sent. `tests/helpers/fake-outlook.js` is
the server for the tests; no request was tried against Microsoft itself yet.

The window hears of it through `mail-changed`: action `sync` when mails changed,
`status` when an account's problem or its waiting changes did. Emit on
`appServer.io`. A reload the person did not ask for is
`refreshMessages({ quiet: true })`.

Version 3 of the database adds `server_copy` (a sent mail whose copy the server
does not have yet), `mail_message_folders` (Gmail's labels of a mail) and
`mail_settings` (signatures, seconds to undo a send). A mail that can still be
taken back is in the Outbox as `waiting` with the reason `HELD`, so that the
previous version and a restart send it like any other.

The columns `fetched` and `conversation_id` and the two tables are version 2 of
the database. 0.3.0 joins conversations by subject when it runs; the next start
puts `thread_id` back to `conversation_id`.

Tests use servers of their own, never an account: `tests/helpers/fake-imap.js`
(TLS, with and without the extensions), `tests/helpers/fake-gmail.js`, and
`tests/fixtures/mail-0.3.0`, which is the unchanged code of 0.3.0 for the way back
and forth. Keep that folder as it is.
