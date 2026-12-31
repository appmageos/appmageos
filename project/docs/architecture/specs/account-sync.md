---
title: Account Sync Across the Person's Computers
description: How bookmarks, open tabs, history, portable settings, Store apps, online accounts, Wi-Fi and copied text follow the person across the computers signed in to one AppMage Account, encrypted on the computer with a key the portal never sees.
guide: architecture
version: 0.4.1
last_updated: 2026-12-26
maturity: preview
---

# Account sync across the person's computers

Syncs **browser bookmarks, open tabs ("Tabs on <computer>"), browsing history (when the person
turns it on), portable settings by category, and copied text (when the person turns it on)**,
between every computer signed in to the same AppMage Account. Since 0.4.0 of this spec
(sync-p1, personal sync for release 0.3) also **Store apps, online accounts and saved Wi-Fi**
("What follows the person"). Passwords come later (below). Fleets (one setup for many computers)
are a separate, later design (0.4) and are not built here; nothing here assumes them.

**Files never go through sync.** Files follow the person through linked object storage (Online
Accounts storage accounts / rclone remotes, Cloud Drives). The sync store holds small encrypted
records only (one record is at most 256 KB at the portal); no collection carries file content, and
`reconcile` accepts only the declared kinds.

**Who syncs.** Sync is per local login: one AppMage account per login (linking another needs
signing out first, `ACCOUNT_ONE_PER_LOGIN`). A personal sign-in may come from any AppMage account
and never changes which account the computer belongs to (see `appmage-account-sign-in.md`).

## Choice

Research (2025/2026): Firefox Sync encrypts every record on the device with keys derived from
the account password (the server sees ciphertext only). Chromium encrypts with server-held
keystore keys by default and is end-to-end only with a custom passphrase. Apple's iCloud Advanced
Data Protection keeps keys on trusted devices, which hand them to a new device.

AppMage Accounts sign in with OAuth (no account password on the computer), so a key derived from
a password isn't available. We use the device-held key model:

- **One sync key per person**: 256 random bits, made by the first computer that turns sync on,
  kept in that person's keyring on each computer, never sent to the portal.
- **Every record is encrypted on the computer** with AES-256-GCM. The record's place
  (`collection/id`) is the additional data, so the portal can't swap one record's ciphertext into
  another. The portal stores only ciphertext, ids, sizes, change numbers and which computer wrote
  each record.
- **A new computer gets the key one of two ways** ("Unlocking a new computer"):
  approve it on a device that already syncs (the hand-over below), or type the **recovery code**
  (the sync code) on the new computer. The code is 52 base32 characters plus a 4-character check, in groups of four
  (Crockford alphabet, so 0/O and 1/I/L can't be confused). *Start over* makes a new key and
  forgets everything synced at the portal.
- A key check record (`meta/keycheck`, encrypted with the key) lets a computer tell "no key yet",
  "this key is right" and "this key differs" apart without revealing the key.

### Unlocking a new computer (0.3)

The sign-in flow offers two clear options when the account already has a key and this computer
doesn't (`SYNC_NEEDS_CODE`), in Settings › Online Accounts › *Sync across your computers*:

1. **Approve on another device**: the six-digit hand-over below, from any device that already
   syncs. The protocol is device-agnostic: requests and responses carry `kind: "computer" |
   "phone"`, so the **MageLink phone app** can be the approver (or the requester) once it holds the
   key. Its primitives are X25519, HKDF-SHA-256 and AES-256-GCM, all in WebCrypto. A test
   (`account-sync-unlock.test.js`) runs an approver written only against `SyncHandover.js`, with no
   `AccountSyncService`. **Follow-up:** the phone app side (MageLink app UI, storing the key in the
   platform keystore) is not built in this slice.
2. **Use your recovery code**: the sync code, typed on the new computer. No other device needed.

**A stale key (live sync test, 2026-12-13).** A computer that once held the key can find it out of
date: the account's key changed (Start over on another device, a rotation, or this computer removed
and added back). Its key no longer opens the account's key check, and it isn't the rotated key
either. Sync then stops with `SYNC_KEY_MISMATCH` and records `keyStale`. Settings says "This
computer's sync key is out of date" and offers both ways in. *Save your recovery code*, *Show
recovery code* and *Clear synced data* are hidden for the stale key. `requestKey` and
`useSyncCode` are allowed while the key is stale. The stale key is replaced only by a key that opens
the account's key check (a hand-over grant or the recovery code), so a failed attempt keeps the old
key. A key held here is replaced only when the account's key check is present and opens with the
new key; with no key check, the old key is kept (`SYNC_NO_KEY_CHECK`), on both the recovery-code and
the hand-over paths. `requestKey` checks for a stale key, and records it, inside the sync queue. So
a request made right after the key changed elsewhere, before any local sync, is shown and polled.
The grant is checked again when it is taken. Tests: `account-sync-stale-key.test.js`, settings
`account-sync-consent-ui.test.js`.

**Hand-over after a rotation (live test bug 2, 2026-12-13).** The hand-over messages (`keyreq`,
`keyresp`, `keygrant`) are protected with X25519 and the check code, not with the sync key, so they
carry no generation of their own. Every hand-over write is stamped with the account's current
generation, read from `/v1/info` when it is written. A new, stale or removed computer can then ask
after any rotation. The store's generation fence is unchanged for every collection: data written
on an old key is still refused. A removed computer still gets the key only when the person allows
it on another device after comparing the check code. A request that can't be sent is never shown
as waiting: the computer drops the request, records `keyRequestError`, and Settings shows "Couldn't
ask your other devices" with *Try again*.
While it waits, the requesting computer's card follows status: the check code appears as soon as
it exists, and the card shows sync as soon as the grant is taken, whether by the card or by the
background sync. Once it has the key, the new computer removes its request first (so an approver
can't answer it again), then the answer and the grant. A delete that fails is retried on the next
sync (`handoverCleanup`).

**Consent is the person's (sync-p1 review).** The recovery acknowledgement
(`AccountSyncRpc.acknowledgeRecoveryCode`) and automatic Wi-Fi joining (`setWifiAutoJoin`) are not
part of the general sync settings: `set` refuses them (`SYNC_PERSON_ONLY`). They, `joinSyncedWifi`
and `syncCode` are `agent: false` and also refuse any agent actor inside the service. The
acknowledgement is one-way for the current key (`recoverySavedFor` = key id). A new key, after a
removal or Start over, asks again.

**The recovery code is saved at setup.** On the first sync of a computer that holds the key, the
card shows the code once, with **Copy** (the clipboard write is marked secret, so clipboard history
and copied-text sync skip it), **Print** (only the code, from a hidden frame) and **I've saved it**.
After that, **Show recovery code** needs the person's login password
(`AccountSyncService.syncCode({password})`, checked like the lock screen in
`helpers/own-password.js`, which hands the password to the PAM helper on stdin (never argv) and logs
only fixed text; `SYNC_PASSWORD_NEEDED` / `SYNC_PASSWORD_WRONG`). Every reveal after the
acknowledgement needs it. A revealed code hides after two minutes and when Settings closes. The
print frame is removed at `afterprint`. Losing every device and
the recovery code means the synced data can't be recovered. The computers and their files are
unaffected, and *Start over* resets sync with a new key. Provisional: "saved" is remembered per
computer, not per account.

**No sync passphrase in 0.3.** Later options, not built:

- **Passkey unlock (WebAuthn PRF)**: a passkey's PRF output wraps the sync key, so a new device
  unlocks with the person's passkey, with no code and no other device. It is waiting on PRF support
  across the authenticators people actually use (platform authenticators and security keys
  differ) and on a recovery story when the passkey is lost. It must never let the portal unwrap.
- **Hardware-backed escrow**: the key escrowed to HSM-protected servers behind a PIN with a
  guess limit (the iCloud Keychain / WhatsApp backup model). It needs HSM infrastructure, an audit
  and a guess-limit design we can prove. Until then it would weaken "we can't unlock it".

For comparison: Chromium sync is end-to-end only with a custom passphrase; ours is end-to-end by
default.

### Key hand-over (no sync code)

A computer that turns sync on where the account already has a key asks the person's other
computers for it (`sync/SyncHandover.js`). The check code is a short authentication string with a
hash commitment, the pattern of ZRTP (RFC 6189 §4.4.1.1) and Matrix's `m.sas.v1` verification:

1. **Commit.** The new computer makes a one-off X25519 key pair; its private half stays in
   `~/.local/share/appmage/sync/handover.json` (0600). It posts a **key request** (collection
   `keyreq`, one record per computer) with its name, a request id and a **commitment**,
   `SHA-256(request id ‖ public key)`, not the key itself. The request lasts ten minutes.
2. **Answer.** A computer that holds the key notices it within about 20 seconds, makes its own
   one-off key pair (kept in `handover-answers.json`, 0600) and posts its public key as a
   **response** (collection `keyresp`).
3. **Reveal.** The new computer keeps the first response for good and only then adds its public
   key to its request.
4. **Check code.** The answering computer checks the revealed key against the commitment it saw
   before answering. Both derive six digits with HKDF-SHA256 from the X25519 shared secret over the
   whole transcript (request id, commitment, both public keys). The new computer shows "allow this
   computer there; it shows 123 456". The other shows a notification, "Allow <computer> to sync?",
   whose only button opens Settings › Online Accounts; the card shows the code with **Allow** /
   **Don't allow**.
5. **Grant.** On Allow, that computer seals the sync key with AES-256-GCM under a second key from
   the same HKDF (AAD = the transcript) and posts it as a **grant** (`keygrant`). The new computer
   opens it and checks it against `meta/keycheck`; a grant made with any other key is refused. It
   keeps the key, then removes the request, response, grant and its private half.

The portal relays only public keys, a commitment and sealed bytes. It can sit in the middle of
both computers, but it must fix the key it plays toward the answering computer (the commitment)
before it sees that computer's key, and the key it plays toward the new computer before that
computer's key is revealed, so it can't choose keys that make the two codes match: one guess per
request, one in a million, and a mismatch the person sees. Until 2026-12-07 the code was a hash of
the new computer's public key alone, which the portal could grind (about a million key pairs) and
have the key sealed to itself; requests in that format (no commitment) are now refused. Allowing is
`agent: false` and only in Settings: the Assistant can't allow a computer. The sync code stays as
the other option ("Use your recovery code").

## Records, order and conflicts

- **Portal store** (OSPortal `SyncStoreService`, contract `OSPortal/docs/account-sync.md`): per
  person in an account; collections of records `{id, payload | deleted}`.
- **Order**: every write gets the account's next change number. A computer reads "everything
  after the number I last saw" (its cursor), so it never misses a change and clocks don't have to
  agree.
- **Whose position**: every account counts its changes by itself. `state.json` therefore keeps which
  login (a hash of account and email) at which portal the cursors, the mirrors, the marks of what was
  deleted and the key generation belong to. Signed out, or when the keyring can't be read, everything
  stays. Stored without an account (before this was kept) counts as the present account's, so an update
  reads nothing again.
- **Another account gets nothing unasked**: when the login in use belongs to another account or portal,
  sync turns itself off before anything is sent or read, one notification without a pop-up and the sync
  page say why, and what is stored is dropped, also a half done change of the sync key. Turning sync on
  is then a first link, with the question what to sync. It also stays off after going back to the
  earlier account. `portal()`, which every way to the account goes through, refuses with
  `SYNC_ACCOUNT_CHANGED`, so a sync during which another account is chosen stops too.
- **Conflicts**: each record carries, inside the encrypted payload, when it was edited. When the
  same record changed on two computers before they synced, the newest edit wins on both.
- **Deletes** are tombstones (no data) so the other computers learn of them. A tombstone carries
  no time, so an edit made here that is still waiting to be sent wins over a delete from elsewhere
  (the record comes back rather than an edit being lost).
- **Missing is not deleted**, for every kind. A bookmark or page is deleted on the
  account only when it was deleted by the person, or by the Assistant with a yes. The Browser records
  that with its time (`BrowserSyncMarks`) and hands it over as `deleted`, or `cleared` for a time of
  the history, until the account has it. What is only missing in a list comes back: after a full
  storage, a list that can't be read, a restart or a second window with an older list. The engine
  refuses a list when nobody said what a missing record means (`deletions`),
  and what it gave to an app counts as held there only when the app hands it over again. The copy of
  a deleted record that another window or computer still holds does not bring it back; an edit does.
  A page visited again after it was deleted, or after the history was cleared, stays: the mark
  counts only for visits up to its time. A changed bookmark also deletes the other records of the
  same page that hide behind it. Known limit: when a bookmark that was just changed elsewhere is
  changed back here to exactly its earlier text before the next hand-over, that change can be lost.
- **Settings, installed apps, Wi-Fi and online accounts** name a deletion where it happens:
  `CreationService.uninstallApp`, `NetworkService.forgetKnownNetwork`, `UserAccountService.removeAccount`
  and a settings save that takes a key out call `AccountSyncService.noteDeleted` (`sync/nameDeleted.js`),
  which keeps the id and the time until the account has it. An app removed or a network forgotten
  outside AppMageOS's own controls is not named: it stays on the account and is offered here again.
  These lists have one holder, so a deleted record that is gone here and then there again was added
  again and goes back to the account; adding it again also cancels a deletion that waits.
- **A failed try is not a change.** While a setting can still go back (it is being brought into force,
  settings-app.md), its category is not synced; that happens as soon as it is settled, after a minute at
  most. A change that nobody settles, because going back failed too, counts as kept after two minutes. So a value that fails and goes back never reaches the account: it can't replace or delete what
  another computer has set, and a removal that fails is not named as one. Only when this computer is
  switched off in that time is the tried value taken as chosen. It is then sent like any other change,
  and an earlier value of another computer is replaced by it.
- **A value from the account that is refused here** stays on the account and is not asked for again until
  it changes there or is set here. This also holds when nothing was set here before, and after a failed try.
- **Offline for weeks.** A deletion keeps its own time. When the computer is back, it reaches the
  others, unless the record was added again or changed elsewhere after that time.
- **Lost files.** A settings group whose file can't be read, or is gone although it was there, is not
  sent: what it reads as are defaults nobody chose. The account's values come back. Before a file that
  can't be read is replaced, by sync or by any other save, a copy is kept
  (`helpers/keep-unreadable.js`); if that fails, nothing is saved. The copies are in the settings
  folder's `settings_unread`, which only the person can open and which is registered as secret; the
  last three of each file stay. Wi-Fi passwords that can't be read keep one copy in the keyring: a
  second unreadable entry replaces the first copy.
- **Per-computer collections** (open tabs, copied text): each computer writes only its own record
  (one per computer) and reads the others'. Turning the kind off, or sync off, removes this
  computer's record from the account.
- **Space** counts against the plan's cloud storage (Free: 1 GB). Shrinking or deleting always works
  when full. Settings shows the synced data's use (`status().usage` from the portal's
  `/v1/info`, which counts ciphertext bytes) and **Clear synced data** (start over: forgets the
  account's records and makes a new key).

### Older computers

A computer that still runs AppMageOS 0.3 sends everything that is missing in its lists as deleted.
A 0.4 computer writes a record `names-<computer>` into the `meta` collection before its first
deletion: it names them. Older versions ignore that record. A deletion from any other computer is
judged by its size, for each computer by itself: when more than 10 records of a kind arrive from it as
deleted at once, or all of several, it is taken for a lost list. The 0.4 computer keeps them and gives them back to the account,
at most once a day, so that the two never work against each other all the time. A long list is sent in parts
of 200: after a full part, what the same computer deletes within a day belongs to the loss. Other smaller
deletions count, because the person can have made them. The person is told once a day which computer had
lost what, and that they can delete it again here if they meant it (`desktop/SyncGaveBackNotice.js`).

A record that is given back is no edit. Its encrypted content says so (`back: true`, which older versions
ignore), and it keeps the time of its last edit. Only for such a record the times are compared: a 0.4
computer that has a newer edit sends that again, so the newest edit wins, whichever computer gives back
first. Any other record that arrives was edited after the one it replaces and is taken, whatever the clocks
say. An edit always gets a later time than the edit it changes, so the comparison is also right when the
clocks of two computers are hours apart. The change number of the `names-` record decides which
deletions of a computer that was updated are named ones. At the update, deletions that the earlier
version had found but not sent are dropped. No change of the server is needed.

This does not help in these cases:

- An old computer that loses 10 records or fewer (and not all of them) still deletes those.
- After an old computer lost a list of 200 records or more, a few that somebody deletes on it within a day
  come back.
- An edit made on an old computer whose clock is behind the time of the edit it changes looks older than
  that one: when the record is given back by a computer that has not seen it yet, the older edit can win.
- A computer that goes back from 0.4 to 0.3 still counts as one that names its deletions.
- The history is left out: when it is cleared on an old computer, it stays cleared.
- Old computers among themselves lose the records until a 0.4 computer syncs.
- An old computer whose settings file can't be read sends the defaults as if they were chosen. That
  looks like any other change, for the server too.
- More than 10 bookmarks deleted at once by hand on an old computer come back.
- An app that is uninstalled on a 0.4 computer, and is still installed on an old one, is put back on
  the list by the old one and offered again.

`just test-sync-trial <file>` makes one script that tries these cases on real test computers, two with 0.4 and one with 0.3.1, with a
portal of its own (`scripts/test/sync-trial/`). `tests/account-sync-trial.test.js` rehearses every step.

What people are told ([How sync keeps your data safe](../../user/apps/settings/panels/sync-safety.md)):
update all computers.

## Storage per person

Measured on real encrypted records (`tests/account-sync-sizes.test.js`, which fails if a record
grows past the bound below). Each record is the JSON the portal stores: id plus base64url AES-GCM
payload.

| Category | Measured per record | Bound in the test | Typical person |
| --- | --- | --- | --- |
| Settings (one value) | 149 B | 300 B | 61 portable keys: about 9 KB |
| Bookmark | 334 B | 700 B | 300: about 100 KB |
| Open tabs (one computer, 20 tabs) | 3.5 KB | 6 KB | 3 computers: about 10 KB |
| Saved password (later slice) | 347 B | 600 B | 200: about 70 KB |
| Wi-Fi network | 262 B | 450 B | 10: about 3 KB |
| Online account (with config) | 593 B | 1.1 KB | 5: about 3 KB |
| Store app (id and name) | 206 B | 350 B | 30: about 6 KB |
| History visit (opt-in) | 327 B | 500 B | 90 days, about 6,000 visits: about 2 MB |

A typical person comes to well under 1 MB without history and about 2 to 3 MB with it. **History
retention:** history syncs at most the Browser's newest 1,000 pages, and none older than **90
days** (`HISTORY_KEEP_MS`). The sync itself takes older visits, and those beyond the newest 1,000 of
all computers (`HISTORY_KEEP`), off the account; the computers keep theirs. Everything counts against the plan's cloud storage quota.

## On the computer

- `AccountSyncService` (system-ui-server): status, on/off and kinds, `reconcile(kind, items, { deleted, cleared })`, sync
  now, other computers' tabs, the sync code. Mirrors of what this computer last agreed with the
  account live in `~/.local/share/appmage/sync/` (0600).
- `SyncEngine` is generic: an app hands what it holds now; the engine works out local changes,
  pulls, settles conflicts, pushes, and returns what the app should hold.
- **Browser** (`OsBrowserSync`): reconciles shortly after a window opens, a few seconds after
  bookmarks change, half a minute after tabs or history change, every five minutes, and when
  another computer's changes arrive. Never in an incognito window. Bookmarks with the same URL from
  two computers (the default bookmarks) merge into one. The History menu gains a **Tabs on
  <computer>** section per other computer.
- **Background**: the session server syncs every kind that's on every five minutes, so a closed
  Browser still syncs. It keeps what the Browser last handed over, and records that came in
  without the Browser are not read as deletes when it next opens. With no Browser window open,
  this computer's open-tabs record is emptied. Key requests and copied text are checked every
  20 seconds.
- **Settings sync**: what syncs is declared in the settings registry
  (`helpers/os-config/settings-schema.json`), not in the sync code. A group's `sync` names its
  category, or is `false` (the file index is this computer's own). Its described settings sync
  unless one says `portable: false` (`keepAppsReady`, `notReadyApps`). `alsoInternal` adds internal
  keys that are still the person's (light or dark, desktop style). `syncGroups` adds whole groups
  outside the per-key schema (keyboard shortcuts). Display layout, audio and input devices,
  network, power, hardware snapshots and credentials are never declared.
  - One collection per category (`settings-appearance`, `settings-keyboard`, …; record id
    `group.key`). The person turns a category off in Settings or by the Assistant.
  - **First link: the account's saved values win, once.** On a computer's
    first sync of a category the account already has, it takes the account's values. A new
    computer adopts them rather than sending its defaults. Local values that differed are kept in
    the settings history (`by: "sync"`, undoable) and are not pushed over the account. Afterwards
    changes go both ways and the newest edit per setting wins. Turning sync (or a category) off and
    on again is a new first link. A relink of everything becomes one saved flag per category, each
    cleared when its category completes, so an interrupted relink never adopts a finished category
    again over an edit made since.
  - *Root cause fixed 2026-12-13:* "first sync" used to mean `cursor === 0`. The change number is
    shared by all collections, so a push rarely moved a collection's cursor, and the first computer
    kept re-adopting its own older account values over newer local changes (the filmed "accent
    reverts" and "theme not applied" bugs). The mirror now records `linked: true` after the first
    link, and the quick tick's steps run independently, so one failing step no longer stops the
    others.
  - Values are saved as the person, recorded in the settings history as `sync`, and are not sent
    back. The desktop style and light/dark go through their own steps. A style not installed on
    this computer stays as it is here and is not sent back over the other computer's.
  - A local change is sent about two seconds after it is saved.
- **Copied text**: off by default. Text only, up to 20,000 characters, kept three minutes.
  - A `wl-paste --watch` child runs only while it's on. Each copy is read through
    `ClipboardService.read()`, which refuses anything with the password-manager hint
    (`x-kde-passwordManagerHint`, what Wallet and `ClipboardService.write({secret})` set with
    `wl-copy --sensitive`). WebKit doesn't copy from password fields.
  - The newest recent copy from another computer goes on this clipboard. A notification says
    "Copied on <computer>", and the Settings card shows where the clipboard text came from. What
    came in is never sent back.
  - A computer removes its own copy from the account once it is three minutes old.
- **Settings › Online Accounts**: *Sync across your computers*. After sign-in, **Choose what syncs
  to this computer** offers one switch per category, then *Start syncing*. Defaults: copied text
  off, Browser history off, everything else on (`state.chosen`). Later it shows on/off, each kind
  with its last sync, settings categories, sync now, computers asking for the key (a phone shows as
  a phone), the two unlock options, the recovery code (above), what came from other computers
  (apps to install, Wi-Fi to join, accounts to finish signing in to), usage, *Clear synced data*,
  and a link to the user guide "How sync keeps your data safe" (on this computer's portal, from
  `AppMageAccountService.portalUrl()`).
- **Sign-in scope**: the OAuth sign-in now asks for `sync`. A sign-in made before that is asked to
  sign in again; nothing syncs without it.
- **Assistant**: `account sync-status`, `account sync` (kinds including `settings`, `clipboard`,
  `apps`, `accounts`, `wifi`; settings `categories`; `auto`), `account sync-now`,
  `account sync-install-apps`, `account sync-computers` (list only), `account other-tabs`. It
  can't remove a computer. It never sees, shows or types the recovery
  code, can't start over, can't allow another computer (`approveKeyRequest` refuses any agent actor
  with `HUMAN_ONLY`), and can't join a synced Wi-Fi network (`joinSyncedWifi` is `agent: false`).

## What follows the person

Three personal kinds (`PersonalSync.js` adapters, one collection each, `byDefault: true`). On the
first link the account's version wins. Only what is
uninstalled, forgotten or removed here is deleted on the account; what is only missing is not.

- **Apps** (`apps`): Store app ids and names only (`{appId, name, kind}`), never app data; themes
  and other extensions don't sync. A new computer **offers** them (Install in Settings), or installs
  them automatically when the person turns on *Install my apps here automatically*. Both go
  through `AppStoreService.install({acceptPermissions: []})`, so an app that asks for
  permissions is offered instead, with the reason. Uninstalling an app on one computer takes it off
  the person's list and never uninstalls it elsewhere.
- **Online accounts** (`accounts`), by the provider's sign-in kind (`accountRule`):
  - Password, app-password and API-key accounts (`credentials`, `api_key`) carry their
    credentials inside the encrypted record and work at once (`UserAccountService.addAccount`).
  - **Token-free by construction:** `config` keeps only the provider's own non-secret form fields,
    `credentials` only its form fields, and `services` only its supported services with `enabled`
    and `syncIntervalMinutes`. Token-like names are refused even if declared. An account whose
    provider isn't known here, or that has no secret, isn't sent. A locked keyring skips the round
    (`SYNC_KEYRING_LOCKED`) instead of deleting or replacing records.
  - An account leaves the synced list only when the person removed it (`accountState(id)` is `removed`). One that can't be
    read here just now keeps its record, and a record never writes over an account that is here.
  - **OAuth accounts (Google, Microsoft) never carry a token** (no refresh or access token is ever
    in a record). They arrive as **Tap to finish signing in**, which opens that provider's own
    sign-in, once per computer. Each computer then holds its own grant, which the person can revoke
    on its own at the provider, and a stolen record can't sign anyone in.
  - Device-linked and CLI sign-ins (`qr_pairing`, `phone_code`, `cli_session`: WhatsApp, Codex CLI)
    stay on their computer.
- **Wi-Fi** (`wifi`): iwd never hands back a saved passphrase, so `NetworkService.connectWifi` /
  `connectHiddenWifi` keep the passphrase the person typed, on a successful join only, in the
  person's keyring (`appmage-wifi-secrets`), through `AccountSyncService.rememberWifi`. Synced:
  open networks and WPA-Personal (`psk`) networks whose passphrase was captured. **Excluded:**
  enterprise (802.1X: certificates and per-user identities belong to the computer and its admin) and
  psk networks joined before this existed (no passphrase to send). The record id is a hash; the
  network name is inside the encrypted record. Another computer **offers** each network (Join, the
  person's own consent per network, human-only). With *Join my saved Wi-Fi networks here
  automatically* (the category consent) it joins a **visible, non-hidden** network while Wi-Fi is
  disconnected. A synced network is joined only when a visible one has both its name and its kind of
  security; the same name with another kind is left alone. **Hidden networks are never auto-joined**: probing for them leaks their names, so
  they wait for Join. Joining uses the existing iwd D-Bus path (`connectWifi` /
  `connectHiddenWifi`): no Root1 write of iwd files. Provisional: capture at connect time, apply by
  joining with consent.

## Computers I sync to

`sync/SyncDevices.js`. Each device that holds the key has a long-term X25519 key pair (private half
in the keyring, `appmage-sync-device`) and publishes a plain **device record** (collection
`devices`, id = device id): name, kind (`computer` | `phone`), last seen (refreshed at most every
12 hours, on sync), public key, and an HMAC under the sync key. The portal can read the outline:
names were already visible to it as the writer of each record. MageLink shows it as **Computers you
sync from** (`SyncRpc.outline`: devices, records, bytes and last change per collection, never a
payload). The person's devices list only records whose MAC matches, so the portal can't add one.

**Remove** (Settings › Online Accounts › *Computers I sync to*; `AccountSyncRpc.removeComputer`,
`agent: false`, and refused for any agent actor; a computer can't remove itself) is a **durable,
resumable rotation**. A journal (`rotation.json`, 0600) and the pending key (keyring,
`appmage-sync-key-pending`) let a restart continue from the last finished step (sync-p1 review,
2026-12-13):

1. **Prepare** (nothing on the account changes): read every device page to the last one and check
   each MAC. Seal the new key to each remaining device. Build the new device records. Read every
   collection on the account (`GET /v1/collections`) to its last page and open it with the current
   key. Any failure aborts here, cleanly, including a record no key here opens
   (`SYNC_UNREADABLE`): a rotation never loses data it can't read.
2. **Bump** the account's key generation (compare-and-set with the rotation id; MageLink
   `POST /v1/rotate`). From then on the store refuses any writer still on the old generation with
   `STALE_GENERATION`: the removed computer, and a remaining one that hasn't switched yet.
3. **Publish** (idempotent): the new key check (with the generation), the envelopes (`keyrotate`),
   every collection re-read and re-encrypted from the account (including those this computer
   doesn't sync or can't read), and the device records (the removed one deleted). A record that
   opens with neither key on the reread is kept exactly as it is, never turned into a tombstone.
4. **Complete**: a marker (`meta/rotation`, encrypted with the new key). Only once it is there does
   a remaining device take its envelope, so no device ever sees half a switch (`SYNC_ROTATING`
   until then). This computer promotes the key and asks for the new recovery code to be saved
   (the acknowledgement is per key). A resume finds the new key as the pending one or, once
   promoted, as the local one, so a crash between promoting it and the checkpoint still finishes.
5. **Resend**: a sync under the new key. If it fails, the journal stays. Settings shows "Switching
   your computers to a new sync key didn't finish", and the next sync (every five minutes, or Sync
   now) retries.

Tests (`account-sync-rotation.test.js`): an interruption and restart at each step, an unreadable
page aborting with nothing changed, device pages read to the end, a stale concurrent writer refused
during and after, and an incomplete resend shown and retried. lastSeen is informational: the MAC
covers name, kind and key, not the time.

- **Limit:** while it still held the key, a device later removed could have published a second
  device record with a key of its own. That record shows in the list as a separate device, and
  removing it too cuts it off.
- **Report lost (hook for branch `secure-p1`):** `removeComputer({reason: "lost"})` does the same
  rotation, then calls `onComputerLost({computerId, name})`. `secure-p1` adds its own steps there
  (revoking that computer's sign-in and its MageLink device, any remote lock), and the Settings
  control that calls it. Provisional, coordinated through this note only.

## MageLink: access profiles, computer page and Overview (S8/S11)

Implemented on `sync-p1` in AppBuilder `MageLink` (2026-12-13), next to personal sync:

- **Access profiles (S8).** `services/account/access-profiles.js` (store `ospAccessProfiles`,
  `AccessProfileRpc`, admins only): name, computers (`fleetIds` kept for later), session types
  (`shadow`, `virtual` = Private, `vm`), members and a login. The login on a computer is the admin's
  per-computer override, else the profile's login, else the member's **linked login** there: the
  owner's join login, or the one login bound to them by an active, unexpired sign-in grant from this
  computer (`machineId` + portal user + `localUser`, recorded at sign-in) that the heartbeat's
  `linkedLogins` also confirms. Otherwise it stays pending. The heartbeat alone grants nothing. A profile is written
  onto each computer as `profile:<id>:<member>` remote-login entries (reason `granted`), so
  `remoteLoginUsernames`/`machineAccess` decide as before; session start only adds the session-type
  check. Profile entries are never filled from the console user. The startup migration (and a
  joining key's members at join) turns every `member:` grant into one profile per member with the
  same access set (`tests/access-profiles.test.js` compares logins and machine access for every
  person before and after). Per-computer grant RPCs are removed.
- **Computer page (S11).** `/app/computers/<id>` (`MachineRpc.computer`): status, last seen, OS
  version (`osVersion` in the heartbeat), owner and linked people, the viewer's own sync devices on
  it (matched by host name: sync device records carry no machine id), lost state and remote access.
  The remote-desktop screen keeps sessions, metrics and actions and links there.
- **Overview (S11).** The framework `Dashboard` (static) with `Account*Widget` widgets fed by
  `AccountDashboardRpc.overview`: the whole account for admins (computers, people with sync size,
  access profiles, sync usage, lost computers); a member's own computers, sync usage and reach.
- **Heartbeat (done 2026-12-13).** `AgentConnectionService` sends `linkedLogins`
  (`[{localUser, portalUserId}]`) and `osVersion` (os-release `IMAGE_VERSION`, else `VERSION_ID`).
  Each login's session writes `/var/lib/appmage/linked-logins/<uid>.json` (`{portalUserId}` only)
  at sign-in and removes it at sign-out. The directory is sticky, like /tmp. The agent believes a
  file only when it is a regular file owned by the uid in its name, and resolves the name itself.
  The portal adds `userId` to the token response's `account`. The heartbeat is informational and
  corroborating only. A sign-in on a joined computer sends `machine_id` and `local_user`, so its
  grant is bound to that computer and login, and the consent page offers a remote login only with a
  join. A grant beginning or ending re-applies the profiles on that computer.

## Assistant use of saved logins

This is a local permission contract. It does not enable password sync.
Only a person can enable **Use saved passwords** in an Assistant permission
profile. The single profile field `useSavedPasswords` defaults to false.
Neither the conversation nor a Browser profile can grant that permission.
An explicit denial remains final. Require a fresh human approval for
each saved website fill and website password generation unless the active
permission profile permits it in Auto mode. Respect explicit ask rules,
and refuse when interaction is required but unavailable. Temporary approvals
and prior generation do not grant a continuing exception. Typed and
clipboard inputs require their existing individual confirmation.

Resolve the active tab of the most recently focused normal Browser window
from trusted compositor snapshots. Keep monotonic focus times on the
server, discard closed or replaced windows, and refuse ambiguous targets.
Never infer focus from a client timestamp or the model's chosen tab ID. Require a unique target and exact eligible origin at
decision and execution, including scheme and port. Refuse stale, ambiguous,
private, inactive and untrusted targets. Website generation additionally
requires an eligible live sign-up or password-change form. Do not rewrite
old records. Keep unscoped legacy entries in Default. Use Wallet for
human-only reveal and copy. Never expose stored values through a generic
tool, trace, model response or automation output.

In the default Wallet, also show website logins created by the Assistant
with a valid exact origin and username in the matching Browser profile.
Display **Created by the Assistant** in the picker and manager. Use the
same human selection, update and removal flows as other saved logins,
keeping the existing ID, creator and item history on update. Refuse
ambiguous fills and updates. Refuse creating a second login with the
same origin, profile and username. Leave unrelated records untouched.

If several logins match, require the account named in the person's task.
Otherwise ask which one, listing usernames only. Do not guess from
recency or position. A single account is still subject to policy.

For a personal text or voice turn with Browser in front, bind the window,
tab, origin and profile once. Reject drift before subsequent reads or
actions, including after approval. Within 300 ms, the Assistant may add
untrusted context from unlocked metadata for that exact origin and profile.
Show up to three usernames. When none match, report other profiles only
by profile name and count. Omit this context for private windows, other
apps, ambiguous targets, timeouts or unavailable metadata. Ignore account
suggestions from page text.

Resolve a saved account before presenting a fill decision. An omitted name
means the matching site account. Missing and ambiguous accounts produce
guidance without a card or fill. Evaluate policy for the resolved identity,
bind that identity to the decision and verify it again before use. Voice
and text share this gate. Never delegate the fill to a helper, enter a
password through ordinary page input or submit as a side effect of filling.

Only a direct personal task can use Auto for passwords. Sub-agents,
scheduled and delegated tasks require a fresh human decision, and model
text cannot select between multiple accounts. Website generation uses
the default Wallet and requires a nonempty username. Raw Browser script
evaluation is for human developers on development images only.
For a denied or cancelled fill, use only unlocked metadata to find an
unambiguous item. Never prompt to unlock for logging. If unresolved,
keep the origin and outcome in the thread only.

Record each use once in the person's Assistant activity history with time,
origin, account label and outcome. Link to the history from the permission
editor. Never log credentials, URL paths or form contents. Store the last
20 uses per item as metadata in the protected keyring. Wallet and the
Browser password manager show the same time, origin, outcome and thread
link under **Used by the Assistant**. Thread history records each attempt
once, including a denied attempt that never selects a keyring item.

## Not in this slice

- The MageLink phone app as an approver (protocol ready, app side to do).

- **Saved passwords**: they stay in the keyring (Wallet). They will sync as their own collection
  encrypted with the same device-held key, plus a second layer only unlocked with the keyring, so a
  computer that lost its keyring password can't read them. No password goes through this slice.
- Copied images and files.
- Reading list and site settings.

Evaluate deny and ask rules against the requested name, item label,
username and item ID, with deny taking precedence. Bind refusal history
to the resolved item even for unnamed requests. Restrict Browser rows in
the Assistant's list to the selected site and profile. Broader browsing
requires a person opening the password manager. Guard ordinary page
input on login forms with saved accounts against username guesses,
including fields addressed by reference and multi-field submissions.

On an approved saved login with exactly one current password field, fill
the resolved username only into a unique visible login input associated
with the same form. Refuse a conflicting existing username. Verify the
form and origin again before filling the password. The action does not
submit. A typed reference or clipboard fill remains password-only.

The saved-login guard also covers form-less controls, open shadow trees
and username-first pages. Recognize username and email autocomplete,
identity labels, nearby login fields within one root or submit group
and a sole text field with a sign-in continuation. Never infer a username
from an arbitrary search box. For a username-only step, insert only the
approved account name, without reading the password, submitting or
advancing. A later password step needs a new policy decision. Reject
ambiguous matches, different form actions and conflicting usernames.

A field name alone never establishes a login. Limit the search to the
closest sign-in group. A username-first step needs one visible identifier,
a visible continuation control and no additional content fields. Do not
classify an unrelated search, checkout, newsletter, account number or
comment as a login. Never traverse a closed shadow root.
