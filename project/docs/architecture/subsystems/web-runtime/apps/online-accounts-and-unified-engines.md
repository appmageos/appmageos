---
title: Online Accounts & Unified Services Architecture
description: Comprehensive architecture, security isolation, provider adapters, and engine specifications for AppMageOS Online Accounts and Unified Mail/Chat/Calendar/Contacts.
guide: architecture
version: 1.0.0
last_updated: 2026-12-24
maturity: preview
---

# Online Accounts & Unified Services Architecture

## 1. Executive Summary & Introduction

AppMageOS provides a native, privacy-first **Online Accounts Subsystem** combined with **Unified Data Engines** (Mail, Calendar, Contacts, Chat/Messaging, and VoIP). 

Similar to GNOME Online Accounts, macOS Internet Accounts, and Mozilla Thunderbird, AppMageOS implements an **installed-client model**:
- **Single Sign-On (SSO)**: Users authenticate their cloud or self-hosted identity once in **Settings → Online Accounts**.
- **Unified OS Surfaces**: Connected accounts automatically populate the native OS desktop shell, system dock applets, notification quick-replies, and lightweight core applications (Unified Mail, Calendar, Contacts, and Unified Chat).
- **Privacy & Zero Telemetry**: All network operations are strictly point-to-point between the user's local machine and the remote service provider. There are zero third-party relays, analytics trackers, or middleman servers.
- **Offline-First Resilience**: All changes, messages, and outbox actions queue locally in encrypted storage and synchronize automatically upon network reconnection.

---

## 2. System Architecture & Topology

```mermaid
graph TD
    subgraph UI_Layer ["Desktop UI & Presentation Surfaces"]
        OA_Panel["Settings: OnlineAccountsPanel"]
        Mail_App["Unified Mail Client"]
        Chat_App["Unified Chat / Notification Center"]
        Calendar_Widget["Clock & Calendar Applet"]
        Contacts_Picker["OS Contacts Auto-complete"]
    end

    subgraph RPC_Layer ["Session RPC Gateways (BaseRpc)"]
        AccountRpc["AccountRpc"]
        MailRpc["MailRpc"]
        ChatRpc["ChatRpc"]
        CalendarRpc["CalendarRpc"]
        ContactsRpc["ContactsRpc"]
    end

    subgraph Core_Services ["State & Storage Management"]
        UAS["UserAccountService"]
        Keyring["KeyringService (AES-256-GCM / PBKDF2)"]
        Config["OSConfigurationService"]
        Platform["PlatformCapabilityService (Network State)"]
    end

    subgraph Unified_Engines ["Unified Normalization Engines"]
        UME["UnifiedMailService"]
        UCE["UnifiedChatService"]
        UCalE["UnifiedCalendarService"]
        UConE["UnifiedContactsService"]
    end

    subgraph Provider_Registry ["AccountProviderRegistry"]
        GoogleP["GoogleProvider (OAuth2 PKCE)"]
        MicrosoftP["MicrosoftProvider (OAuth2 PKCE)"]
        NextcloudP["NextcloudProvider (Credentials)"]
        ImapP["ImapSmtpProvider (TLS Socket)"]
        CalDavP["CalDavCardDavProvider (WebDAV)"]
        TelegramP["TelegramBridgeProvider (MTProto)"]
        SignalP["SignalBridgeProvider (libsignal)"]
        SipP["SipVoipProvider (SIP / TLS)"]
    end

    subgraph External_Endpoints ["Direct Point-to-Point External APIs"]
        G_API["Google APIs (Gmail, Calendar, People, Drive)"]
        MS_API["Microsoft Graph (Outlook, Calendar, Teams, OneDrive)"]
        NC_API["Nextcloud OCS / WebDAV"]
        Mail_Servers["IMAP4rev1 / SMTP Servers"]
        TG_Servers["Telegram MTProto Core"]
        Signal_Servers["Signal Push & Protocol Servers"]
        SIP_PBX["SIP PBX / Asterisk / FreeSWITCH"]
    end

    OA_Panel --> AccountRpc
    Mail_App --> MailRpc
    Chat_App --> ChatRpc
    Calendar_Widget --> CalendarRpc
    Contacts_Picker --> ContactsRpc

    AccountRpc --> UAS
    MailRpc --> UME
    ChatRpc --> UCE
    CalendarRpc --> UCalE
    ContactsRpc --> UConE

    UAS --> Keyring
    UAS --> Config
    UAS --> Platform
    UAS --> Provider_Registry

    UME --> UAS
    UCE --> UAS
    UCalE --> UAS
    UConE --> UAS

    GoogleP --> G_API
    MicrosoftP --> MS_API
    NextcloudP --> NC_API
    ImapP --> Mail_Servers
    TelegramP --> TG_Servers
    SignalP --> Signal_Servers
    SipP --> SIP_PBX
```

---

## 3. Directory Layout & File Reference

| File Path | Layer / Role | Purpose & Responsibilities |
| :--- | :--- | :--- |
| `src/server/services/UserAccountService.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/services/UserAccountService.js`) | Core Daemon Service | Manages the account registry lifecycle, multi-user path discovery, Keyring delegation, token auto-refresh loop (60s), network state transitions, and encrypted shadow credential persistence. |
| `src/server/accounts/AccountProviderRegistry.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/AccountProviderRegistry.js`) | Provider Registry | Central registry for default account providers, category grouping (Email & Productivity, Instant Messaging, VoIP, Standard Protocols), and auth specifications. |
| `src/server/accounts/BaseAccountProvider.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/BaseAccountProvider.js`) | Provider Base Class | Abstract base class establishing contracts for credential validation, live connection probes, token refresh, and bidirectional canonical data normalization. |
| `src/server/accounts/providers/GoogleProvider.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/GoogleProvider.js`) | Provider Adapter | Implements official Google Cloud OAuth2 with PKCE, offline refresh tokens, live UserInfo probing (`/oauth2/v3/userinfo`), Gmail message normalization, and Google Calendar/Contacts/Spaces mapping. |
| `src/server/accounts/providers/MicrosoftProvider.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/MicrosoftProvider.js`) | Provider Adapter | Implements Microsoft Graph v2.0 OAuth2 with PKCE, live `/v1.0/me` connectivity probing, token refresh, Outlook email/calendar mapping, and Teams chat normalization. |
| `src/server/accounts/providers/NextcloudProvider.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/NextcloudProvider.js`) | Provider Adapter | Implements Nextcloud OCS capabilities probing (`/ocs/v2.php/core/getcapabilities`), WebDAV authentication, and file/calendar sync mapping. |
| `src/server/accounts/providers/ImapSmtpProvider.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/ImapSmtpProvider.js`) | Provider Adapter | Implements IMAP4rev1 and SMTP servers with live round-trip latency measurement. It connects through `MailConnection.js` only. |
| `src/server/accounts/MailConnection.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/MailConnection.js`) | Mail Connection | Opens every mail connection: TLS from the start or STARTTLS, with a verified certificate and name, before anything of the account is sent. |
| `src/server/accounts/providers/CalDavCardDavProvider.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/CalDavCardDavProvider.js`) | Provider Adapter | Implements HTTP `OPTIONS` and `PROPFIND` discovery against generic CalDAV/CardDAV servers. |
| `src/server/accounts/providers/TelegramBridgeProvider.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/TelegramBridgeProvider.js`) | Provider Adapter | Implements Telegram MTProto phone/code authentication models and bidirectional canonical chat message conversion. |
| `src/server/accounts/providers/SignalBridgeProvider.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/SignalBridgeProvider.js`) | Provider Adapter | Implements Signal linked-device pairing models and canonical end-to-end encrypted chat normalization. |
| `src/server/accounts/providers/SipVoipProvider.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/accounts/providers/SipVoipProvider.js`) | Provider Adapter | Implements SIP PBX domain socket probing and telephony endpoint configuration. |
| `src/server/services/UnifiedMailService.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/services/UnifiedMailService.js`) | Unified Engine | Aggregates all email accounts into virtual folders (All Inboxes, All Starred, All Drafts), full-text search, and offline outbox queuing. |
| `src/server/services/UnifiedChatService.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/services/UnifiedChatService.js`) | Unified Engine | Aggregates live chat conversations from Google Chat, Microsoft Teams, Telegram, and Signal; handles unread badges, live socket events (`unified-chat-message`), and quick-reply dispatch. |
| `src/server/services/UnifiedCalendarService.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/services/UnifiedCalendarService.js`) | Unified Engine | Normalizes and merges events across Google Calendar, Outlook, Nextcloud, and CalDAV into a unified schedule stream. |
| `src/server/services/UnifiedContactsService.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/services/UnifiedContactsService.js`) | Unified Engine | Merges contacts across all providers and performs automatic deduplication by email/phone into unified contact cards. |
| `src/server/rpc/AccountRpc.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/rpc/AccountRpc.js`) | Session RPC Gateway | Exposes validated Zod endpoints (`listAccounts`, `getAccount`, `addAccount`, `updateAccount`, `removeAccount`, `testConnection`, `syncNow`, `getProviderCatalog`). |
| `src/server/rpc/MailRpc.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/rpc/MailRpc.js`) | Session RPC Gateway | Exposes mail retrieval, searching, flagging, drafting, and sending RPC endpoints. |
| `src/server/rpc/ChatRpc.js` (`subsystems/web-runtime/apps/system-ui-server/src/server/rpc/ChatRpc.js`) | Session RPC Gateway | Exposes conversation listing, message streams, sending, and quick-reply RPC endpoints. |
| `src/client/components/settings/OnlineAccountsPanel.js` (`subsystems/web-runtime/apps/settings/src/client/components/panels/OnlineAccountsPanel.js`) | Client Component | Native Settings UI panel with category grid, account detail view, per-service toggle switches, live latency/health badges, and 1-click OAuth modal dialogs. |

---

## 4. Security & Storage Architecture

### A. Keyring & Credential Isolation
- **No Plaintext Tokens on Wire**: `listAccounts()` and `getAccount()` completely strip credentials before returning objects over the RPC boundary.
- **Hardware-Isolated DB**: All access tokens, refresh tokens, and passwords are encrypted inside the user's Keyring database (`~/.config/appmage/keyring/default.db`) managed by `KeyringService`.
- **Encrypted Local Shadow**: An encrypted secondary copy (`.credentials_<accountId>.enc`) is sealed with AES-256-GCM in the user's home configuration directory.

### B. Where accounts are stored
Each session server reads and writes only its own account's file,
`$XDG_CONFIG_HOME/desktop-config/online_accounts.json` (`UserAccountService._getAccountsFilePath`):
`~/.config/desktop-config/online_accounts.json` for a person since 0.3, under
`/var/lib/appmage/users/<uid>/config` for a var-layout account
([where things live](../../../design/subsystems/storage/user-home-persistence.md#0-where-things-live-the-one-table)).
There is no cross-user discovery: an earlier design scanned `/home/*` and `/var/lib/appmage/users/*`,
and that code is gone. The file survives daemon restarts, reboots and upgrades because it is in the
person's persistent home.

**An account that is missing is not an account that was removed.** Only what a person removed counts as removed.
Everything that deletes, stops or hides something because an account is gone asks `UserAccountService.accountState(id)`:

| Answer | When | What may be deleted |
| :--- | :--- | :--- |
| `here` | The account exists, also when its owner or its sign-in can't be read just now, so that `listAccounts()` leaves it out | Nothing |
| `removed` | A person removed it: its id is in `removed` in the stored file. In a list of an earlier version, read whole, what is missing in it (`missingRemoved` keeps this) | What belongs to it |
| `unknown` | Anything else, for example a file that is gone, damaged or can't be read | Nothing |

A list that can't be read (`AccountListFile`) is moved to `online_accounts_unread/` before a new one is written; when that
fails, nothing is written. It is read again at each start. Until then the new list says `incomplete`, and Settings › Online
Accounts asks whether an account is missing. The doubt ends when all of it was read, or when the person says that nothing is
missing (`confirmAccountList`); that old list stays there, as `.settled`.

---

## 5. Why Cloud Queues & Serverless Backends Are Not Needed

A common question is whether AppMageOS requires cloud queues (e.g., GCP Pub/Sub, Azure Service Bus, AWS SQS) or cloud hosting to deliver emails and instant messages.

### The Desktop Client Architecture
AppMageOS is designed as a **native client application** (identical to Thunderbird, Apple Mail, and Outlook Desktop), not a server-to-server cloud proxy.

```
┌────────────────────────────────────────────────────────┐
│             AppMageOS (Your Local Machine)             │
│                                                        │
│  ┌──────────────────────────────────────────────────┐  │
│  │ Local Outbox Queue (In-Memory / SQLite on disk)  │  │
│  │ - Queues drafts automatically when offline       │  │
│  │ - Flushes immediately when Wi-Fi/Ethernet returns│  │
│  └─────────────────────────┬────────────────────────┘  │
└────────────────────────────┼───────────────────────────┘
                             │ Direct Point-to-Point HTTPS REST
                             ▼
              ┌───────────────────────────────┐
              │ Google / Microsoft Servers    │
              │ - POST /users/me/messages/send│
              │ - GET  /users/me/messages     │
              └───────────────────────────────┘
```

1. **Direct Point-to-Point REST Calls**:
   - **Sending Email**: The OS makes a direct authenticated HTTPS POST (`POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send` or `POST https://graph.microsoft.com/v1.0/me/sendMail`) using the user's OAuth access token. Google and Microsoft servers handle global SMTP delivery to the recipient.
   - **Sending Chat Messages**: The OS makes a direct HTTPS POST to `https://graph.microsoft.com/v1.0/me/chats/{id}/messages` or `https://chat.googleapis.com/v1/spaces/{space}/messages`.
2. **Local In-Memory / On-Disk Outbox**:
   - When the user is offline, outgoing messages are appended to `UnifiedMailService._outbox` on the local disk.
   - The OS listens to `PlatformCapabilityService` network state transitions; as soon as network returns to `available`, the local daemon flushes the queue directly to the upstream servers.
3. **No Cloud Costs or Infrastructure**:
   - **Google Cloud Console**: Only requires a standard, free **OAuth 2.0 Client ID (Desktop Application type)**. Zero GCP resources, zero Pub/Sub queues, and zero billing accounts are required.
   - **Azure Portal (Microsoft Entra ID)**: Only requires a standard, free **App Registration (Public client / Desktop & mobile application)**. Microsoft discontinued metered charges for Graph Teams APIs in August 2025.
   - **Telegram & Signal**: MTProto and `libsignal` operate directly over standard TCP/TLS sockets at zero cost.

---

## 6. Included Libraries & Dependencies Audit

All account management and provider communication was deliberately built with **zero external telemetry or third-party proxy dependencies**:

| Library / Module | Source | Usage & Purpose |
| :--- | :--- | :--- |
| `node:https` / `node:http` | Node.js / Bun Built-in | Direct TLS and HTTP transport for Google, Microsoft, Nextcloud, and CalDAV REST APIs. |
| `node:net` / `node:tls` | Node.js / Bun Built-in | Connections to IMAP, SMTP and SIP PBX servers. |
| `node:crypto` | Node.js / Bun Built-in | AES-256-GCM cipher/decipher for credential sealing, SHA-256 / PBKDF2 for key derivation, and PKCE challenge generation. |
| `node:fs` / `node:path` / `node:os` | Node.js / Bun Built-in | Persistent file I/O and user home discovery. |
| `zod` | npm dependency | Strict schema validation for all RPC inputs and account configuration models. |
| `BaseRpc` / `BaseService` | AppMageOS Runtime Kit | Framework lifecycle management, service registry, and RPC dispatching. |

---

## 6.1 A password leaves the computer only over verified TLS

- **Mail:** a server without TLS, or with a certificate that isn't trusted for its name, gets nothing of the account.
  The trusted authorities are the computer's own, where a person can add the one of their own mail server.
- **Calendar and cloud servers** need `https`; `http` is allowed on the local network only (`accountPrivacy.js`).
- Each refusal says what is wrong in the person's language. There is no switch to go on without TLS, and
  `scripts/check-security-denylist.mjs` fails on code that adds one.

## 7. WhatsApp Security & Isolation Rationale (`appmage-whatsapp-bridge`)

### Threat Model & Rationale for Out-of-Process Isolation
Unlike official open standard protocols (IMAP, SMTP, CalDAV, CardDAV) and published OAuth2 REST APIs (Google Workspace, Microsoft Graph, Nextcloud), WhatsApp does not offer an official open client API for third-party native desktop environments. Reverse-engineered multi-device protocol libraries such as `@whiskeysockets/baileys` carry inherent architectural and supply-chain risks:

1. **Supply-Chain & Trojanization Risks**:
   The Baileys ecosystem has historically suffered from malicious look-alike npm packages (e.g. `lotusbail`, `@dappaoffc/baileys-mod`) and critical protocol parsing vulnerabilities (e.g., CVE-2026-48063, an unbounded memory exhaustion flaw in protobuf message decoding). Loading such libraries into the privileged `system-ui-server` process would create an unacceptable blast radius.
2. **Telemetry & "Phone Home" Prevention**:
   Third-party libraries must never have ambient access to the user's filesystem, other accounts, Keyring secrets, or system RPCs.
3. **Account Safety & Protocol Volatility**:
   Meta actively modifies WhatsApp Web WebSocket framing and flags suspicious client fingerprints. Isolating the bridge protects the core OS communication engines from crashes, memory leaks, or unhandled socket disconnects.

---

### Architectural Sandboxing & Security Boundaries

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│                      AppMageOS Trusted User Session                         │
│                                                                             │
│  Settings / Online Accounts UI  ◄──►  UnifiedChatService                    │
│                 │                               ▲                           │
│                 ▼                               │ (Canonical Messages)      │
│         AccountRpc.js                           │                           │
│                 │                               │                           │
│                 ▼                               │                           │
│       WhatsAppBridgeManager ────────────────────┘                           │
└─────────────────┬───────────────────────────────────────────────────────────┘
                  │
                  │  Narrow Unix Domain Socket RPC (mode 0600)
                  │  $XDG_RUNTIME_DIR/appmage/whatsapp/<account-id>.sock
                  ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│       appmage-whatsapp@<account-id>.service (Hardened Sandbox)              │
│                                                                             │
│  • Blast Radius: Zero DB, Keyring, or system RPC access                     │
│  • Sandboxing: ProtectSystem=strict, ProtectHome=read-only,                 │
│    NoNewPrivileges=yes, PrivateTmp=yes, PrivateDevices=yes                  │
│  • Constraints: MemoryMax=256M, CPUQuota=50%, AF_UNIX + AF_INET             │
│  • Pinned Version: @whiskeysockets/baileys@7.0.0-rc14 (CVE patched)        │
└─────────────────────────────────────────────────────────────────────────────┘
```

#### 1. Blast Radius Containment
- **Zero OS Database Access**: The bridge daemon has no access to SQLite databases (`mail.db`, `chat.db`, `calendar.db`, `contacts.db`).
- **Zero Keyring Access**: The bridge never receives master passwords, encryption keys, or credentials from other accounts.
- **No System RPC / os-cfg Access**: The bridge does not connect to the system D-Bus, `org.appmage.Root1`, or `system-ui-server` RPC interfaces.

#### 2. Systemd Sandbox Enforcement
The bridge is governed by the hardened unit template `/usr/lib/systemd/user/appmage-whatsapp@.service`:
- `ProtectSystem=strict` & `ProtectHome=read-only`: Host binaries and user directories are strictly read-only.
- `ReadWritePaths=%t/appmage/whatsapp`: The bridge is granted write access exclusively to its own runtime socket directory.
- `PrivateTmp=yes` & `PrivateDevices=yes`: Ephemeral isolated `/tmp` and zero access to physical hardware devices.
- `NoNewPrivileges=yes`: Disallows privilege escalation via setuid binaries.
- `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`: Disallows raw packet or netlink socket creation.
- `MemoryMax=256M` & `CPUQuota=50%`: Hard resource caps prevent memory leaks or denial-of-service.
- `UMask=0077`: All created files and sockets are accessible solely by the active session UID.

#### 3. Narrow Unix Socket Protocol
Communication between `WhatsAppBridgeManager` and the daemon occurs strictly over `$XDG_RUNTIME_DIR/appmage/whatsapp/<account-id>.sock` using a line-delimited JSON-RPC interface with a restricted method whitelist:
- **Methods**: `pair()`, `connect()`, `disconnect()`, `getStatus()`, `sendMessage()`, `logout()`.
- **Events**: `qr-update`, `connection-state`, `message-received`.

#### 4. Media & Attachment Security Pipeline
When media files are transferred through the bridge:
1. Binary blobs stream from the bridge into a staging buffer.
2. The attachment is placed in the content-addressed blob store (`~/.local/share/appmage/chat/blobs/<hash>`), recorded as not scanned.

Planned, not in 0.4: a malware scan between the two steps.

