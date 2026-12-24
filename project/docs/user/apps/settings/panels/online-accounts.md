---
title: Online Accounts & External Integrations
description: Managing cloud accounts, email, messaging, storage, and AI providers in AppMageOS.
guide: user
category: settings
version: 0.3.0
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/online-accounts.md by just agent-catalogue. Edit that source, not this publication input. -->


# Online Accounts & External Integrations

Managing cloud accounts, email, messaging, storage, and AI providers in AppMageOS.

## Overview

AppMageOS provides a native, desktop-wide **Online Accounts** system that serves as the single source of truth for all external service credentials, tokens, and identities. Instead of configuring credentials separately in individual applications, connecting an account once in Online Accounts unlocks services across the entire operating system.

### Key Capabilities

- **Single Authority**: Centralized management of OAuth2 tokens, API keys, credentials, and CLI runtime sessions.
- **Strict User Privacy**: Accounts are user-scoped by default, isolated per POSIX user session (`~/.config/appmage/accounts.json`), with all secret tokens encrypted in the user's OS Keyring.
- **Brokered Consumption**: Subsystems such as Cloud Drives, Cloud Sync, and AI Assistants bind to account references (`online-account:<id>`) without duplicating credentials.
- **Multi-Service Delegation**: Connect a single suite (e.g. Google or Nextcloud) to automatically supply Mail, Calendar, Contacts, Chat, and Storage.

---

## Supported Provider Categories

Online Accounts organizes services into canonical categories derived from the `AccountProviderRegistry`:

| Category | Icon | Supported Providers | Consumer Applications & Subsystems |
| :--- | :--- | :--- | :--- |
| **Email & Productivity** | `bi-envelope-paper-fill` | Google Workspace, Microsoft 365, Nextcloud | Mail, Calendar, Contacts, Office |
| **Instant Messaging** | `bi-chat-square-text-fill` | WhatsApp, Telegram, Signal, Matrix | Unified Chat, Notification Subsystem |
| **VoIP & Telephony** | `bi-telephone-fill` | Generic SIP / Provider UAs, Telnyx, Twilio | Phone, Dialer, VoIP Agent Bridge |
| **AI & Machine Learning** | `bi-cpu-fill` | OpenAI, Anthropic, Google Gemini, DeepSeek, Groq, OpenRouter, ElevenLabs, Deepgram | Desktop AI Assistant, Floating Avatar, STT/TTS |
| **Cloud Object Storage** | `bi-cloud-fill` | Amazon S3 / S3-Compatible, Backblaze B2, MinIO | Cloud Drives, Cloud Sync, Backup & Restore |
| **Developer Tools** | `bi-terminal-fill` | Claude Code CLI, Codex CLI | None yet. Claude Code and Codex don't work in the Assistant yet: open them from App Center to use them in the Terminal |
| **Standard Protocols** | `bi-globe2` | Custom IMAP/SMTP, CalDAV, CardDAV | Mail, Calendar, Contacts |

---

## Your AppMage Account

Your AppMage login, plan, private network and sync have their own page: [AppMage Account](appmage-account.md).

---

## Adding an Online Account

1. Open **Settings** &rarr; select **Online Accounts** in the sidebar.
2. Click **Add Account** (or click a category pre-selection link from another Settings panel).
3. Select your provider from the list.
4. Follow the authentication flow:
   - **OAuth 2.0**: Completes via the native secure browser flow.
   - **API Key**: Enter the API key generated from the provider console.
   - **Form Credentials**: Provide endpoint, access keys, or user/password credentials.
   - **CLI Session**: Signs in to Claude Code or Codex in its Box. The Assistant can't use this account yet, and the Terminal has its own sign-in.
5. Review the enabled services (Mail, Calendar, Contacts, Chat, AI, Files) and click **Connect**.

---

## Storage Bindings (`accountRef`)

Cloud Drives, Cloud Sync, and System Backup bind to accounts created in Online Accounts:

- **Zero Credential Duplication**: Mount definitions and sync policies store an `accountRef` pointer (e.g., `online-account:acc_s3_12345`).
- **Brokered Materialization**: When mounting or synchronizing, credentials are retrieved from the Keyring on demand and passed securely into isolated runtime descriptors.
- **Dependency Protection**: If you attempt to disconnect an account in Online Accounts that is actively powering a mounted Cloud Drive or scheduled Sync job, the system warns you and blocks accidental deletion.

---

## AI Assistant & Provider Keys

AI providers configured in Online Accounts automatically populate the available backend list for the **AI Assistant** and **Desktop Avatar**:

- **Independent Activity Routing**: In **Settings &rarr; AI Agent**, you can assign different providers for Chat, Vision, Embeddings, STT, and TTS.
- **Multi-User Isolation**: User A and User B have completely independent AI provider keys and model preferences.
- **Health Gating**: If an account is paused or invalid, the AI router automatically excludes it from candidate backends.

---

## Security & Storage Architecture

- **Encrypted Local Keyring**: All sensitive secrets (OAuth refresh tokens, passwords, S3 secret keys, AI API keys) are stored in the OS Keyring. Descriptors stored on disk contain only metadata and IDs.
- **Permission Hardening**: Account metadata files (`~/.config/appmage/accounts.json`) are written atomically with restricted `0600` POSIX permissions.
- **Centralized Elevation**: Creating or mutating device-scoped accounts (available to all users) requires explicit administrator authorization (`REQUIRE_ELEVATION`).
