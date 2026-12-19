---
title: Unified Contacts Subsystem & Aggregation Architecture
description: Complete architecture, Android-style Raw Contact aggregation model, SQLite schema, FTS5 search, one-way provider sync, channel routing, and UX specifications for AppMageOS Unified Contacts.
guide: architecture
version: 1.0.0
last_updated: 2026-10-14
maturity: preview
---

# Unified Contacts Subsystem & Aggregation Architecture

## 1. Executive Summary & Core Design Decision

AppMageOS Contacts is an **OS-level unified people database and identity authority**, not merely an address-book application.

A person in AppMageOS can exist simultaneously across multiple sources:
- **Google Contacts**
- **Microsoft / Outlook Contacts**
- **Nextcloud / CardDAV**
- **Local AppMageOS Contacts**
- **WhatsApp**
- **Telegram**
- **Signal**
- **Microsoft Teams & Google Chat identities**
- **SIP / Telephone systems**
- **Imported vCard / CSV files**

The user sees **one person**, while AppMageOS preserves every source record underneath without data loss.

```text
Google Contacts ───────┐
Microsoft Contacts ────┤
Nextcloud / CardDAV ───┤
AppMageOS Local ───────┼──> Raw Contacts ──> Aggregation Engine ──> Unified Aggregate Person
WhatsApp ──────────────┤
Telegram ──────────────┤
Signal ────────────────┘
```

This adheres to the proven **Android Contacts aggregation model** (Account → Raw Contacts → Data Items → Aggregate Contact) adapted for a desktop operating system.

---

## 2. Synchronization Model: One-Way Provider Sync (Provider → Local)

In **v1**, AppMageOS implements **strict one-way synchronization (Provider → Local)**:
- Remote contact providers (Google, Microsoft, CardDAV) are authoritative for their own records.
- Local edits, annotations, notes, and overrides write exclusively to the **AppMageOS Local Raw Contact** layer.
- Upstream cloud providers are **never silently modified or deleted**.

```text
Google ─────┐
Microsoft ──┤
CardDAV ────┼──> Local Contacts SQLite DB
Nextcloud ──┘
                   ▲
Local edits ───────┘ (Writes ONLY to AppMageOS Local Raw Contact)
```

### Benefits of One-Way Sync in v1:
1. Eliminates destructive bidirectional sync bugs and merge conflicts.
2. Prevents accidental remote deletion.
3. Does not require dangerous full-write OAuth scopes (`Contacts.ReadWrite` vs `Contacts.Read`).
4. Avoids cloud provider rate limits and complex offline write reconciliation.

---

## 3. Account Authority Boundary

The central **Online Accounts Subsystem** (`UserAccountService`) remains responsible for:
- Account lifecycle (add, pause, resume, remove).
- OAuth2 token refresh and PKCE flows.
- Storing credentials securely in the OS Keyring.

`UnifiedContactsService` communicates with `UserAccountService` to discover active accounts and provider tokens, but **credentials and tokens never enter `contacts.db` or the Contacts UI**.

```text
┌────────────────────────────────────────────────────────────────────────┐
│               UserAccountService (Accounts Authority)                  │
│                     │                                                  │
│                     │ account capabilities & auth tokens               │
│                     ▼                                                  │
│          UnifiedContactsService (Contacts Authority)                   │
│                     │                                                  │
│      ┌──────────────┼──────────────┬──────────────┐                    │
│      ▼              ▼              ▼              ▼                    │
│ Google Provider  MS Graph       CardDAV      Local Provider            │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Persistent Storage Architecture

- **Canonical Path**: `~/.local/share/appmage/contacts/`
- **Files**:
  - `contacts.db` (SQLite with WAL mode, foreign keys enabled)
  - `blobs/photos/` (Full-resolution avatar photos)
  - `blobs/thumbnails/` (Optimized cached avatar thumbnails)
- **Permissions**: Directory `0700`, database file `0600`.

---

## 5. Relational Schema & Tables

### 5.1 `contact_sources`
Represents an address-book source (e.g. Google Personal, Microsoft Outlook, Local).
```sql
CREATE TABLE contact_sources (
    id TEXT PRIMARY KEY,
    account_id TEXT,
    provider_type TEXT NOT NULL, -- 'local', 'google', 'microsoft', 'carddav', 'import'
    provider_source_id TEXT,
    display_name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    paused INTEGER NOT NULL DEFAULT 0,
    capabilities_json TEXT,
    sync_status TEXT NOT NULL DEFAULT 'never', -- 'never', 'syncing', 'healthy', 'offline', 'auth_required', 'error'
    stable_sync_cursor TEXT,
    last_sync_at TEXT,
    last_success_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
```

### 5.2 `raw_contacts`
One provider's representation of one person.
```sql
CREATE TABLE raw_contacts (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL REFERENCES contact_sources(id) ON DELETE CASCADE,
    provider_contact_id TEXT NOT NULL,
    provider_etag TEXT,
    provider_updated_at TEXT,
    sync_generation INTEGER DEFAULT 0,
    payload_hash TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(source_id, provider_contact_id)
);
```

### 5.3 `contact_data`
Individual typed attributes belonging to a raw contact.
```sql
CREATE TABLE contact_data (
    id TEXT PRIMARY KEY,
    raw_contact_id TEXT NOT NULL REFERENCES raw_contacts(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, -- 'name', 'phone', 'email', 'organization', 'job_title', 'department', 'postal_address', 'birthday', 'note', 'photo', 'sip_address', 'im_identity'
    label TEXT,         -- 'mobile', 'home', 'work', 'other'
    value_text TEXT NOT NULL,
    value_normalized TEXT, -- E.164 for phones, trimmed lowercase for emails
    value_json TEXT,
    is_primary INTEGER NOT NULL DEFAULT 0,
    ordinal INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX idx_contact_data_normalized ON contact_data(kind, value_normalized);
```

### 5.4 `contacts` (Aggregate Contacts)
The unified entity visible to users, desktop widgets, and OS applications.
```sql
CREATE TABLE contacts (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    sort_name TEXT NOT NULL,
    photo_blob_id TEXT,
    starred INTEGER NOT NULL DEFAULT 0,
    favorite_rank INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active', -- 'active', 'orphaned'
    last_interaction_at TEXT,
    interaction_count INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
```

### 5.5 `contact_members` & `aggregation_rules`
Maps which raw contacts belong to which unified contact, and stores manual merge/separate overrides.
```sql
CREATE TABLE contact_members (
    contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    raw_contact_id TEXT NOT NULL REFERENCES raw_contacts(id) ON DELETE CASCADE,
    link_type TEXT NOT NULL DEFAULT 'automatic', -- 'automatic', 'manual'
    confidence REAL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(contact_id, raw_contact_id)
);

CREATE TABLE aggregation_rules (
    raw_contact_a TEXT NOT NULL,
    raw_contact_b TEXT NOT NULL,
    rule TEXT NOT NULL, -- 'force_link', 'force_separate'
    created_at TEXT NOT NULL,
    PRIMARY KEY(raw_contact_a, raw_contact_b)
);

CREATE TABLE contact_redirects (
    old_contact_id TEXT PRIMARY KEY,
    new_contact_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);
```

### 5.6 `contact_lists` & `contact_list_members`
User-defined custom lists (e.g. Family, VIPs, Customers, AppMage Team).
```sql
CREATE TABLE contact_lists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT 'bi bi-tag-fill',
    color TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE contact_list_members (
    list_id TEXT NOT NULL REFERENCES contact_lists(id) ON DELETE CASCADE,
    contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY(list_id, contact_id)
);
```

---

## 6. Aggregation Engine Rules

1. **Automatic Evidence Criteria**:
   - **Strong Match**: Exact normalized telephone number (E.164) OR exact normalized email.
   - **Supporting Evidence**: Matching name + organization increases confidence score.
   - **Safety Boundary**: Name + Organization alone NEVER automatically triggers a merge.
2. **Manual Overrides**:
   - Users can manually merge two contacts or separate an automatic merge.
   - Overrides are saved in `aggregation_rules` and survive provider re-syncs.
3. **Field Priority Resolution**:
   - Display name: Explicit local override > Local raw contact > Google/Microsoft primary name.
   - Phone numbers & Emails: Union of all unique normalized values across linked raw contacts with provider source tags.

---

## 7. Reachability & Routes Resolution

`UnifiedContactsService.getRoutes(contactId)` inspects linked raw contacts and active provider accounts to determine available communication channels:
- **Phone Call**: Cellular modem / PBX SIP extension.
- **SMS / Cellular**: Native telephony modem.
- **Email**: Default mail account sending to contact's emails.
- **WhatsApp**: Direct chat route if contact has a phone number and WhatsApp bridge is configured.
- **Telegram / Signal**: Direct chat route if username / phone is linked.
- **Video Call**: Google Meet / Teams / SIP video.

---

## 8. Frontend UX & Quick Contact Card

1. **Main Contacts App (`apps/contacts/src/client/components/OsContactsApp.js`)**:
   - The registered `OsContactsApp` extends `OsAppShellBase`; `/contacts` is
     mounted through the owning package's `src/client/contacts-layout.js`.
     Supporting panes and dialogs are siblings under that app's `components/`.
   - The unused parallel `src/client/apps/contacts/ContactsApp.js` implementation
     was removed after repository reference checks. It was not the registered
     entrypoint. The app specification now owns the consolidated package; no duplicate app.
   - 3-column layout: Navigation lists/sources sidebar, contacts list with live search, and detail inspector with action header (`[Call]`, `[Message]`, `[Email]`, `[Video]`).
   - Source provenance inspector showing exactly which cloud account provided each field.
   - Quick local editing and creation.
2. **Reusable `QuickContactCard`**:
   - The compact popup component is retained in the Contacts package. Wider
     embedding is a design use case; the migration audit found no current imports.

---

## 9. Performance and Isolation Contract

Contacts must migrate its remaining synchronous SQLite cache/flush path onto the shared database-worker abstraction. Until that migration is complete, UI queries use bounded pages and `countOnly` paths, and opening Contacts must not initiate provider synchronization.

- Contacts SQLite queries, bulk snapshot ingestion, aggregation, and FTS updates
  must not run synchronously on the user-session-server event loop.
- Provider snapshots use incremental upserts and generation-based deletion;
  never delete and rebuild every contact/data/member/FTS table for one changed
  photo, favorite, or account event.
- Opening Contacts reads a bounded page and cached counts. It does not trigger a
  provider sync, full-dataset sort, or database rewrite.
- Provider photos use bounded download concurrency and batched database updates.
- Removing a local source cannot mutate or delete remote provider contacts.

## 11. Component-owned agent contract

Status: representative host and installed checks pass. Exhaustive application qualification remains pending; the installed script does not cover every provider/account/communication workflow.

```text
Component command/state fields -> shared ApplicationContract -> ContactsModel -> ContactsStateStore -> ContactsRpc
```

- **One executor.** `OsContactsApp` declares plain-JS helpers mounted by ComponentBase and injects `store.execute` / `store.run`. Sidebar, list, detail, editor, merge and list dialogs call `contacts.*` commands; the menu uses `commandId` items. `store.run` is the fire-and-forget form for DOM events (failures are logged and recorded in `state.error`), `store.execute` rethrows for forms that display the error. ContactsFeature and ContactsCommandRegistry are removed, not compatibility adapters.
- **Child composition.** The list pane extends ComponentBase and mounts through
  `initializeChild`. Its bounded `contacts.list-view.state` belongs to its own
  component incarnation. Root and child state/event readers require their exact
  component scope; unscoped overlapping capabilities are ambiguous, not newest-selected.
- **Independent verification.** Mutations are confirmed by `ContactsRpc.getContact` / `listContacts` / `listLists` readback by stable aggregate id, never by the optimistic cache. Search and filter compare the list total with an independent `countOnly` RPC.
- **Bounded privacy.** `contacts.state` has no names, numbers or notes. `contacts.list` returns at most 50 minimal rows; `contacts.contact.read` returns bounded detail on explicit request only.
- **Honest sync.** `contacts.sync.now` re-reads the local aggregate and reports `remoteFreshnessProven: false`. `UnifiedContactsService.syncAllSources` returns actual per-source outcomes, including throttling/coalescing and failures; the RPC preserves that result. A caller must not equate local readback or throttled work with remote freshness.
- **Refresh status.** `lastRefresh {at, ok, error}` replaces the previous behavior where a failing `listContacts` looked like an empty book.
- **Lifecycle.** `store.dispose()` releases `contacts-changed` / `accounts-changed` listeners and the search timer; the window removes its keyboard and `app:open-tab` handlers; the list pane registers one document click handler for its lifetime (it used to add two per render).
- **Security fixes.** Every contact field is escaped before `innerHTML` (`src/client/escape.js` in the Contacts package), image sources are allow-listed, and a static test fails on any unescaped data interpolation.

Package identity/layout/docs/tests are app-owned under the app specification. Shared
UnifiedContactsService/storage/ContactsRpc remain in the OS runtime because other
apps consume them. The manifest's `backend.mode: none` means no private Contacts
backend, not that the app never calls RPCs. Generated contracts expose source
provenance and canonical app Markdown; `just test-app org.appmage.Contacts` runs
the 34 app tests. Installed October 14 migration proof covers the synthetic
record/list and real UI workflow; provider/account and release-image gates remain
distinct from this source/package migration.

The reviewed merge correction passes the target first, prevalidates all sources,
preserves the explicit target during aggregation, migrates list membership and
redirects, and awaits storage flush before acknowledgement. Storage transaction
failures propagate instead of being logged as successful persistence. Missing
records are successful null reads; RPC failures are not absence evidence.

Installed checkpoint (2026-10-04): `CONTACTS_LIVE_MERGE=1 just
test-contacts-live default 953` passed owned local create/edit/search/filter,
selection/favorites, list membership, merge, delete and cleanup on controller
`9ae3affa-8b26-4a4d-95b0-32290dca7b09`, generation 1. No remote provider mutation,
call or message was tested. This is representative installed evidence, not
exhaustive app or release-image qualification.


## Merge redirects and human command ordering (APP-005 follow-up)

- **Redirect persistence:** `ContactsStorage.flushToSqlite()` rewrites `contact_redirects` (old id to surviving id) inside the same worker-side transaction as the rest of the flush, skipping self-redirects and empty ids, so a merged-away id keeps resolving to its survivor after a service restart and a failed flush leaves the previously stored set untouched. Covered by `tests/contacts-redirect-persistence.test.js` (fresh-storage reload, removal, no-op flush, rollback on failure); the installed check across a real service restart is not yet done.
- **Human command ordering:** `OsContactsApp.executeCommand` serializes human actions through an ordered promise queue and waits up to 25 s for the contract to become free, instead of failing a click after 3 s while `contacts.sync.now` held it. Real failures are still rethrown to the pane that issued them; a failure does not block the actions queued behind it.

## Per-source synchronization outcomes

`ContactsRpc.syncNow` returns `{success, results:[{sourceId, success, coalesced, throttled, error?}]}`. The Contacts window keeps that list (bounded: 32 sources, 200-character errors) and `contacts.sync.now` now returns it as `syncResults`. If any source failed the command rejects with `SYNC_FAILED`, naming each failing source with its error, after the local sources, lists and contacts have been re-read (a source that did synchronize may have changed the book). When the aggregate carries no error text, the failing source's own `lastError` from `listSources` is used. `coalesced` and `throttled` mean the source did not actually run. Source `syncStatus` is part of the default `contacts.state`; provider error text appears only in the explicit sync result because it can contain account details. Installed integration with a real provider failure remains pending (the test machine has only the local source); `tests/contacts-sync-failure-integration.test.js` drives the real service with synthetic providers.

`UnifiedContactsService.syncAllSources` now copies a bounded (200-character) `error` into each failed source's aggregate entry, taken from the `error` or `message` the source's own sync returned, so the RPC result explains the failure without credentials or logs. `tests/contacts-sync-failure-integration.test.js` drives the real service with synthetic providers and the real window store/domain end to end.

## Installed modal checkpoint (2026-10-04)

`just test-contacts-live default 953` passed local editor creation/editing,
organization and notes read-back through the owning RPC, delete cancellation
and confirmation, and list-modal creation/sidebar deletion. The script refuses
an already-open user window and requires `source_local` before a form save.
Run-named records are tracked or recovered by exact unique names; cleanup and
window/controller removal finish before a passing result is emitted.

The event test now reads from a freshly observed journal sequence rather than
assuming cursor zero survives the bounded event history. All 25 Contacts
contract host tests pass. These results close the modal coverage gap, not the
remaining exhaustive inventory or real-provider qualification gaps.
