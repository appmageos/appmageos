---
title: Unified Online Accounts and Multi-Provider Communication Engines
description: Architectural specification for per-user online account orchestration, Keyring secret isolation, OAuth2 PKCE lifecycle, and the 4 unified communication engines (Mail, Calendar, Contacts, Chat, VoIP).
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Unified Online Accounts and Multi-Provider Communication Engines

## 1. Architectural Authority & Scope

AppMageOS provides a native, desktop-wide **Unified Online Accounts System** that aggregates third-party cloud identities, email services, calendar schedules, address books, instant messaging streams, and telephony endpoints into a coherent, single-pane user experience.

### Key Architectural Tenets
1. **Per-User Profile Isolation**:
   Unlike administrator-scoped storage pools (`StorageAccountService`), communication and identity accounts belong strictly to the logged-in user session (`UID`). Configuration is stored in `$HOME/.config/appmage/accounts.json`.
2. **Zero Plaintext Secrets on Disk**:
   `accounts.json` contains only public metadata (account IDs, labels, usernames, service flags, sync intervals). All sensitive credentials (OAuth `access_token`, `refresh_token`, PKCE session state, IMAP/SMTP passwords, and E2EE session keys) are delegated to the local OS Keyring (`KeyringService`).
3. **`os-cfg`-First Programmability**:
   Every capability is fully queryable and scriptable via typed RPC interfaces (`AccountRpc`, `MailRpc`, `CalendarRpc`, `ContactsRpc`, `ChatRpc`) and controllable through `os-cfg`.
4. **Fault-Tolerant Circuit Breakers**:
   Each capability per account maintains an independent health state machine (`connected`, `degraded`, `action_required`, `offline`). A failure in one service (e.g. expired calendar token) does not crash unified apps or cascade to other services.
5. **Platform Capability Offline Integration**:
   Subscribes directly to `PlatformCapabilityService` (`platform-state-changed`). Network drops suspend background polling cleanly, store outbound drafts in an offline queue, and resume synchronization immediately upon reconnection.

---

## 2. Modular Provider Plugin Framework

All account providers derive from a canonical base class, enabling atomic addition of new providers without altering core services or UI components.

```
                  ┌─────────────────────────────────┐
                  │      BaseAccountProvider        │
                  └────────────────┬────────────────┘
                                   │ (implements)
     ┌─────────────────────────────┼─────────────────────────────┐
     │                             │                             │
┌────┴────────────┐       ┌────────┴────────┐           ┌────────┴────────┐
│ GoogleProvider  │       │MicrosoftProvider│           │WhatsAppBridge   │
└─────────────────┘       └─────────────────┘           └─────────────────┘
┌─────────────────┐       ┌─────────────────┐           ┌─────────────────┐
│ NextcloudProvider│      │ ImapSmtpProvider│           │SignalBridge     │
└─────────────────┘       └─────────────────┘           └─────────────────┘
┌─────────────────┐       ┌─────────────────┐           ┌─────────────────┐
│CalDavCardDavProv│       │ SipVoipProvider │           │TelegramBridge   │
└─────────────────┘       └─────────────────┘           └─────────────────┘
                                   │ (auto-registered)
                  ┌────────────────┴────────────────┐
                  │    AccountProviderRegistry      │
                  └─────────────────────────────────┘
```

### Provider Contract Interface (`BaseAccountProvider`)
Every provider class implements:
- `static id`, `static name`, `static icon`, `static category`, `static supportedServices`, `static authType`: Provider descriptor constants.
- `getAuthSpec()`: Defines whether authentication uses `oauth2`, `qr_pairing`, or parameterized `credentials` fields.
- `validateCredentials(creds)`: Validates format and presence of required fields.
- `verifyConnection(account, creds)`: Tests live provider connectivity and reports per-service health.
- `refreshToken(account, creds)`: Performs non-blocking token renewal.
- `toCanonicalMail / toProviderMail`: Normalizes MIME/RFC 822 messages to unified message schemas.
- `toCanonicalEvent / toProviderEvent`: Normalizes iCalendar / Graph events to unified calendar schemas.
- `toCanonicalContact / toProviderContact`: Normalizes vCard / People items to unified contact schemas.
- `toCanonicalMessage / toProviderMessage`: Normalizes chat packets to unified conversation streams.

Calendars are not written in the providers: `accounts/calendars/` has one class
for CalDAV (also Nextcloud) and one for Microsoft Graph, and
`provideCalendars(provider, calendars)` gives a provider every call that
`UnifiedCalendarService` makes, with what the account does about guests
(`guestNotices`). A provider that lists `calendar` in `supportedServices` and
can't read calendars fails its sync visibly; it is never skipped.

### Provider Catalog
| Category | Provider | ID | Auth Mechanism | Supported Services |
|---|---|---|---|---|
| **Email & Productivity** | **Google** | `google` | OAuth2 PKCE | Mail, Calendar, Contacts, Chat, Drive |
| **Email & Productivity** | **Microsoft 365** | `microsoft` | OAuth2 PKCE (MS Graph) | Mail, Calendar, Contacts, Chat, OneDrive |
| **Email & Productivity** | **Nextcloud** | `nextcloud` | WebDAV / App Password | Files, Calendar, Contacts, Chat |
| **Standard Protocols** | **Standard Email** | `imap_smtp` | Password / App Password | Mail (IMAP/SMTP with SSL/TLS) |
| **Standard Protocols** | **CalDAV / CardDAV** | `caldav_carddav` | Basic or Digest sign-in over TLS | Calendar, Contacts |
| **Messaging & Chat** | **WhatsApp** | `whatsapp` | Multi-Device QR Pairing | Chat (Protobuf / E2EE Bridge) |
| **Messaging & Chat** | **Signal** | `signal` | Companion Device Linking | Chat (Signal Protocol) |
| **Messaging & Chat** | **Telegram** | `telegram` | Phone Code / QR Auth | Chat (MTProto Protocol) |
| **VoIP & Telephony** | **VoIP / PBX** | `sip_voip` | SIP Digest Authentication | VoIP Telephony (SIP / WebRTC) |
| **AI Providers** | **OpenAI** | `openai` | API Key | LLM, Embeddings, STT, TTS, Tools |
| **AI Providers** | **Anthropic** | `anthropic` | API Key | LLM (Claude) |
| **AI Providers** | **Google Gemini** | `gemini` | API Key | LLM, Multimodal |
| **AI Providers** | **DeepSeek** | `deepseek` | API Key | LLM (Chat & Reasoner) |
| **AI Providers** | **Groq** | `groq` | API Key | Fast LLM, STT |
| **AI Providers** | **OpenRouter** | `openrouter` | API Key | Unified Multi-Model LLM Routing |
| **AI Providers** | **ElevenLabs** | `elevenlabs` | API Key | High-Fidelity TTS & Voice Cloning |
| **AI Providers** | **Deepgram** | `deepgram` | API Key | Realtime Streaming STT |
| **Cloud Storage** | **Amazon S3 / S3-Compat** | `s3-storage` | Access/Secret Key | Object Storage, Cloud Drives, Sync, Backup |
| **Cloud Storage** | **Backblaze B2** | `backblaze-b2` | Key ID / App Key | Object Storage, Cloud Drives, Sync, Backup |
| **Developer Tools** | **Claude Code CLI** | `claude-code` | CLI Session Runtime | Coding Agent, MCP Tool Bridge |
| **Developer Tools** | **Codex CLI** | `codex-cli` | CLI Session Runtime | Coding Agent, Shell Terminal |
| **Developer Tools** | **Antigravity CLI** | `antigravity-cli` | CLI Session Runtime | Coding Agent, System Automation |

---

## 3. Authentication & Keyring Security Architecture

### Real OAuth2 Authorization & PKCE Protocol
For OAuth2 providers (Google, Microsoft, Nextcloud), authentication utilizes OAuth2 Authorization Code Grant with Proof Key for Code Exchange (PKCE, RFC 7636):

OAuth application credentials are private build inputs, never repository
content. AppMageOS keeps them in the Git-ignored OS-local file
`.secrets/online-accounts.env` -- one OAuth application shared by the dev
and release profiles; a profile-specific
`.secrets/online-accounts.<profile>.env` still overrides it when present.
A dev or release build fails before image construction unless the resolved
file defines exactly one `APPMAGE_GOOGLE_CLIENT_ID` and
`APPMAGE_GOOGLE_CLIENT_SECRET`; it installs that file as
`/etc/appmage/online-accounts.env` with mode `0600`, owned by root, in the
image too. A file under `/etc` or `/var` named like a secret that every account
can read fails the build (`scripts/check-staged-image-tree.py`).
`just sync` is deliberately dev-only and provisions only the dev file. The
`user-session-server@.service` imports the installed file before changing to
the session UID; the server takes the secret out of its environment at once
([What a started program gets](privilege-elevation-and-root-execution.md#what-a-started-program-gets)). The
AppMageOS sign-in is an installed application in OAuth terms: whoever has the image can read this file, so
the client secret proves nothing about who is asking. What protects a sign-in is PKCE, the one-use `state`
and the loopback redirect, and nothing may be granted because a request carries the client secret.
The provider catalog may expose the public client ID but never
returns the client secret. User OAuth tokens remain in Keyring and are never
image inputs.

A provider whose app registration doesn't exist yet reports it
(`unavailableReason()`: `{ code, text }`). `listProviders()` then has
`available: false` with that reason, Settings shows the text at the provider,
and a sign-in is refused with the code. Microsoft is in this state in a build
without an app ID ([Developer Secrets](../../developer/getting-started/developer-secrets.md#microsoft-accounts)).

What a person should know before the sign-in comes from `signInNote()` (a
translation key, `signInNote` in `listProviders()`). Settings shows it at the
sign-in and again when access was refused or the sign-in took too long. Microsoft
uses it: an organization may leave the approval to its administrator, and
Microsoft may then show its own page without sending an answer back. The codes in
Microsoft's texts (`AADSTS…`) are not read: Microsoft says that they change.
An account keeps the ID of the app it signed in with (`credentials.clientId`), and
its renewals name that one.

Requests to an account's server go through `accounts/accountHttp.js`: https, or
http on the local network only; redirects are not followed; an answer from 400
up is an error with `.status`, and no answer is an error without one. Microsoft
Graph is reached only through `accounts/MicrosoftGraph.js`, shared by Mail,
Calendar and Contacts. It renews the sign-in once for several requests, keeps
the refresh token Microsoft sends with each renewal, sends the sign-in to no
other server, waits a few seconds at most when asked to, and never repeats a
POST whose answer is missing.

1. **Client Initiation (`AccountRpc.startOAuthFlow`)**:
   - Generates a cryptographically random 32-byte `code_verifier` and SHA-256 `code_challenge` (`base64url`).
   - Generates a unique `state` nonce and keeps the pending session in the account's own service process, for at most 10 minutes and one use.
   - The callback listener on the loopback interface runs only while a sign-in is pending. A request whose `state` is not one of those sign-ins gets an error and changes nothing.
   - Returns the provider's authorization URL configured with all required service scopes.
2. **User Consent & Browser Handshake**:
   - The desktop opens a secure browser window (`window.open(authUrl, "oauth_popup")`).
   - The user authenticates and grants consent on the provider's official domain.
3. **Token Exchange (`AccountRpc.completeOAuthFlow`)**:
   - The authorization `code` is returned (via redirect listener or user callback paste).
   - `UserAccountService` performs an HTTPS POST exchange against the provider's `tokenUrl` with the PKCE `code_verifier`.
   - `UserAccountService` queries the provider's `/userinfo` or `/me` endpoint to retrieve verified email, display name, and avatar.
   - Tokens (`access_token`, `refresh_token`, expiration timestamps) are immediately encrypted into the OS Keyring.

### Keyring Secret Storage
Secrets are never written to the filesystem. When an account is created:
```json
// Encrypted in KeyringService under "account_<accountId>"
{
  "accessToken": "ya29.a0AfH6SMB...",
  "refreshToken": "1//04e9...",
  "expiresAt": 1756040400000,
  "password": null,
  "sessionKeys": {}
}
```

---

## 4. The 4 Unified Communication Engines

```
┌────────────────────────────────────────────────────────────────────────┐
│                        AppMageOS Unified Desktop                       │
├───────────────────┬────────────────────┬───────────────────────────────┤
│   Unified Mail    │  Unified Calendar  │   Unified Contacts & Chat     │
└─────────┬─────────┴──────────┬─────────┴───────────────┬───────────────┘
          │                    │                         │
┌─────────┴─────────┐┌─────────┴─────────┐┌──────────────┴───────────────┐
│UnifiedMailService ││UnifiedCalendarSvc ││UnifiedContactsSvc/ChatService│
└─────────┬─────────┘└─────────┬─────────┘└──────────────┬───────────────┘
          │                    │                         │
          └────────────────────┼─────────────────────────┘
                               │
                ┌──────────────┴──────────────┐
                │     UserAccountService      │
                │ ┌─────────────────────────┐ │
                │ │  PlatformCapabilitySvc  │ │
                │ │ (Online/Offline State)  │ │
                │ └─────────────────────────┘ │
                │ ┌─────────────────────────┐ │
                │ │     KeyringService      │ │
                │ │  (Encrypted Creds/Keys) │ │
                │ └─────────────────────────┘ │
                └─────────────────────────────┘
```

### 1. Unified Mail Engine (`UnifiedMailService` / `MailRpc`)
- **Virtual Aggregation**: Generates unified inboxes (`All Inboxes`, `All Starred`, `All Drafts`, `All Archive`, `All Trash`) across all connected email providers.
- **Conversation Threading**: Groups messages into conversation threads (`groupByThread: true` with RFC 5322 `In-Reply-To`/`References` and normalized subject hashing) with inline multi-message expansion and trimming of quoted trails (`•••`).
- **Thread & Message Deletion**: Supports conversation-level trashing/permanent deletion (`deleteThread`) across detail, list hover, and bulk actions, as well as per-message deletion.
- **Fast Incremental Sync (<200ms)**: Leverages `knownIds` tracking to fetch full message payloads only for newly arrived messages.
- **Live In-Thread Arrival & Desktop Notifications**: Socket event `mail-changed` updates open threads in real time while `OSNotificationService.addNotification` emits instant desktop notifications.
- **Offline Outbox**: When the system is offline, emails sent by the user are validated and stored in a durable local outbox. When `PlatformCapabilityService` signals network recovery, outbox messages are automatically dispatched.
- **Full-Text Indexing**: SQLite FTS5 full-text search across subject lines, sender/recipient headers, and message bodies.

### 2. Unified Calendar Engine (`UnifiedCalendarService` / `CalendarRpc`)
- **Schedule Aggregation**: Merges multiple calendars (Google Calendar, Outlook Calendar, Nextcloud CalDAV) into a unified time matrix.
- **Date Window Queries**: High-performance window queries (`getEvents({ startDate, endDate })`).
- **Meeting RSVP Handshake**: Sends standard RFC 5546 iTIP / iCalendar response packets (`accepted`, `declined`, `tentative`).

### 3. Unified Contacts Engine (`UnifiedContactsService` / `ContactsRpc`)
- **Cross-Provider Deduplication**: Matches contacts across diverse sources (e.g. Google Contacts, Microsoft People, WhatsApp) by normalized email addresses and E.164 phone numbers.
- **OS-Wide Autocomplete Provider**: Powers instant search suggestions across Mail compose fields, Chat new conversation dialogs, and the OS Spotlight Launcher.

### 4. Unified Chat Engine (`UnifiedChatService` / `ChatRpc`)
- **Consolidated Conversation Streams**: Aggregates chat threads across WhatsApp, Signal, Telegram, Microsoft Teams, and Google Chat into a single chronological message stream.
- **Desktop Quick Reply**: Exposes unified `sendMessage` and `quickReply` methods invoked by system notification actions and desktop overlay applets.

---

## 5. Circuit Breakers & Health Management

To prevent fault states or UI freezes when a third-party service revokes credentials or throttles requests:
1. **Per-Service Health State Machine**:
   - `connected`: Active synchronization and valid credentials.
   - `degraded`: Transient network issues or rate limiting; service retries with exponential backoff.
   - `action_required`: OAuth token revoked, expired refresh token, or permission scope missing; non-intrusive alert badge presented in Settings.
   - `offline`: Platform network unavailable; sync workers sleep cleanly without emitting errors.
2. **Non-Blocking Background Refresh**:
   - `UserAccountService` runs an unref'd timer checking token expiration every 15 minutes.
   - Tokens expiring within 10 minutes are refreshed in the background before API calls occur.

---

## 6. RPC Interface Reference

| RPC Method | Parameters | Return Type | Description |
|---|---|---|---|
| `AccountRpc.listAccounts` | `None` | `Array<Account>` | Lists all configured accounts with live service health states. |
| `AccountRpc.getProviderCatalog` | `{ category?, service? }` | `{ categories, providers }` | Returns available providers and their auth specifications. |
| `AccountRpc.startOAuthFlow` | `{ providerId, redirectUri? }` | `{ authUrl, state, codeVerifier }` | Initiates OAuth2 PKCE authorization flow. |
| `AccountRpc.completeOAuthFlow` | `{ providerId, code, state? }` | `Account` | Exchanges authorization code for tokens and registers account. |
| `AccountRpc.addAccount` | `{ providerId, label, username, credentials, ... }` | `Account` | Registers a new account with Keyring credential encapsulation. |
| `AccountRpc.testConnection` | `{ accountId }` | `{ healthy, status, services }` | Validates live connection and health. |
| `AccountRpc.syncNow` | `{ accountId, serviceType? }` | `{ success, timestamp }` | Triggers immediate sync pass. |
| `AccountRpc.removeAccount` | `{ accountId }` | `{ success }` | Revokes remote tokens and deletes Keyring credentials. |
| `MailRpc.getInboxes` | `None` | `Array<Inbox>` | Returns list of real and virtual inboxes. |
| `MailRpc.getMessages` | `{ folderId?, accountId?, search?, limit?, offset?, groupByThread? }` | `Array<MailMessage>` | Returns paginated unified messages or grouped conversation threads. |
| `MailRpc.getMessage` | `{ messageId }` | `MailMessage` | Returns detailed message payload. |
| `MailRpc.getThread` | `{ threadId }` | `Array<MailMessage>` | Returns all messages in a conversation thread. |
| `MailRpc.deleteThread` | `{ threadId, permanent? }` | `{ success }` | Trashes or permanently deletes an entire conversation thread. |
| `MailRpc.deleteMessage` | `{ messageId, permanent? }` | `{ success }` | Trashes or permanently deletes an individual email. |
| `MailRpc.sendMail` | `{ accountId, to, subject, body, cc?, bcc?, attachments? }` | `{ success, messageId }` | Dispatches mail or queues in outbox. |
| `CalendarRpc.getEvents` | `{ startDate, endDate, accountId? }` | `Array<CalendarEvent>` | Returns aggregated calendar events. |
| `CalendarRpc.rsvp` | `{ eventId, response }` | `{ success }` | Submits RSVP response to meeting organizer. |
| `ContactsRpc.autocomplete` | `{ query, limit? }` | `Array<Contact>` | Returns matching contacts for autocomplete. |
| `ChatRpc.getConversations` | `{ accountId?, unreadOnly? }` | `Array<ChatConversation>` | Returns unified conversation threads. |
| `ChatRpc.sendMessage` | `{ conversationId, text, attachments? }` | `{ success, messageId }` | Sends instant message to provider stream. |

---

## 7. Verification & Automated Tests

All functionality is tested under `subsystems/web-runtime/apps/system-ui-server/tests/`:
- `tests/online-accounts.test.js`:
  - Validates provider registration and category indexing across all 9 providers.
  - Tests bidirectional data normalization (`toCanonical*` / `toProvider*`).
  - Verifies Keyring isolation (zero plaintext credentials in `accounts.json`).
  - Tests `PlatformCapabilityService` online/offline lifecycle transitions.
  - Tests virtual inboxes, contact deduplication, and chat routing.
- `tests/backend-rpc-registration.test.js`:
  - Verifies production session runtime registration in `user-session-server/src/session/services.js`.
