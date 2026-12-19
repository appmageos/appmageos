---
title: AppMageOS WhatsApp Bridge — Production Reliability Refactor
description: Production-grade, event-driven, self-healing WhatsApp synchronization architecture for AppMageOS.
guide: architecture
maturity: preview
version: 1.0.0
last_updated: 2026-09-01
---

# AppMageOS WhatsApp Bridge — Production Reliability Refactor

## Goal

Refactor the existing AppMageOS WhatsApp bridge into a production-grade, event-driven, self-healing WhatsApp synchronization service.

This is NOT a rewrite of Unified Chat or Online Accounts.

Preserve the existing architectural responsibilities:

* Online Accounts owns the WhatsApp account/session lifecycle.
* The WhatsApp bridge owns the Baileys connection/protocol interaction.
* Unified Chat owns normalized conversations/messages/attachments.
* Unified Contacts owns cross-provider people/contact aggregation.
* WhatsApp credentials remain user-scoped.
* Multiple WhatsApp accounts must remain correctly isolated.

The refactor must solve the currently confirmed problems:

1. Some conversations/messages are missing.
2. Old history pagination breaks, especially after daemon restart.
3. WhatsApp Business names are wrong or remain placeholders.
4. Normal contact names can remain stale/wrong.
5. LID/PN identities can become inconsistent or duplicated.
6. Profile pictures become stale.
7. Historical pictures/videos/audio/documents are missing.
8. Some valid wrapped WhatsApp messages are silently discarded.
9. Failed/expired media cannot reliably recover.
10. Process restart destroys information needed for later history/media recovery.
11. Message sending must become durably reliable.
12. Idle CPU usage must remain effectively zero.

---

# 1. Fundamental Runtime Model

The bridge shall be:

**event-driven + durable + lifecycle-reconciled**

It must NOT be implemented as a polling synchronizer.

Steady state:

WhatsApp WebSocket
→ Baileys events
→ normalized durable transaction
→ Unified Chat / Contacts
→ UI notification
→ process sleeps

When there is no event or queued work, there must be no periodic database scan, contacts scan, history scan, photo scan, or media scan.

Expected idle behavior:

* WebSocket remains connected.
* Baileys keepalive operates normally.
* no active worker loops
* no repeated SQLite queries
* no periodic full reconciliation
* no timer iterating over contacts/messages
* CPU should normally report approximately 0.0% when WhatsApp is idle.

Literal zero CPU is not required because WebSocket keepalives and runtime bookkeeping exist.

---

# 2. Lifecycle Reconciliation Model

Pure event delivery is insufficient because AppMageOS may be:

* offline
* suspended
* rebooted
* daemon-restarted
* disconnected mid-history-sync

Therefore use:

## Push during normal operation

Baileys events are authoritative incremental inputs.

## Reconciliation only at lifecycle boundaries

Run targeted reconciliation after:

* initial pairing
* successful reconnect after transport loss
* daemon restart
* system resume
* history-sync interruption
* explicit user repair operation

Do NOT repeatedly reconcile while a healthy connection is idle.

After reconciliation completes, all workers terminate/go dormant.

---

# 3. Event Processing

Prefer one central Baileys event processor using:

`sock.ev.process(...)`

where practical, instead of a growing collection of independent asynchronous handlers.

The upstream Baileys example explicitly recommends `ev.process()` for efficiently batching events that occurred together.

The event processor must cover at minimum:

* connection.update

* creds.update

* messaging-history.set

* messaging-history.status

* chats.upsert

* chats.update

* chats.delete

* contacts.upsert

* contacts.update

* lid-mapping.update

* messages.upsert

* messages.update

* messages.delete

* messages.reaction

* messages.media-update

* message-receipt.update where applicable

* groups.upsert

* groups.update

* group-participants.update

Other events may remain unsupported where intentionally outside AppMageOS scope, but unsupported events must be explicitly documented.

---

# 4. Durable Provider Message Envelope

The largest architectural defect is relying upon `_rawMessagesCache` for operations that must survive daemon restart.

Introduce durable provider-message state.

For every persisted WhatsApp message retain enough provider information to reconstruct the Baileys `WAMessage` needed for:

* `getMessage()`
* `fetchMessageHistory()` anchor requests
* media download
* media reupload
* message retry
* edits/reactions where original content is needed
* placeholder recovery

Do NOT keep the only usable copy in RAM.

Preferred design:

existing Chat SQLite DB
→ provider-specific durable envelope/raw protobuf/BufferJSON representation

Associate it with:

* source/account
* conversation
* provider_message_id
* remoteJid
* remoteJidAlt
* participant
* participantAlt
* fromMe
* timestamp
* serialized WAMessage/provider payload

RAM caches may continue to exist for performance, but must be disposable caches only.

Restarting the bridge must not change functional capability.

---

# 5. Implement `getMessage`

Provide Baileys `makeWASocket()` with a durable:

`getMessage(key)`

implementation.

Lookup must be account-scoped and provider-message-scoped.

It should reconstruct and return the stored Baileys message content required by Baileys.

This is required for reliable:

* retry behavior
* placeholder/message resend operations
* poll/update behavior where relevant
* protocol recovery

Do not depend exclusively on the 10k RAM cache.

---

# 6. Canonical WhatsApp Identity Layer

Introduce one explicit canonical identity resolver.

It must understand:

* `@s.whatsapp.net`
* `@lid`
* `@g.us`
* device-qualified JIDs
* `remoteJidAlt`
* `participantAlt`
* addressingMode
* history `lidPnMappings`
* `lid-mapping.update`

Do not assume:

`JID user part == phone number`

for all WhatsApp users.

Persist alias relationships durably:

LID ↔ PN JID ↔ normalized phone number

Use `chat_identity_aliases` or evolve it appropriately.

Every layer must query canonical identity through this resolver rather than implementing separate JID-string logic.

This applies to:

* chat creation
* incoming message sender
* group participants
* contacts
* profile pictures
* WhatsApp Business lookup
* Unified Contacts matching

When a previously unresolved LID becomes mapped to a PN identity, reconcile existing data rather than creating a permanently independent person.

---

# 7. Name Resolution

Create one deterministic WhatsApp display-name resolver rather than multiple inconsistent fallback chains.

Store source attributes independently instead of collapsing everything immediately into one string:

* local AppMageOS contact name
* WhatsApp contact name
* WhatsApp notify/push name
* verified business name
* business profile name
* phone number
* group subject

Suggested final presentation precedence for person chats:

1. explicitly linked AppMageOS/local contact name
2. verified WhatsApp Business name
3. WhatsApp contact/name field
4. push/notify name
5. resolved E.164 phone number
6. generic fallback only when identity truly cannot be resolved

Group:

1. group subject
2. known historical subject
3. generic group fallback

Do not allow `"WhatsApp Business Account"` or a raw number to become permanently sticky merely because it existed before better metadata arrived.

Whenever better identity/name metadata arrives, reconcile affected conversations and contacts.

---

# 8. WhatsApp Business Metadata

Handle business identity explicitly.

Use available fields such as:

* verified business name
* verifiedBizName from messages where present
* contact verifiedName
* business profile information where retrieval is useful and bounded

Do NOT perform repeated background `getBusinessProfile()` polling.

Business-profile lookup should occur:

* when first required
* when identity information is incomplete
* after a relevant provider event
* explicit refresh/repair

Cache result durably.

---

# 9. History Synchronization

Treat history synchronization as a multi-phase incremental stream, not one snapshot.

Persist sync state per WhatsApp account.

Track at least:

* syncType
* chunkOrder
* progress
* isLatest
* messaging-history.status
* explicit completion vs inferred pause/completion
* last successful phase
* interruption status

Process:

* contacts
* chats
* messages
* embedded `chat.messages`
* lidPnMappings

from every received chunk.

Never wipe prior chunks merely because a new chunk arrives.

Do not claim account synchronization complete until relevant history phases have actually reached a completed state.

Expose diagnostic sync status through existing bridge status surfaces.

---

# 10. Historical Pagination

Replace RAM-only pagination.

`fetchMessageHistory()` must use a durable stored WAMessage/key as its anchor.

Store pagination state per conversation:

* oldest provider message
* oldest timestamp
* history request pending
* last requested anchor
* last successful page
* exhausted/beginning-reached if determinable
* retry state

After daemon restart, scrolling upward must continue to work.

Protect against:

* repeated same-page requests
* duplicate ingestion
* concurrent history requests for same conversation
* infinite no-progress pagination

ON_DEMAND history responses must flow through exactly the same normalization/persistence pipeline as normal history.

---

# 11. Message Normalization

Build one recursive WhatsApp content normalizer.

Do not manually unwrap only four wrappers.

Use Baileys normalization helpers where appropriate, then support installed-version wrappers explicitly.

At minimum correctly process:

* ephemeralMessage
* viewOnceMessage
* viewOnceMessageV2
* viewOnceMessageV2Extension
* documentWithCaptionMessage
* edited/protocol replacement content where applicable
* groupMentionedMessage
* interactive/template structures where meaningful
* sticker variants supported by installed Baileys

Unknown content must not silently disappear.

If AppMageOS cannot render an incoming content type:

persist the message
+
persist raw provider content
+
render an `"Unsupported WhatsApp message"` representation

rather than dropping the message entirely.

Respect WhatsApp semantics for view-once/disappearing content; do not bypass access restrictions.

---

# 12. Media Metadata Must Be Durable First

For every attachment, persist metadata BEFORE attempting a full download.

The normalized attachment should retain available fields such as:

* attachment/media type
* mime type
* original filename
* caption
* file length
* width
* height
* duration
* PTT
* gifPlayback
* viewOnce
* mediaKey
* fileSha256
* fileEncSha256
* directPath
* URL where appropriate
* thumbnail
* thumbnail metadata
* waveform
* provider WAMessage reference

This ensures an attachment still exists structurally even if the media bytes cannot currently be downloaded.

---

# 13. Media State Machine

Attachments must have durable state.

Use an explicit state machine such as:

`metadata_only`
→ `queued`
→ `downloading`
→ `available`

Failure paths:

`downloading`
→ `retry_wait`

or:

`expired_needs_reupload`

or:

`permanent_failure`

Persist:

* attempts
* last_attempt_at
* next_retry_at
* last_error_class
* last_error_code

One failed download must never silently become a permanently blank attachment.

---

# 14. Media Download Policy

Do NOT eagerly download every attachment from years of history.

Use priority-based bounded work.

## High priority

* media from realtime messages
* attachments in currently visible conversation
* attachments the user explicitly opens/downloads
* small thumbnails/previews

## Normal priority

* recent history

## Lazy/on-demand

* old full-resolution media

Historical messages must still be persisted with media metadata and thumbnail information immediately.

UI should be able to display:

* thumbnail if available
* media placeholder
* loading/retry state

before full attachment bytes are available.

---

# 15. Media Worker

Implement a bounded persistent media work queue.

Requirements:

* no permanent worker loop
* worker wakes only when jobs exist
* bounded concurrency
* configurable small concurrency, e.g. 2–4
* exponential/backoff retry for transient failures
* priority support
* persisted jobs survive daemon restart
* stop once queue is empty

Do not read all media into large Buffers unnecessarily where streaming is feasible.

Prevent initial history sync from spawning hundreds/thousands of concurrent downloads.

---

# 16. Media Reupload

Subscribe to:

`messages.media-update`

The installed/current Baileys event represents media reupload results associated with a WAMessageKey.

Integrate it into the durable attachment state machine.

On successful media recovery:

* update provider/media metadata as needed
* retry download
* mark attachment available on success
* notify Unified Chat
* update existing message, not create duplicate

On error:

* classify transient/permanent
* persist state
* retry only according to policy

---

# 17. Baileys rc14 HTTP-410 Bug

The audit confirmed the installed `7.0.0-rc14` contains the upstream media reupload bug reported in Baileys issue #2767.

The media downloader receives a Boom error where:

`error.output.statusCode === 410`

but the affected logic checks the wrong status property and therefore may fail to invoke `reuploadRequest`.

Implement one of:

A. Upgrade to a Baileys release where this specific fix is confirmed upstream;

OR

B. If staying on rc14, implement a tightly scoped AppMageOS workaround around media download:

when error is Boom and `output.statusCode` indicates expired media requiring recovery:
→ call `sock.updateMediaMessage()` / appropriate installed-version recovery API
→ persist resulting metadata
→ retry once through the normal media worker.

Do not monkey-patch node_modules in the build.

Add a regression test proving expired media recovery.

---

# 18. Historical Media

Remove the current semantic difference where:

realtime → eager full media

but:

history → effectively never obtains media after metadata ingestion.

Instead:

History message
→ persist message
→ persist media metadata
→ persist thumbnail if available
→ mark media `metadata_only`
→ download according to priority/on-demand policy.

Thus old history remains cheap to ingest while still being recoverable.

Audio/voice notes/documents, which may lack useful thumbnails, must still appear as attachment placeholders and be downloadable.

---

# 19. Profile Pictures

Replace broad TTL scanning with event-driven invalidation.

Primary triggers:

* contacts.update `imgUrl`
* relevant chat/group updates
* newly discovered contact
* identity alias resolution
* UI encountering unknown avatar
* explicit repair

Positive/negative TTL may remain only as fallback cache policy.

Do not run a timer that repeatedly walks 1,500 contacts.

If an avatar event indicates change:

invalidate only that avatar
→ enqueue one fetch
→ update disk/DB
→ notify affected UI
→ worker sleeps.

---

# 20. Group Metadata

Cache group metadata.

Update from:

* initial history
* groups.upsert
* groups.update
* group-participants.update

Use cached group metadata with Baileys where supported to avoid unnecessary network queries during sends.

Do not call `groupMetadata()` repeatedly for unchanged groups.

Persist relevant participant identity aliases.

---

# 21. Reliable Sending / Durable Outbox

Sending must be transactional from AppMageOS's point of view.

When the user presses Send:

1. write outgoing message to SQLite
2. create durable outbox entry
3. commit
4. immediately display queued message
5. asynchronously deliver through bridge

States:

`queued`
→ `sending`
→ `sent`
→ `delivered`
→ `read`

Failure states:

`retry_wait`
→ `sending`

and eventually:

`failed`

where appropriate.

If:

* bridge dies
* process crashes
* OS reboots
* Wi-Fi disappears
* socket reconnects

after the user presses Send, the message must remain recoverable from the durable outbox.

Never silently lose it.

Prevent duplicate sends using durable provider/outbox identifiers.

---

# 22. Send Retry Policy

Differentiate:

### transient

* disconnected
* timeout
* temporary transport failure

Retry automatically with bounded exponential backoff.

### authentication/session invalid

Pause sending and expose account attention state.

### permanent/provider rejection

Mark failed and expose retry/error UI.

Do not infinitely resend ambiguous messages whose provider acceptance is unknown.

Recovery after daemon restart must inspect durable outbox state and resume safely.

---

# 23. Delivery/Read State

Consume the appropriate Baileys receipt/status events.

Persist receipt state.

UI must transition existing outgoing message:

queued
→ sent
→ delivered
→ read

without creating replacement messages.

Receipt updates should be idempotent.

---

# 24. Auth Persistence

Continue saving every `creds.update`.

Signal/auth key state must never be lost.

For this refactor it is acceptable to retain `useMultiFileAuthState` if it remains stable and correctly user-isolated, but:

* writes must be persistent
* account directories must be private
* daemon restart must restore them
* logout/reset must cleanly invalidate/remove account-specific state

Separately document migration to transactional DB-backed Baileys auth as a hardening option if required.

Do not conflate auth state with Unified Chat message state.

---

# 25. Process Supervision

The repository already contains a systemd user unit template while `WhatsAppBridgeManager` currently directly spawns the daemon.

Move toward the existing systemd-user supervision model unless repository constraints show a material reason not to.

Benefits required:

* automatic restart
* clean lifecycle
* account isolation
* resource accounting
* logging/journal integration
* no orphan daemon
* start only when configured/enabled

Do not keep a WhatsApp daemon running for an account that is disabled, paused, removed, or has no active user session.

Online Accounts remains lifecycle authority.

---

# 26. Idle Resource Requirements

Hard acceptance criteria:

When:

* bridge is connected
* history is complete
* no messages are flowing
* no media jobs
* no avatar jobs
* no outbox work

then:

* no recurring DB scan
* no contacts walk
* no chat walk
* no history polling
* no media polling
* no photo polling
* no busy timers

CPU should settle effectively to 0%.

Measure:

* bridge process CPU
* user-session-server CPU
* wakeups
* RSS

during a long idle test.

Avoid optimizing merely for instantaneous CPU snapshots; verify sustained behavior.

---

# 27. Storage

Continue using user-owned AppMageOS chat storage.

Messages/database:
`~/.local/share/appmage/chat/`

WhatsApp protocol/session:
`~/.local/share/appmage/whatsapp/<account>/`

Use existing CAS/blob storage where appropriate rather than maintaining duplicate permanent copies of the same media.

Clarify one canonical permanent media location.

Ensure:

* account/user isolation
* atomic writes
* no zero-byte file accepted as successful media
* orphan cleanup
* missing-file detection
* disk-pressure behavior
* safe filenames
* MIME-derived serving instead of extension-only assumptions

---

# 28. HTTP Media Serving

Audit/fix `/api/chat/media/...` and `/api/blobs/...`.

Require:

* correct Content-Type
* correct Content-Length
* Range support for video/audio
* safe path resolution
* authenticated user isolation
* correct 404
* appropriate caching
* URL-safe filenames/IDs

Video/audio seeking must work in WebKit.

---

# 29. Unified Chat UI

Attachment UI must represent durable state.

Possible presentations:

* thumbnail
* loading
* download-on-demand
* retry
* unavailable
* unsupported-message

Do not display a blank message simply because media bytes are absent.

Messages with caption + media must retain both.

Frontend should update the existing message when the attachment transitions to `available`.

---

# 30. No Silent Drops

This is a general rule.

Any WhatsApp message received with a valid message key must result in one of:

* supported normalized message
* supported structured event
* explicit unsupported-message record
* intentional protocol-only event handled separately

It must not disappear merely because `textContent` is empty.

Add metrics/logging for unsupported content types.

---

# 31. Observability

Use structured AppMageOS logging, not noisy console logging.

Expose useful counters/state without private message content:

* connection state
* history phase/progress
* messages ingested
* duplicate messages ignored
* unresolved LIDs
* media queued
* media retrying
* media failed
* outbox queued
* outbox retrying
* unsupported message types
* last successful event
* last reconciliation

Steady-state logging should remain quiet.

No logging loop while idle.

---

# 32. Repair/Reconciliation Command

Add an explicit targeted repair mechanism usable internally and eventually through `os-cfg`.

Examples:

* repair WhatsApp account
* repair conversation
* refresh contact identity
* retry attachment

Repair must be user/agent initiated or lifecycle triggered, not permanently polling.

A full destructive resync should be exceptional and separately exposed.

---

# 33. Tests — Unit/Event Fixtures

Add real Baileys-shaped fixtures/tests for:

### History

* multiple history chunks
* INITIAL_BOOTSTRAP
* RECENT/FULL
* PUSH_NAME
* ON_DEMAND
* interrupted sync
* reconnect
* daemon restart
* history pagination after restart
* no-progress pagination

### Identity

* PN
* LID
* lidPnMappings
* lid-mapping.update
* remoteJidAlt
* participantAlt
* LID becomes PN later
* group LID participant

### Names

* normal push name
* local-contact override
* verified business name
* late-arriving better name
* placeholder replacement

### Media

* realtime image
* historical image
* realtime video
* historical video
* audio
* voice note
* document
* sticker
* nested ephemeral
* viewOnce V1/V2/V2 extension as policy permits
* documentWithCaption
* unsupported wrapper
* expired media
* HTTP 410 Boom
* media reupload
* messages.media-update
* retry after daemon restart
* missing disk file
* zero-byte file
* duplicate media event

### Sending

* normal send
* disconnect before send
* disconnect while sending
* process kill immediately after queueing
* reboot-equivalent outbox restart
* duplicate retry suppression
* delivery/read receipt

---

# 34. Production Acceptance Tests

Do not consider the refactor complete until these pass.

## A. Fresh Pairing

Pair a real development account.

Confirm:

* chat list converges
* contact names converge
* Business names converge
* LID aliases resolve
* history sync reaches explicit/inferred completion correctly
* no duplicate conversations/messages

## B. Restart

Restart WhatsApp daemon.

Confirm:

* no re-pair
* old history scrolling still works
* media recovery still works
* send still works
* no duplicate ingestion

## C. Network Loss

Disable network.

Send a message.

Restore network.

Confirm exactly one message eventually sends.

## D. Kill During Send

Queue/send and kill daemon at different points.

Restart.

Confirm message is either safely resumed or explicitly resolved without duplication/loss.

## E. Suspend/Resume

Suspend AppMageOS.

Generate WhatsApp activity elsewhere.

Resume.

Confirm local state converges automatically.

## F. Historical Attachments

Open older conversations containing:

* image
* video
* audio
* document

Confirm attachment metadata appears and media can be fetched on demand.

## G. Expired Media

Use known expired media.

Confirm 410/media-expiry path triggers reupload/recovery where WhatsApp can provide it.

## H. Contact Updates

Change:

* contact name where provider supplies change
* profile picture
* group subject/picture

Confirm AppMageOS updates without restart/manual global refresh.

## I. Idle CPU

After all synchronization/jobs complete:

leave connected and idle for an extended test.

Require:

* no continuous worker execution
* no periodic full scans
* bridge CPU approximately 0.0% normally
* no increasing memory trend
* no repeated DB/network activity except protocol keepalive

## J. Long-running Reliability

Run a linked account for an extended period while:

* messaging
* reconnecting network
* sending/receiving media
* suspending/resuming

Confirm no progressive drift between WhatsApp and Unified Chat.

---

# 35. Implementation Order

Implement in this dependency order.

## Stage 1 — Durable Foundation

* schema migrations
* durable provider WAMessage/envelope
* durable identity aliases
* durable history/pagination state
* durable media states/jobs
* durable outbox

No behavior regressions.

## Stage 2 — Event/Identity Refactor

* centralized event processing
* LID/PN canonicalizer
* deterministic name resolution
* chats/contacts/groups reconciliation

## Stage 3 — History

* complete history phase handling
* durable pagination anchors
* restart-safe ON_DEMAND history
* placeholder recovery

## Stage 4 — Media

* recursive message normalization
* metadata-first media ingestion
* bounded media worker
* messages.media-update
* rc14 410 workaround or verified Baileys upgrade
* history media
* HTTP Range/media serving

## Stage 5 — Reliable Send

* durable outbox
* getMessage
* retries
* receipts
* restart/network recovery

## Stage 6 — Photos / Metadata

* event-driven avatar invalidation
* business metadata reconciliation
* group metadata cache

## Stage 7 — Lifecycle / Resource Hardening

* systemd user supervision
* reconnect reconciliation
* suspend/resume behavior
* idle CPU validation
* long-running tests

---

# 36. Important Scope Rule

Do not paper over synchronization defects in the frontend.

The durable backend must contain correct state.

Likewise, do not introduce constant polling just to obtain freshness.

The governing design principle is:

**AppMageOS maintains a durable local replica of the WhatsApp state it has been permitted to receive. Provider events update that replica incrementally; lifecycle reconciliation repairs missed state; explicit/on-demand operations retrieve older or large content. When there is no work, the bridge sleeps.**

After implementation, the user experience should be:

* pair once
* chats appear and converge
* names/photos improve automatically
* new messages arrive immediately
* outgoing messages are never silently lost
* old history works across restart
* attachments can always be represented and recovered when WhatsApp still permits access
* network/suspend/restart are routine rather than exceptional
* idle resource usage is negligible.
