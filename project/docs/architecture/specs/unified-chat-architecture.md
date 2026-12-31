---
title: AppMageOS Unified Chat Architecture
description: Architecture, data model, synchronization, security, and OS-level UX specification for unified messaging across WhatsApp, Telegram, Signal, Teams, and Google Chat.
guide: architecture
maturity: preview
version: 1.0.0
last_updated: 2026-12-12
---

# AppMageOS Unified Chat

## Architecture, Data Model, Synchronization, Security & Deep OS UX Specification

**Status:** Implementation contract
**Initial provider:** WhatsApp through isolated AppMageOS WhatsApp bridge
**Future providers:** Telegram, Signal, Microsoft Teams, Google Chat, Matrix/XMPP or others through stable provider contracts
**Runtime:** Existing AppMageOS per-user server + WebSocket/RPC architecture
**Storage:** Local SQLite + managed media/blob store
**UI:** Built-in Chat web application served by user server
**OS integration:** Contacts, People widget, desktop contact shortcuts, notifications, global search, widgets, panel, share surfaces, Files, Calendar, Mail, `os-cfg`

---

# 1. Product Definition

AppMageOS Chat is not a WhatsApp frontend.

It is not a collection of provider tabs.

It is an **OS-level unified communications dataset and messaging service**.

Conceptually:

```text
WhatsApp ──────┐
Telegram ──────┤
Signal ────────┤
Teams ─────────┼──> Provider Adapters
Google Chat ───┤
Future ────────┘
                    │
                    ▼
             UnifiedChatService
                    │
              Canonical Chat DB
                    │
       ┌────────────┼─────────────┐
       ▼            ▼             ▼
    Chat App    Notifications    Contacts
       │            │             │
       ▼            ▼             ▼
  Chat Widget   Quick Reply   People Widget
       │
       ▼
 Global Search
       │
       ▼
     os-cfg
       │
       ▼
    AI Agents
```

There is ONE canonical local chat dataset.

---

# 2. What “Unified” Means

Unified Chat means:

* one conversation inbox
* one unread model
* one search experience
* one Contacts identity layer
* one notification system
* one attachment/media pipeline
* one offline outbox
* one message action model
* one agent API
* one set of OS integrations
* provider-independent canonical IDs

It does NOT mean:

```text
WhatsApp messages
+
Telegram messages
+
Teams messages

→ dumped into one artificial message thread
```

That would be incorrect.

---

# 3. Channel Context Must Always Be Preserved

If John exists on:

```text
WhatsApp
Telegram
Teams
```

AppMageOS knows:

```text
Person: John
    ├── WhatsApp conversation
    ├── Telegram conversation
    └── Teams conversation
```

These conversations belong to the same **person**, but they are NOT the same conversation.

Replies MUST always return through the currently selected conversation/channel unless the user explicitly changes it.

This is a hard safety rule.

---

# 4. The Best Unified Model

The system has three layers:

```text
PERSON
    John Doe
      │
      ├── CHANNEL / ROUTE
      │      WhatsApp
      │      Telegram
      │      Teams
      │
      └── CONVERSATION
             actual provider-specific history
```

Contacts owns:

```text
who John is
```

UnifiedChatService owns:

```text
which conversations exist
what messages they contain
what each channel can do
```

---

# 5. Accounts Authority Boundary

Existing Accounts Authority remains responsible for:

* account creation/removal
* account enable/disable
* account pause/resume
* authentication lifecycle
* OAuth lifecycle where relevant
* token refresh
* account health
* enabled services

UnifiedChatService MUST NOT:

* invent another credential store
* scan user homes for accounts
* refresh OAuth itself
* expose provider credentials to frontend
* store WhatsApp session keys in chat.db

This continues the established Online Accounts architecture.

---

# 6. Provider Layer

```text
Accounts Authority
        │
        ▼
AccountProviderRegistry
        │
        ├── WhatsAppProvider
        ├── TelegramProvider
        ├── SignalProvider
        ├── TeamsProvider
        ├── GoogleChatProvider
        └── future providers
                │
                ▼
         UnifiedChatService
```

Provider-specific behavior ends at the provider adapter.

---

# 7. WhatsApp Architecture

WhatsApp MUST remain isolated.

```text
Accounts Authority
       │
       ▼
WhatsAppBridgeManager
       │
       ▼
systemd sandbox
┌────────────────────────────┐
│ appmage-whatsapp@ACCOUNT   │
│                            │
│ Baileys / WA protocol      │
│                            │
│ NO chat.db access          │
│ NO Contacts DB access      │
│ NO general keyring access  │
│ NO os-cfg access           │
│ NO user-server access      │
└──────────────┬─────────────┘
               │
         Unix socket IPC
               │
               ▼
       WhatsAppProvider
               │
               ▼
       UnifiedChatService
```

Baileys objects never escape into generic Chat code.

---

# 8. Persistent Storage

Canonical storage:

```text
~/.local/share/appmage/chat/
    chat.db

    blobs/
        sha256/...

    staging/
```

Use SQLite.

Required:

```text
WAL mode
foreign_keys = ON
busy_timeout
transactional migrations
FTS5
```

Do not use JSON files as canonical state.

Provider bridge JSON files may hold bounded reconnect hints, but Unified Chat
must never depend on them for history pagination, media availability, mutation
retries, or account-removal decisions.

Do not create one DB per provider.

---

# 9. Chat Sources

```text
chat_sources
------------
id UUID PRIMARY KEY

account_id UUID NOT NULL

provider_type
    whatsapp
    telegram
    signal
    teams
    google_chat
    future

provider_account_id NULL

display_name

enabled
paused

connection_state
    disconnected
    connecting
    connected
    reconnecting
    auth_required
    error

sync_state
    never
    syncing
    healthy
    stale
    error

sync_mode
    realtime
    polling
    delta
    hybrid

capabilities_json

last_connected_at NULL
last_sync_at NULL
last_success_at NULL
last_error NULL

created_at
updated_at
```

---

# 10. Provider Capabilities

Never infer functionality merely from provider name.

Canonical source capability example:

```json
{
  "realtime": true,
  "historySync": true,
  "historyBackfill": true,

  "directMessages": true,
  "groups": true,
  "channels": false,

  "sendText": true,
  "sendMedia": true,
  "sendFiles": true,
  "sendVoice": true,

  "reply": true,
  "edit": false,
  "delete": true,

  "reactions": true,
  "typing": true,

  "readReceipts": true,
  "deliveryReceipts": true,

  "presence": true,

  "threads": false,

  "mentions": true,

  "groupManagement": true,

  "disappearingMessages": true,

  "voiceCalls": false,
  "videoCalls": false
}
```

Capabilities may also differ by conversation.

---

# 11. Capability Resolution

Effective capability is:

```text
provider capability
    ∩
conversation capability
    ∩
message capability
    ∩
current user's permission
```

Example:

Provider supports delete.

But a specific old message can no longer be deleted remotely.

Therefore:

```text
message.canDelete = false
```

The UI does not show Delete.

---

# 12. Provider Objects Must Never Leak Upward

Forbidden:

```text
waMessage.key.remoteJid
```

inside Chat UI.

Required:

```text
CanonicalMessage.conversationId
CanonicalMessage.senderId
CanonicalMessage.parts
```

Likewise future Teams UI must not contain Graph objects.

---

# 13. Canonical Conversations

```text
conversations
-------------
id UUID PRIMARY KEY

source_id UUID NOT NULL

provider_conversation_id NOT NULL

kind
    direct
    group
    channel
    broadcast
    system

title NULL
topic NULL

avatar_blob_id NULL

contact_id UUID NULL

created_by_identity_id NULL

is_archived BOOLEAN DEFAULT false
is_muted BOOLEAN DEFAULT false
mute_until NULL

is_pinned BOOLEAN DEFAULT false
pinned_rank NULL

local_hidden BOOLEAN DEFAULT false

provider_archived BOOLEAN NULL
provider_muted BOOLEAN NULL

last_message_id UUID NULL
last_activity_at NULL

unread_count INTEGER DEFAULT 0
mention_count INTEGER DEFAULT 0

draft_exists BOOLEAN DEFAULT false

security_mode
    provider_e2ee
    transport_encrypted
    unknown

disappearing_mode_json NULL

capabilities_json

provider_updated_at NULL

created_at
updated_at
```

Unique:

```text
(source_id, provider_conversation_id)
```

---

# 14. Direct Conversations Resolve to Contacts

For direct chats:

```text
conversation.contact_id
```

should point to UnifiedContactsService when identity resolution succeeds.

Example:

```text
WhatsApp peer:
+91 98765 43210

       ↓

Contacts resolver

       ↓

contact UUID
```

This is how Chat knows:

```text
WhatsApp John
```

and:

```text
Google Contact John
```

are the same person.

---

# 15. Do Not Merge by Display Name

Never:

```text
"John Smith"
+
"John Smith"

= same person
```

Identity matching should use reliable signals such as:

* normalized verified phone
* provider-linked identity
* exact email when appropriate
* existing manual Contacts aggregation

Contacts owns this decision.

Chat consumes it.

---

# 16. Conversation Participants

```text
conversation_participants
-------------------------
id UUID PRIMARY KEY

conversation_id UUID

identity_id UUID

contact_id UUID NULL

role
    member
    admin
    owner
    moderator
    guest

state
    active
    left
    removed

joined_at NULL
left_at NULL

provider_metadata_json NULL
```

---

# 17. Provider Identities

Chat needs channel identities separate from Contacts.

```text
chat_identities
---------------
id UUID PRIMARY KEY

source_id UUID

provider_identity_id

display_name NULL

phone NULL
email NULL
username NULL

contact_id UUID NULL

avatar_blob_id NULL

is_self BOOLEAN

provider_updated_at NULL

created_at
updated_at
```

Unique:

```text
(source_id, provider_identity_id)
```

Providers with multiple address forms require an alias table. For WhatsApp,
phone-number JIDs and privacy LIDs are aliases of one provider identity. An
unresolved LID is never a phone number and must not participate in E.164 contact
aggregation until a verified PN mapping arrives.

---

# 18. Why Identity and Contact Are Separate

Example:

```text
WhatsApp Identity
+919876543210

Telegram Identity
@john

Teams Identity
john@example.com
```

may all map to:

```text
Contact UUID = JOHN
```

But provider identities remain distinct.

This is essential for correct routing.

---

# 19. Messages

```text
messages
--------
id UUID PRIMARY KEY

conversation_id UUID NOT NULL

provider_message_id NULL

sender_identity_id UUID NULL
sender_contact_id UUID NULL

is_from_self BOOLEAN

message_type
    normal
    system
    call_event
    membership_event

reply_to_message_id UUID NULL
thread_root_message_id UUID NULL

provider_reply_id NULL
provider_thread_id NULL

sent_at NULL
received_at NULL
provider_timestamp NULL

edited_at NULL
deleted_at NULL

local_state
    received
    queued
    sending
    uncertain
    server_acknowledged
    delivered
    read
    failed

failure_reason NULL

is_forwarded BOOLEAN
is_starred BOOLEAN

mentions_self BOOLEAN

expires_at NULL
view_once BOOLEAN DEFAULT false

provider_sequence NULL

created_at
updated_at
```

---

# 20. Message Content Must Be Structured

Do not force every message into:

```text
body TEXT
```

Use message parts.

---

# 21. Message Parts

```text
message_parts
-------------
id UUID PRIMARY KEY

message_id UUID

ordinal INTEGER

kind
    text
    image
    video
    audio
    voice_note
    file
    sticker
    location
    contact_card
    poll
    link
    code
    unsupported

text_content NULL

blob_id NULL

metadata_json NULL
```

This gives us a durable cross-provider model.

---

# 22. Text Part

Example:

```json
{
  "kind": "text",
  "textContent": "Hello, are we meeting today?"
}
```

---

# 23. Image Part

```json
{
  "kind": "image",
  "blobId": "UUID",
  "metadata": {
    "width": 1280,
    "height": 720,
    "caption": "Screenshot"
  }
}
```

---

# 24. Location

```json
{
  "kind": "location",
  "metadata": {
    "latitude": 12.9716,
    "longitude": 77.5946,
    "label": "Bengaluru"
  }
}
```

---

# 25. Contact Card

A shared contact card should store a snapshot of the transmitted contact data.

Do not point only to the current Contacts DB because the sender may have sent historical information that later changes.

---

# 26. Unsupported Provider Content

Never drop a message merely because AppMageOS does not understand its format.

Store:

```text
kind = unsupported
```

with safe provider metadata.

UI:

```text
This message type isn't supported yet.
```

This preserves chronology and future migration possibilities.

---

# 27. Attachments

```text
chat_blobs
----------
id UUID PRIMARY KEY

sha256

mime_type
original_filename NULL

size

storage_path NULL

remote_reference_json NULL

download_state
    remote
    queued
    downloading
    available
    failed

scan_state
    unknown
    scanning
    clean
    suspicious
    blocked

width NULL
height NULL
duration_ms NULL

created_at
last_access_at NULL
```

---

# 28. Content-Addressed Storage

When safe:

```text
SHA-256
```

is used for blob identity/deduplication.

Two identical attachments need not consume storage twice.

---

# 29. Media Download Strategy

Do NOT automatically download every chat attachment.

Recommended:

### Small thumbnails / tiny media

May prefetch.

### Full images

Configurable.

### Large videos/files

On demand.

### Storage pressure

Stop speculative downloads entirely.

---

# 30. Antivirus Integration

Planned, not in 0.4: 0.4 stores received media without a malware scan and records it as not scanned. The planned way of
a downloaded file:

```text
Provider
   ↓
staging
   ↓
MIME/type validation
   ↓
existing antivirus service
   ↓
clean
   ↓
blob store
```

Suspicious:

```text
Attachment blocked
Potentially unsafe file

[Details]
```

Do not allow provider processes to write directly to Downloads.

---

# 31. View-Once Media

Provider semantics MUST be preserved.

If:

```text
view_once = true
```

do NOT convert it into a permanently accessible local attachment.

The provider adapter supplies retention semantics.

AppMageOS honors them.

---

# 32. Disappearing Messages

Canonical conversation/message retention metadata must support:

```text
expires_at
provider expiration mode
```

When a message expires:

* remove body/media as required
* remove from search index
* cancel backup retention
* retain only minimal tombstone if needed for message ordering

Do not defeat provider privacy semantics by keeping a hidden permanent copy.

---

# 33. Reactions

```text
message_reactions
-----------------
id UUID

message_id UUID

identity_id UUID NULL
contact_id UUID NULL

reaction
provider_reaction_id NULL

created_at
updated_at
```

Canonical reaction should usually be Unicode/emoji.

Provider adapter handles provider-specific representation.

---

# 34. Reaction UX

Hover/message actions:

```text
😊 ❤️ 👍 😂 😮 😢
[More]
```

Existing reactions appear below message.

Click reaction count:

```text
❤️ 4
John
Mary
Priya
...
```

when provider provides participant detail.

---

# 35. Message Receipts

```text
message_receipts
----------------
id

message_id

identity_id NULL

state
    sent
    delivered
    read

timestamp
```

Do not create one row per participant if provider exposes only aggregate state.

Canonical layer must support both:

```text
aggregate receipt
```

and:

```text
per-participant receipt
```

---

# 36. Message Status UX

Outgoing direct message:

```text
Sending...
Sent
Delivered
Read
```

Represent subtly with icons.

Do not make provider-specific checkmark semantics part of generic UI logic.

---

# 37. Threads

Thread support must exist in data model from day one.

Message:

```text
thread_root_message_id
```

For providers without threads:

```text
NULL
```

---

# 38. Thread UX

If conversation supports threads:

Click:

```text
3 replies
```

opens a right-side thread panel.

Main conversation remains visible.

Do not navigate away into a completely separate application state.

---

# 39. Replies / Quotes

Reply stores:

```text
reply_to_message_id
```

Canonical UI:

```text
┌ John
│ Can we move it to 4?
└
Yes, that works.
```

If quoted message is deleted:

```text
Original message unavailable
```

---

# 40. Mentions

Canonical mentions should resolve:

```text
provider identity
→ contact if known
```

Mention metadata belongs in message part metadata.

Do not parse `@John` text heuristically when provider already supplies structured mention information.

---

# 41. Drafts

```text
chat_drafts
-----------
conversation_id PRIMARY KEY

text
reply_to_message_id NULL

attachment_drafts_json

updated_at
```

Drafts are local AppMageOS state.

They survive:

* app close
* WebKit reload
* server restart
* reboot

---

# 42. Draft Autosave

Autosave after short inactivity:

```text
~500–1000 ms
```

Do not synchronously write every keystroke.

---

# 43. Outgoing Mutation Queue

```text
chat_mutations
--------------
id UUID PRIMARY KEY

conversation_id

message_id NULL

operation
    send
    edit
    delete
    react
    unreact
    mark_read
    group_action

payload_json

state
    pending
    processing
    uncertain
    retry
    completed
    failed

attempt_count

next_attempt_at NULL
last_error NULL

provider_correlation_id NULL

created_at
updated_at
```

This queue is critical user state.

---

# 44. Sending Is Optimistic

User presses Send:

```text
SQLite commit
      ↓
message appears instantly
      ↓
mutation queued
      ↓
provider send
```

Never make composer wait for provider/network round-trip.

---

# 45. Offline Sending

Offline:

```text
message.state = queued
```

UI:

```text
Clock / subtle pending indicator
```

When network returns, send automatically.

---

# 46. Per-Conversation Ordering

Outgoing sends within the same conversation should be processed in order.

Example:

```text
Message A
Message B
Message C
```

must not become remotely:

```text
B
C
A
```

Use a serial send lane per conversation.

Different conversations may send concurrently.

---

# 47. Uncertain Send State

Critical case:

```text
send()
    ↓
provider receives message
    ↓
connection drops
    ↓
AppMageOS never receives ACK
```

Do NOT blindly retry.

Set:

```text
state = uncertain
```

Then reconcile against provider history/event stream.

Only retry if confident the original was not accepted.

This avoids duplicate messages.

---

# 48. Idempotency

When provider supports client-generated IDs/idempotency:

```text
AppMage message UUID
```

should be used as provider correlation identifier.

If provider does not:

maintain a reconciliation strategy using:

* conversation
* sender
* timestamp
* content hash
* provider acknowledgements

Never rely only on text matching.

---

# 49. Incoming Message Ingest

Provider event:

```text
message received
      ↓
normalize
      ↓
dedupe
      ↓
SQLite transaction
      ↓
update conversation summary
      ↓
update unread state
      ↓
FTS
      ↓
emit chat-message-added
      ↓
notifications / widgets / UI
```

The event must be durable before UI notification claims it exists.

---

# 50. Message Deduplication

Unique provider key:

```text
(source_id, provider_message_id)
```

where provider IDs are reliable.

If provider emits duplicate events:

```text
upsert
```

not duplicate rows.

---

# 51. Deletions

Provider deletion:

```text
message.deleted_at
```

Do not necessarily immediately remove the row.

UI:

```text
This message was deleted
```

where provider semantics permit.

After retention period, content may be purged.

---

# 52. Edits

Provider edit updates:

```text
edited_at
```

and content.

UI:

```text
edited
```

subtle indicator.

Optional P1 local revision history can exist for debugging, but do not show private deleted old versions to users if provider semantics intend them gone.

---

# 53. Initial History Sync

When account is first connected:

P0 priority:

1. conversations
2. latest conversation summaries
3. recent messages
4. unread state
5. group membership
6. media thumbnails
7. older history gradually

Each provider history chunk is committed transactionally with provider message
IDs and sync metadata before it is acknowledged locally. Chunk progress,
ordering, completeness, and provider limitations remain observable; a bounded
in-memory bridge cache is not history storage.

The user should get a usable inbox quickly.

---

# 54. Do Not Block UI on Full History

Never:

```text
Syncing 100,000 messages...
Chat unavailable until done
```

Required:

```text
recent messages available quickly
+
older history backfills in background
```

---

# 55. History Backfill

Provider capability:

```text
historyBackfill
historyDepth
```

may differ.

Do not assume every provider permits complete historical recovery.

Therefore locally received text messages should normally be retained.

---

# 56. WhatsApp Realtime Operation

WhatsApp source should remain connected while:

```text
account enabled
+
user logged in
+
network available
```

The Chat application does not need to be open.

Incoming messages are an OS service.

---

# 57. Reconnect Policy

Example:

```text
1 sec
2 sec
5 sec
15 sec
30 sec
1 min
5 min
```

with jitter.

Persistent authentication failure:

```text
AUTH_REQUIRED
```

Stop hammering the provider.

---

# 58. Network Reconnection

After AppMageOS network returns:

```text
wait 2–10 seconds
      ↓
re-establish provider connection
      ↓
reconcile provider state
      ↓
resolve uncertain sends
      ↓
flush queued sends
```

Do not immediately blast outgoing mutations before provider state is known.

---

# 59. Presence

Presence is ephemeral.

Do not write continuous presence updates to SQLite.

Use in-memory/event-bus state:

```text
online
offline
away
last_seen
unknown
```

Provider semantics vary.

---

# 60. Unified Contact Presence

For a Contact reachable on several channels:

```text
John

WhatsApp: online
Teams: available
Telegram: unknown
```

Do not invent one fake universal presence status unless it is clearly derived.

In normal UI, show presence for the currently selected channel.

---

# 61. Typing Indicators

Typing state is ephemeral.

```text
John is typing…
```

No database persistence.

Rate-limit outgoing typing events.

Do not send one provider request per keystroke.

---

# 62. Read State

Opening a conversation should:

```text
mark locally read
      ↓
update UI immediately
      ↓
enqueue/provider mark-read
```

where supported.

Do not require provider acknowledgement before removing local unread badge.

---

# 63. Unread Boundary

Inside conversation:

```text
──────── 12 unread messages ────────
```

Preserve this during initial render.

Do not instantly scroll user past unread messages.

---

# 64. Unread Counter

Global unread count:

```text
sum of locally unread eligible conversations
```

Muted conversations may still count internally but can be excluded from attention badges according to setting.

---

# 65. Mentions Counter

Separate:

```text
mentions
```

from:

```text
unread
```

Useful for large groups.

---

# 66. Local Pins

Pinned conversations should be an AppMageOS-local organizational feature.

Do not require remote provider pin semantics.

```text
is_pinned
pinned_rank
```

works consistently across all providers.

---

# 67. Local Archive

Likewise AppMageOS may maintain local archive state.

Provider archive can be preserved separately.

Do not accidentally archive remotely merely because user reorganizes Unified Chat.

---

# 68. Local Mute

Local mute controls AppMageOS notifications.

Provider mute state is separate.

This keeps notification behavior consistent across providers.

---

# 69. Main Chat UX

Recommended desktop layout:

```text
┌─────────────────────────────────────────────────────────────────┐
│ Chat                                                            │
├──────────────┬────────────────────────┬─────────────────────────┤
│ Sidebar      │ Conversations          │ Conversation            │
│              │                        │                         │
│ + New Chat   │ Search                 │ John Doe                │
│              │                        │ WhatsApp                │
│ All          │ John Doe         10:32 │                         │
│ Unread       │ See you soon…      2   │ message timeline        │
│ Mentions     │                        │                         │
│ Pinned       │ AppMage Team      9:10 │                         │
│ Archived     │ Build is ready…        │                         │
│              │                        │                         │
│ Sources      │                        │ composer                │
│ WhatsApp     │                        │                         │
│ Telegram     │                        │                         │
└──────────────┴────────────────────────┴─────────────────────────┘
```

---

# 70. Sidebar

Top:

```text
Chat
[ + New Message ]
```

Smart views:

```text
All Conversations
Unread
Mentions
Pinned
Archived
```

Potential later:

```text
People
Groups
```

Sources underneath:

```text
WhatsApp
Telegram
Signal
Teams
```

Provider filters are secondary.

The user should not be forced to think provider-first.

---

# 71. Conversation List

Each row:

```text
[avatar] John Doe                   10:32
         See you this evening      2
         WhatsApp
```

or:

```text
[avatar] AppMage Team              09:14
         Priya: build is ready  @1
         Teams
```

Provider label/icon should be subtle.

---

# 72. Conversation List Metadata

May display:

* unread badge
* mention badge
* muted icon
* pinned icon
* draft indicator
* sending/error state
* source icon
* typing preview

Do not make rows visually noisy.

---

# 73. Unified Conversation Sorting

Default:

```text
last activity descending
```

Pinned conversations:

```text
pinned section
```

or ranked ahead depending on chosen UI.

Archived excluded from normal inbox.

---

# 74. The People View

This is where AppMageOS can do something better than traditional messaging clients.

Direct conversations can optionally be grouped by unified Contact.

Example:

```text
John Doe                               3 unread

WhatsApp   2
Telegram   1
Teams
```

This represents:

```text
Person → communication channels
```

not one fake thread.

---

# 75. Person Conversation Workspace

Selecting John can present:

```text
John Doe

[WhatsApp 2] [Telegram 1] [Teams]
```

Each channel tab contains its real conversation.

Switching tabs explicitly changes channel.

---

# 76. Optional Read-Only “All Activity”

P1:

A Person workspace may offer:

```text
All Activity
```

showing a merged chronological **read-only** view of recent messages across channels.

Each item visibly shows its source.

Example:

```text
10:20 · WhatsApp
Are you coming?

09:42 · Teams
Design file attached.
```

Sending from this view MUST require explicit channel selection.

Never have an ambiguous global composer.

---

# 77. Direct Conversation Header

```text
[Avatar] John Doe
         WhatsApp · Online

[Call] [Search] [Info] [...]
```

Click avatar/name:

```text
QuickContactCard
```

---

# 78. Channel Selector

If Contact has multiple chat routes:

```text
WhatsApp ▼
```

Click:

```text
WhatsApp
Telegram
Teams
```

Changing channel changes the displayed conversation.

It does not merge histories.

---

# 79. Group Header

```text
AppMage Team
8 participants · WhatsApp

[Search] [Info] [...]
```

Participant avatars may appear when appropriate.

---

# 80. Conversation Timeline

Must support:

* date separators
* unread boundary
* grouping consecutive messages from same sender
* replies
* reactions
* attachments
* edits
* deletions
* system events
* delivery/read state

---

# 81. Message Grouping

Instead of repeating avatar/name for every message:

```text
John
  message 1
  message 2
  message 3
```

until significant time gap or sender change.

This improves scanning.

---

# 82. Date Separators

```text
Today

Yesterday

Monday, August 24
```

Sticky while scrolling if practical.

---

# 83. Message Context Menu

Hover/right-click:

```text
Reply
React
Copy
Forward

Edit
Delete

Star / Save

Message Info
```

Only supported actions appear.

---

# 84. Message Info

```text
Sent: 10:32:04
Delivered: 10:32:05
Read: 10:33:17

Channel: WhatsApp
```

Groups may show per-recipient receipt details if provider exposes them.

---

# 85. Composer

Core:

```text
[ + ]  Message John…                     [Send]
```

Support:

* text
* paste
* drag/drop
* attachments
* emoji
* reply state
* optional formatting based on provider capabilities

---

# 86. Composer Must Be Capability-Aware

Example:

If channel supports:

```text
voice notes
```

show microphone.

If it doesn't:

hide microphone.

If it doesn't support file type:

disable with clear explanation.

---

# 87. Reply Composer

When replying:

```text
Replying to John
"Can we meet at 4?"

[x]
```

Then normal composer.

---

# 88. Attachment Picker

```text
Photos
Files
Contact
Location
```

based on supported provider capabilities.

Use AppMageOS Files picker.

---

# 89. Drag-and-Drop

Dragging file from Files onto conversation:

```text
drop
  ↓
attachment staging
  ↓
AV scan
  ↓
preview
  ↓
user sends
```

Do not send immediately on drop.

---

# 90. Clipboard Images

Pasting an image/screenshot into composer should create an attachment preview.

Useful for AppMageOS screenshots.

---

# 91. Voice Notes

P1 or P0 if WhatsApp backend already supports reliably.

Recording uses PipeWire through OS audio service.

Do not give web frontend unrestricted raw device access when a native broker is preferable.

---

# 92. Link Handling

Message URLs are untrusted.

Normal click:

```text
open through AppMageOS Browser URL broker
```

Never execute provider-supplied schemes such as:

```text
javascript:
file:
data:
```

without explicit safe handling.

---

# 93. Link Previews

Prefer:

1. provider-supplied preview
2. cached safe metadata
3. explicit user-requested preview fetch

Do not automatically fetch every arbitrary remote link from AppMageOS solely to generate previews.

That can leak:

* user's IP
* reading behavior
* network identity

---

# 94. Search UX

Global within Chat:

```text
Search messages, people and groups…
```

Results grouped:

```text
People
Groups
Messages
```

---

# 95. Message Search

FTS5 fields:

* text
* sender/contact name
* conversation title
* attachment filename
* URLs where safe

Filters:

```text
From
Conversation
Channel
Date
Has file
Has image
Has link
Mentions me
```

---

# 96. Search Result

```text
John Doe · WhatsApp
Aug 24

“…the AppMage build is ready…”
```

Click jumps to exact message.

---

# 97. Search Must Use Canonical IDs

Deep-link:

```text
Chat → conversation UUID → message UUID
```

Never provider IDs.

---

# 98. New Message UX

Click:

```text
+ New Message
```

Search Unified Contacts:

```text
John
```

Result:

```text
John Doe

WhatsApp
Telegram
Teams
```

---

# 99. Route Selection

If one chat route:

open immediately.

If multiple:

```text
Message John via

WhatsApp
Telegram
Teams
```

Remember most recently used route as preferred suggestion.

Do not silently choose a different channel because another is currently online.

---

# 100. Unknown Recipient

Provider-specific recipient creation/search should be delegated to provider adapter.

Example:

```text
WhatsApp phone number
```

may be allowed without permanent Contact creation.

After conversation begins, user may optionally:

```text
Add to Contacts
```

---

# 101. Group Creation

Provider capability:

```text
createGroup
```

P1 if initial backend doesn't need it.

Generic UX:

```text
New Group
  participants
  name
  image
```

Provider adapter maps semantics.

---

# 102. Group Info

Panel:

```text
AppMage Team

8 participants

Notifications
Media & Files
Search

Participants
...

Leave Group
```

Admin operations only appear when supported.

---

# 103. Participant Interaction

Click participant:

```text
QuickContactCard
```

Actions:

```text
Message
Email
Call
Schedule
Open Contact
```

depending on resolved Contact capabilities.

---

# 104. Media Gallery

Conversation info:

```text
Media
Files
Links
```

derived from canonical messages.

Do not ask provider again merely to render already indexed history.

---

# 105. Notification Architecture

Incoming message:

```text
message committed
     ↓
NotificationService
```

Notification should never be emitted before durable local ingest succeeds.

---

# 106. Direct Message Notification

Example:

```text
John Doe · WhatsApp

Are you coming today?

[Reply] [Mark Read]
```

Avatar from Contacts if available.

---

# 107. Inline Quick Reply

Notification quick reply:

```text
text
    ↓
conversation UUID
    ↓
UnifiedChatService.sendMessage()
```

The notification does not know WhatsApp APIs.

---

# 108. Group Notification

```text
AppMage Team · WhatsApp
Donald

Build looks good.

[Reply] [Mute]
```

---

# 109. Notification Grouping

Multiple messages from same conversation should group.

Do not generate 40 unrelated notifications from an active group.

---

# 110. Notification Suppression

If:

```text
conversation currently open
+
window focused
+
message visible
```

do not show redundant desktop notification.

Still update unread logic appropriately.

---

# 111. Lock-Screen Privacy

Settings:

```text
Show sender and message
Show sender only
Show generic notification
```

Recommended default on lock screen:

```text
John Doe
New message
```

not message body.

---

# 112. Muted Conversations

Muted:

* no attention notification
* unread state still tracked
* mention notification may optionally override depending on setting

---

# 113. App Badge

Chat launcher/taskbar icon should display:

```text
total attention-worthy unread count
```

not raw number of every unread muted group message.

---

# 114. People Widget Integration

Existing People widget becomes deeply useful.

Example:

```text
Family

[Mina]  2
[Sam]
[Mom]      1
```

Unread badge derives from UnifiedChatService for that Contact.

---

# 115. People Widget Click

Click person:

```text
QuickContactCard
```

or configurable:

```text
Open preferred conversation
```

---

# 116. People Widget Chat Context

It may show:

```text
John
WhatsApp · 2 unread
```

or:

```text
John
Last message 8 min ago
```

without storing message copies inside widget state.

---

# 117. People Widget Query

```text
ChatRpc.getContactCommunicationSummary(contactIds)
```

Example result:

```json
{
  "contactId": "...",
  "unread": 2,
  "lastActivityAt": "...",
  "routes": [
    {
      "conversationId": "...",
      "channel": "whatsapp",
      "unread": 2
    }
  ]
}
```

---

# 118. Contact Desktop Shortcuts

Existing concept:

```text
desktop contact UUID
```

Right-click:

```text
Message

  WhatsApp
  Telegram
  Teams

Email
Call
Schedule
Open Contact
```

Chat routes come from UnifiedChatService/Contacts route resolution.

---

# 119. Conversation Desktop Shortcut

AppMageOS should additionally support:

```text
drag conversation → desktop
```

Shortcut stores:

```json
{
  "type": "chat-conversation",
  "conversationId": "UUID"
}
```

Not provider ID.

---

# 120. Conversation Desktop Icon

Example:

```text
[avatar]
AppMage Team
     3
```

Unread badge updates dynamically.

Double click:

```text
Open Chat directly at conversation
```

---

# 121. Conversation Shortcut Context Menu

```text
Open
Quick Reply
Mark Read
Mute
Pin
Remove from Desktop
```

Actions call ChatRpc.

No duplicated message state.

---

# 122. Chat Desktop Widget

Optional built-in widget:

```text
Conversations
```

Configurable:

```text
Pinned
Unread
Recent
Specific contacts
Specific conversations
Specific source
```

---

# 123. Widget Example

```text
Messages

John Doe         2
See you soon…

AppMage Team     4
Build is ready…

Mina
Reached home.
```

Click opens exact conversation.

---

# 124. Widget State

Widget stores only configuration:

```text
filters
conversation IDs
display settings
```

Never message snapshots.

Data always comes from ChatRpc.

---

# 125. Panel Integration

Do not necessarily create a permanent Chat applet if Notification Center already serves the purpose well.

Preferred architecture:

```text
Notification Center
+
Chat application badge
```

Optional Chat applet can be enabled by user.

---

# 126. Optional Chat Applet

Compact:

```text
Messages · 4

John             2
AppMage Team     2

[Open Chat]
```

Click conversation can provide inline quick reply.

No separate database.

---

# 127. Global Search Integration

OS search query:

```text
Donald build
```

may return:

```text
Contact
Donald D'Silva

Message
Donald · WhatsApp
“Build is ready…”

Conversation
AppMage Team
```

---

# 128. Global Search Privacy

Message body search should obey lock/session state.

Do not expose private message excerpts before user session is unlocked.

---

# 129. Contacts App Integration

Contact detail:

```text
John Doe

[Mail] [Message] [Call] [Schedule]

Messages

WhatsApp
Last activity 10 min ago
2 unread

Telegram
Yesterday
```

Contacts asks ChatRpc.

It does not query chat.db.

---

# 130. QuickContactCard

Shared QuickContactCard:

```text
John Doe

[Message]
  WhatsApp
  Telegram

[Call]
[Email]
[Schedule]
```

Chat provides routes.

---

# 131. Calendar Integration

Message menu:

```text
Create Event
```

Launch Calendar with optional prefill:

* conversation participants
* selected message text
* source message reference

Do not automatically interpret every date mentioned in chat as an event.

---

# 132. Mail Integration

Useful actions:

```text
Email Contact
```

or from a shared address/contact:

```text
Open in Contacts
```

Do not combine email threads into Chat's message timeline.

Mail and Chat are distinct communication domains.

---

# 133. File Manager Integration

P1 OS Share action:

```text
Right-click file
Share
  Chat
```

Then:

```text
select person/conversation
preview
send
```

Never send immediately just because user selected Share.

---

# 134. Browser Share Integration

Future:

```text
Share Page
  Chat
```

creates:

```text
URL + optional selected text
```

through standard OS Share contract.

---

# 135. Screenshot Integration

After Screenshot app captures:

```text
[Copy]
[Save]
[Share]
```

Share → Chat should open recipient/conversation chooser.

This is especially valuable in an OS-level chat implementation.

---

# 136. Deep Linking

Internal route:

```text
appmage://chat/conversation/<UUID>
```

and:

```text
appmage://chat/message/<UUID>
```

or equivalent existing AppMage app-routing mechanism.

All surfaces use canonical IDs.

---

# 137. ChatRpc

Required:

```text
ChatRpc.listConversations
ChatRpc.getConversation

ChatRpc.getMessages
ChatRpc.getMessage

ChatRpc.search

ChatRpc.sendMessage
ChatRpc.editMessage
ChatRpc.deleteMessage

ChatRpc.react
ChatRpc.removeReaction

ChatRpc.markRead
ChatRpc.markUnread

ChatRpc.setTyping

ChatRpc.setPinned
ChatRpc.setMuted
ChatRpc.setArchived

ChatRpc.getParticipants

ChatRpc.getRoutesForContact

ChatRpc.getContactCommunicationSummary

ChatRpc.getMedia

ChatRpc.downloadAttachment

ChatRpc.getSyncStatus
ChatRpc.syncNow

ChatRpc.retryMutation
```

---

# 138. Message Pagination

Never fetch entire conversation into frontend.

```text
getMessages({
  conversationId,
  before,
  after,
  limit
})
```

Use cursor-based pagination.

---

# 139. Reverse Infinite Scroll

Initial:

```text
latest ~50 messages
```

Scroll upward:

```text
load older
```

Maintain scroll anchor so viewport does not jump.

---

# 140. Incoming Messages While Scrolled Up

If user is reading old messages:

Do not force scroll to bottom.

Show:

```text
3 new messages ↓
```

Click to jump.

---

# 141. UI Event Bus

Backend emits:

```text
chat-conversation-added
chat-conversation-updated

chat-message-added
chat-message-updated
chat-message-deleted

chat-reaction-changed

chat-presence-changed
chat-typing-changed

chat-source-state-changed
chat-unread-changed
```

---

# 142. Event Payloads Must Be Small

Example:

```json
{
  "conversationId": "...",
  "messageId": "..."
}
```

Frontend re-queries canonical state when necessary.

Do not emit entire 10,000-message conversation blobs.

---

# 143. Targeted UI Updates

Hard performance rule:

A message event must update only:

* affected message
* affected conversation summary
* affected counters

Never re-render entire conversation list or message history.

This follows the browser responsiveness lesson.

---

# 144. Search Index

FTS5 should index only durable searchable text.

Do not index:

* expired messages
* view-once content after expiry
* provider secret metadata
* typing events
* presence

---

# 145. Storage Pressure

Priorities:

## Never discard automatically

* unsent messages
* drafts
* pending mutations
* message metadata
* local organizational state
* recent text history

## Can be pressure-managed

* downloaded videos
* large images
* thumbnails
* re-downloadable attachments
* derived search indexes
* waveform caches

---

# 146. Media Retention Settings

Per-user:

```text
Media downloads

Always keep
30 days
7 days
On demand
```

Per-conversation override later.

Text history should not be aggressively discarded because not every provider guarantees full history backfill.

---

# 147. Backup Integration

Critical backup state:

```text
drafts
outbox
pending mutations
pins
mute/archive preferences
local organizational state
manual Contact identity mappings
```

Message history backup should respect explicit user backup/privacy policy.

Do not silently place decrypted private chat history into cloud backup merely because Backup exists.

---

# 148. Provider Encryption vs Local Storage

Important security distinction.

WhatsApp may provide:

```text
end-to-end encrypted transport
```

Once received and decrypted by the user's device:

```text
AppMageOS local copy
```

is local user data.

Do NOT claim:

```text
"Your AppMageOS database is protected by WhatsApp end-to-end encryption."
```

That is false.

Provider security and local-at-rest protection are separate.

---

# 149. Security Indicator

Conversation info may show:

```text
Provider security
End-to-end encrypted by WhatsApp
```

with explanatory detail.

Do not display generic padlock implying stronger guarantees than we provide.

---

# 150. Message Rendering Security

All incoming message text is untrusted.

Never:

```text
innerHTML = providerMessage
```

Render as text.

Supported formatting must be parsed through a controlled renderer.

---

# 151. Rich Formatting

If providers support markdown-like features:

normalize to limited AST:

```text
text
bold
italic
code
link
mention
```

Render controlled components.

No arbitrary provider HTML.

---

# 152. URLs

Validate schemes.

Normal allowed:

```text
https:
http:
mailto:
tel:
```

Provider-supplied exotic URLs require explicit handlers.

---

# 153. Images

Decode through safe image pipeline.

Apply:

* file size limits
* pixel dimension limits
* decompression limits
* malformed image rejection

Do not trust MIME alone.

---

# 154. SVG

Do not render arbitrary remote SVG in a trusted WebView context.

Rasterize safely or block according to existing AppMageOS file policy.

---

# 155. WhatsApp Bridge Security

The bridge MUST NOT receive:

* general Keyring API
* Contacts DB path
* Chat DB path
* arbitrary filesystem access
* AppMage BaseRpc
* `os-cfg`
* shell execution capability

Only its narrow bridge contract.

---

# 156. WhatsApp Session State

Per-account session state remains isolated.

Bridge compromise of:

```text
WhatsApp account A
```

must not expose:

```text
Gmail credentials
Drive credentials
WhatsApp account B
mail database
calendar database
os-cfg
```

---

# 157. Bridge Dependency Policy

Baileys:

* exact version pin
* committed lockfile
* no runtime `npm install`
* no remote code/plugin loading
* dependency audit
* separate update package
* sandboxed process

---

# 158. Group Security

Group participants, descriptions and invitation links are untrusted data.

Never automatically follow:

```text
group invitation URLs
```

or execute embedded links.

---

# 159. Clipboard Security

Copying message:

```text
plain text
```

by default.

Do not place hidden HTML/provider metadata onto clipboard unless needed.

---

# 160. Notification Reply Security

Quick reply must be bound to:

```text
conversation UUID
```

from the notification.

User must never accidentally reply to a different channel due to Contact aggregation.

---

# 161. `os-cfg`

Canonical commands eventually:

```text
os-cfg chat sources

os-cfg chat conversations
os-cfg chat unread

os-cfg chat search "build"

os-cfg chat get <conversation-id>

os-cfg chat messages <conversation-id>

os-cfg chat send <conversation-id> "Hello"

os-cfg chat react <message-id> "👍"

os-cfg chat mark-read <conversation-id>
```

Implemented today (one definition for os-cfg and the Assistant's `os chat`,
`system-ui-server/src/server/ai/commands/cli/chat.js`): `chat list
[--unread] [--archived] [--source ID]`, `chat messages`, `chat search`, `chat send`
and `chat resync <sourceId>`. To message a person by name, `contacts message`.

---

# 162. Agent Permissions

Separate:

```text
chat.list
chat.read
chat.search

chat.send
chat.reply

chat.react

chat.edit-own
chat.delete-own

chat.attachments.read
chat.attachments.send

chat.group.manage
```

Reading messages does NOT automatically grant sending.

---

# 163. Contact Permission Separation

Agent:

```text
contacts.read
```

does not automatically grant:

```text
chat.read
```

Contact data and conversation content have different sensitivity.

---

# 164. Agent Route Resolution

Agent may request:

```text
message John
```

Resolution:

```text
Contacts
   ↓
available chat routes
```

If ambiguous:

```text
John has WhatsApp and Teams conversations.
```

Agent must choose or policy must explicitly define preferred route.

Never silently choose based solely on last activity.

---

# 165. Agent Sending Safety

Expose conversation ID and channel in confirmation/result:

```text
Sent to John Doe
via WhatsApp
```

Avoid channel ambiguity.

---

# 166. Initial Chat Provider Contract

Every provider implements approximately:

```text
ChatProvider
------------

connect()
disconnect()

getCapabilities()

listConversations()

initialSync()
incrementalSync(cursor)

backfillConversation(conversation, cursor)

sendMessage()
editMessage()
deleteMessage()

react()
removeReaction()

markRead()

sendTyping()

downloadMedia()
uploadMedia()

getParticipants()

createGroup()
updateGroup()
leaveGroup()

normalizeConversation()
normalizeIdentity()
normalizeMessage()

subscribeEvents()
```

Methods may be unsupported according to capability declarations.

---

# 167. Realtime Provider Contract

Provider emits normalized events:

```text
conversation-created
conversation-updated

message-created
message-updated
message-deleted

receipt-updated
reaction-updated

typing-changed
presence-changed

participant-changed

connection-changed
```

UnifiedChatService handles persistence and OS fan-out.

---

# 168. Provider Must Not Write Chat DB

Provider adapter returns canonical data.

UnifiedChatService performs storage transactions.

This maintains one ownership layer.

---

# 169. Source Failure

If WhatsApp disconnects:

Existing conversations remain readable.

UI:

```text
WhatsApp reconnecting…
```

Do not blank the inbox.

---

# 170. Authentication Failure

If account session expires:

```text
WhatsApp
Relink required

[Reconnect]
```

This goes through Online Accounts.

Chat does not create a second pairing/login workflow.

---

# 171. Account Pause

Paused source:

* stop connection
* stop sync
* stop sends
* retain local conversations/history
* queued sends remain paused

UI may show:

```text
Account paused
```

---

# 172. Account Removal

Before removal:

If unsent messages exist:

```text
3 messages haven't been sent.

[Cancel]
[Remove Anyway]
```

Removing source:

* terminate bridge/provider
* delete provider auth/session state
* remove source data according to user choice/policy
* preserve unrelated providers
* preserve Contacts

Remote safety invariant:

* account removal, local cache cleanup, and source removal never delete remote
  contacts, messages, or conversations
* unlinking/revoking a provider session is a separate explicit action
* remote message deletion requires one exact provider message key and can never
  accept a conversation/thread identifier as a substitute
* the user chooses whether the local SQLite archive and blobs are retained

---

# 173. Local Conversation Metadata

Local:

```text
pin
mute
archive
desktop shortcut
widget assignment
draft
```

should remain AppMageOS metadata.

Provider removal destroys references that can no longer function.

---

# 174. Call Integration

Do not hardwire Chat into SIP.

Conversation/contact may expose:

```text
Call
```

through Contact communication routes.

Later:

```text
SIP VoipService
provider-native call adapter
```

can resolve the correct method.

---

# 175. WhatsApp Call

Until supported safely:

Do not show:

```text
WhatsApp Call
```

merely because it exists in the official app.

Only advertise capabilities actually implemented by AppMageOS.

---

# 176. Communication Intent API

Long-term shared OS contract:

```text
communicate(contactId, intent)
```

Intent:

```text
message
email
call
schedule
```

Then OS resolves appropriate service.

Chat contributes messaging routes.

---

# 177. Performance Requirements

All canonical chat SQLite calls execute on the dedicated `sqlite-worker.js` worker. An `async` API backed by `DatabaseSync` on the server thread is not acceptable: Promise-shaped synchronous work still freezes the desktop during history ingestion and search.

Opening Chat:

```text
local DB
→ visible conversation list immediately
```

No network dependency.

Conversation change:

```text
targeted DOM updates
```

No full list rebuild.

Scrolling should remain 60fps where hardware permits.

---

# 178. Virtualization

Conversation list with thousands of chats:

virtualize.

Message history:

virtualize older off-screen message DOM where necessary.

Do not keep 100,000 message nodes alive.

---

# 179. Background Provider Work

Routine realtime activity stays invisible.

Initial sync must use bounded concurrency. In particular, profile-photo and
media fetches must run through rate-limited queues; never start one network
request per contact or message. SQLite work that can scale with the complete
Contacts, Mail, or Chat dataset must run off the session server's main event
loop, and app opening must not trigger full-table rewrites or full-dataset sorts.

Global Task Runner only for:

* initial large history import
* long media export
* bulk media download
* provider repair/rebuild

Normal message receipt is not a “task.”

---

# 180. First Sync UX

Optional subtle state:

```text
WhatsApp
Syncing older messages…
```

Chat remains usable.

Global Task Runner may show detailed progress for large backfill.

---

# 181. Sync Repair

If provider state becomes inconsistent:

```text
Repair source
```

must reconcile provider data without deleting:

* drafts
* unsent mutations
* local pins
* local mute state
* canonical Contacts relationships

---

# 182. Conversation Tombstones

Deleted/vanished provider conversations should not instantly destroy deep links.

Maintain temporary redirects/tombstones where required.

Desktop shortcuts can show:

```text
Conversation no longer available
```

rather than silently opening something else.

---

# 183. Stable Conversation IDs

AppMageOS conversation UUID remains stable across:

* reconnect
* user-server restart
* provider sync
* title changes
* group avatar changes

Provider IDs are implementation detail.

---

# 184. Stable Message IDs

Same principle.

Message edits do not create new AppMageOS IDs.

---

# 185. Conversation Rename

Group title may change remotely.

Canonical conversation:

```text
same UUID
new title
```

Widgets/shortcuts update automatically.

---

# 186. Avatar Updates

Conversation/contact avatar update:

```text
blob update
event notification
targeted UI refresh
```

No full view reload.

---

# 187. Message Forwarding

Forward UX:

```text
Forward to…
```

opens unified Contact/conversation picker.

Provider capability determines whether true provider forward semantics or new-message send is used.

Preserve `"forwarded"` indication where provider exposes it.

---

# 188. Cross-Provider Forward

Allow:

```text
WhatsApp message
→ send content to Telegram
```

only as a new explicit share/forward action.

Do not pretend it remains the same provider message.

Attachments are re-uploaded through target provider.

---

# 189. Cross-Provider Reply Is Forbidden

A reply to:

```text
WhatsApp Message A
```

cannot become:

```text
Teams reply
```

Reply semantics are conversation-scoped.

User must explicitly switch channel and create a new message.

---

# 190. Starred / Saved Messages

AppMageOS may support local:

```text
Saved
```

state independent of provider.

This creates a unified:

```text
Saved Messages
```

view across channels.

Very useful.

---

# 191. Saved View

```text
Saved

John · WhatsApp
Server credentials are in...

AppMage Team · Teams
Roadmap link...
```

Local star never changes provider unless deliberately mapped later.

---

# 192. Message Notes / Tags

Do not implement initially.

Could become useful later but avoid bloating core messaging semantics.

---

# 193. Accessibility

Required:

* keyboard navigation
* screen-reader labels
* visible focus states
* message sender announced
* unread state semantics
* accessible reaction controls
* non-color-only channel differentiation

---

# 194. Keyboard Shortcuts

Suggested:

```text
Ctrl+N        New message

Ctrl+K        Conversation search / quick switch

Ctrl+F        Search current conversation

Ctrl+Enter    Send if enabled by preference
Enter         Send or newline according to preference

Esc           close panel/reply mode

Alt+↑/↓       previous/next conversation
```

Respect text editor focus.

---

# 195. Responsive Window Behavior

Large:

```text
sidebar + conversation list + message pane
```

Medium:

```text
conversation list + message pane
```

Small:

```text
single pane navigation
```

Do not make Chat unusable when tiled narrow.

---

# 196. Conversation Info Side Panel

Desktop large-screen:

```text
[Info]
```

opens right side panel without replacing thread.

Content:

* Contact/group info
* channel
* notification state
* participants
* media/files/links
* security info
* disappearing-message status

---

# 197. Contact Merge Handling

If Contacts merges:

```text
John WhatsApp
+
John Telegram
```

Chat conversations remain separate.

Their:

```text
contact_id
```

updates to common Contact.

People view then groups them automatically.

---

# 198. Contact Split Handling

If Contacts separates incorrectly merged people:

Chat mappings recalculate.

No conversation IDs change.

---

# 199. Interaction Data

Chat contributes to Contacts:

```text
last_interaction_at
interaction frequency
```

not full message bodies.

This improves:

* Contacts ranking
* People widget
* recipient autocomplete

---

# 200. Final Architectural Invariant

The architecture must remain:

```text
                         Accounts Authority
                                 │
                                 ▼
                        Provider Adapters
                                 │
          ┌──────────────────────┼───────────────────────┐
          │                      │                       │
       WhatsApp               Telegram                Teams
          │                      │                       │
          └──────────────────────┼───────────────────────┘
                                 ▼
                         UnifiedChatService
                                 │
                           Canonical DB
                                 │
       ┌───────────────┬─────────┼─────────┬──────────────┐
       ▼               ▼         ▼         ▼              ▼
    Chat App      Notifications Contacts  Widgets      Global Search
       │               │         │         │
       │               │      People       │
       │               │      Widget       │
       └───────────────┴─────────┼─────────┘
                                 │
                               os-cfg
                                 │
                              AI Agents
```

One canonical message.

One canonical conversation.

One canonical person identity relationship.

Provider context always preserved.

---

# 201. Implementation Order

## Phase 1 — Canonical DB

Implement:

```text
chat_sources
chat_identities
conversations
conversation_participants

messages
message_parts

chat_blobs

message_reactions
message_receipts

chat_drafts
chat_mutations
```

plus FTS.

---

## Phase 2 — UnifiedChatService

Implement:

```text
conversation queries
message queries
search

unread state
pins
mute
archive

drafts

message ingest
message mutation queue

Contact resolution

event bus
```

without frontend dependency.

---

## Phase 3 — WhatsApp Adapter

Connect existing sandbox bridge.

Prove:

```text
connect
disconnect

conversation discovery

incoming text
outgoing text

groups

replies

attachments

receipts

reactions

deletions

reconnect

initial sync/history where available
```

Only implement features verified working through the bridge.

---

## Phase 4 — Reliability

Prove:

```text
offline queue
reconnect

duplicate prevention

uncertain send reconciliation

user-server restart

bridge restart

AppMageOS reboot

account pause/resume
```

before elaborate UI.

---

## Phase 5 — Core Chat UI

Implement:

```text
Unified Inbox

conversation list

message timeline

composer

replies

attachments

reactions

search

group info
```

---

## Phase 6 — Person-Level Unification

Implement:

```text
Contacts mapping

People mode

channel selector

QuickContactCard integration

new-message route chooser
```

This is where AppMageOS differentiates itself from standalone messaging clients.

---

## Phase 7 — OS Integration

Connect:

```text
Notifications
Quick Reply

People widget

desktop Contact shortcuts

conversation shortcuts

Chat widget

global search

app badge

Calendar create-event flow

Files Share flow

Screenshot Share flow
```

through ChatRpc only.

---

## Phase 8 — `os-cfg`

Implement canonical agent operations with explicit permissions.

---

# 202. Acceptance Tests

Do not call Chat ready until these pass.

## Account / Backend

* WhatsApp account connects
* bridge restart reconnects
* user-server restart reconnects
* OS reboot reconnects
* paused account stops provider activity
* resumed account reconnects

---

## Incoming Message

* message arrives while Chat app closed
* stored locally
* notification appears
* opening Chat shows same canonical message
* no duplicate after reconnect

---

## Quick Reply

* reply from notification
* appears instantly locally
* provider receives exactly one message
* conversation state updates

---

## Offline Send

* disconnect network
* send 3 messages
* all appear queued
* reconnect
* messages arrive remotely in correct order
* no duplicates

---

## Uncertain Send

* interrupt connection after provider receives message but before local ACK
* AppMageOS reconciles
* does not send duplicate

---

## Conversation List

* unread count correct
* pinned conversation stable
* muted conversation behavior correct
* source labels correct

---

## Contacts

* WhatsApp peer resolves to Contact
* Contact avatar/name update changes Chat display
* Contact merge groups channels under one person
* Contact split separates them

---

## Person Unification

John has:

```text
WhatsApp
Telegram test provider
```

Both appear under John.

Histories remain distinct.

Reply from WhatsApp view goes only through WhatsApp.

---

## Attachments

* image received
* safe thumbnail
* full download works
* AV scanning works
* suspicious file blocked
* storage pressure stops prefetch

---

## Replies

* quoted message displays
* reply maps correctly
* provider reply relation preserved

---

## Reactions

* local reaction appears optimistically
* provider acknowledgement arrives
* remote reaction arrives
* duplicate reaction events do not duplicate UI

---

## Edit/Delete

* provider-supported operations work
* unsupported operations are absent from UI
* remote edit updates same canonical message UUID

---

## Receipts

* sent
* delivered
* read

transition correctly without message duplication.

---

## Disappearing Message

* expiry honored locally
* removed from FTS
* expired media removed
* backup does not resurrect it

---

## View Once

* content is not permanently retained contrary to provider semantics

---

## Search

* searches across providers
* clicking result jumps to exact message
* deleted/expired content absent

---

## Widget

* People widget unread counts update live
* Chat widget updates live
* no widget reload required

---

## Desktop Shortcut

* conversation shortcut opens correct canonical conversation
* provider title/avatar update updates shortcut
* unread badge updates

---

## Notification

* notification grouped by conversation
* mute suppresses
* lock-screen privacy honored

---

## Global Search

* contact result
* conversation result
* message result
* correct deep links

---

## `os-cfg`

* search
* unread
* conversation retrieval
* send
* explicit permission enforcement

---

# 203. Explicit Anti-Patterns

Implementations MUST NOT do any of these.

### ❌ Separate WhatsApp UI architecture

WhatsApp is a provider, not the Chat product.

### ❌ One giant provider-agnostic fake thread

Do not intermix John's WhatsApp and Teams history as though they were one conversation.

### ❌ Provider credentials in frontend

Never.

### ❌ Provider JSON throughout application

Normalize at adapter boundary.

### ❌ Provider writes directly to chat.db

UnifiedChatService owns persistence.

### ❌ Widget database

No:

```text
people-chat.json
chat-widget.db
```

### ❌ Notification-specific message store

Notifications reference canonical IDs.

### ❌ Blind message retry

Must support uncertain-send reconciliation.

### ❌ Infinite media downloads

Respect demand/storage pressure.

### ❌ HTML message injection

Render safe structured content.

### ❌ Cross-provider reply

Reply stays channel-scoped.

### ❌ Full UI re-render on every incoming message

Patch only affected DOM.

### ❌ Treat every provider capability as universal

Capability model is mandatory.

---

# 204. Final User Experience Goal

The user should think:

> “I want to talk to John.”

not:

> “Which messaging application do I open?”

AppMageOS answers:

```text
John
│
├── WhatsApp
├── Telegram
└── Teams
```

The user chooses the appropriate communication context when necessary.

Once inside that conversation, AppMageOS remembers and preserves it.

At the same time:

```text
notifications
search
Contacts
People widget
desktop shortcuts
Chat widget
sharing
agents
```

all understand the same canonical person and conversation identities.

That is genuine unification:

**unified without destroying context.**

---

# 205. Product Differentiator

Traditional systems organize communications around applications:

```text
WhatsApp app
Teams app
Telegram app
Mail app
Calendar app
```

AppMageOS should organize communication around:

```text
PEOPLE
CONVERSATIONS
INTENT
```

Applications become presentation surfaces over OS services.

A desktop Contact can therefore become a first-class object:

```text
John Doe

Message
  WhatsApp
  Telegram

Call

Email

Schedule
```

A People widget can surface who matters now.

A notification can reply without launching an app.

Search can locate a person, conversation or message regardless of provider.

An AI agent can interact with the exact same canonical datasets through explicit permissions.

That is the experience the architecture should optimize for.
