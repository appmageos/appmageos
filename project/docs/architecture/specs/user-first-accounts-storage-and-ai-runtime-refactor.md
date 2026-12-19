---
title: User-First Accounts, Storage, and AI Runtime Refactor
description: Implementation specification for the unified scope model, Online Accounts credential authority, Root1 user authorization, and AI capability-based runtime architecture.
guide: architecture
version: 0.2.0
last_updated: 2026-12-15
status: active
maturity: preview
document_stage: draft
---

# AppMageOS User-First Accounts, Storage & AI Runtime Refactor

**Status:** Implementation specification
**Target:** AppMageOS 0.2 development line
**Upgrade path:** **Explicitly excluded** from this work
**Implementation strategy:** Incremental, stage-gated, regression-tested

---

## 1. Objective

Refactor AppMageOS around one coherent user-first model without replacing the working execution architecture.

The finished system must have:

**Online Accounts**
→ one authority for external accounts, authentication and credentials.

**Resource Scope**
→ common ownership semantics:

`user | group | device | organization`

**Storage**
→ Cloud Drives, Sync, Home Sync and Backup consume Online Accounts instead of maintaining duplicate cloud credentials.

**AI Backend Management**
→ AI activities independently resolve the backend capable of performing them.

**Agent Runtime**
→ API-driven agents, Claude Code, Codex CLI and Antigravity CLI appear through one normalized agent interface.

**Future Local AI**
→ plugs into AI backend resolution without becoming an Online Account.

**`os-cfg`**
→ first-class, self-documenting control and introspection for accounts and AI backends without agents directly manipulating internal RPCs.

The current execution boundaries remain:

**desktop/apps → user-session-server → session-agent → Root1 → privileged/system operation**

Those boundaries are already clean and kernel-bound to the calling UID, so this is an evolutionary refactor rather than a replacement. 

---

# 2. Non-negotiable implementation rules

1. **No new daemon unless an existing architecture demonstrably cannot satisfy a requirement.**
   `user-session-server` remains the per-user authority and Root1 remains the privileged system execution authority.

2. **Never trust ownership supplied by the caller.**
   UID comes from authenticated peer/kernel credentials. Existing persisted resource ownership must be loaded and verified by the authoritative backend.

3. **User-owned resources do not require administrative elevation.**

4. **Device/system operations continue using the existing elevation + session-agent + Polkit boundary until RBAC replaces that mechanism later.**

5. **User jobs run with the user's UID/GID whenever root is not genuinely required.**

6. **No raw secrets in D-Bus messages, frontend results, logs, command-line arguments, job records or `os-cfg` JSON output.**

7. **No duplicate provider credential systems.**
   External credentials belong to Online Accounts.

   OAuth *application* credentials are the narrow exception to the otherwise
   Git-declared image-input rule. They remain in the ignored AppMageOS-local
   `.secrets/online-accounts.<profile>.env` file, are selected strictly by the
   dev/release build profile, and are installed as mode-`0600`
   `/etc/appmage/online-accounts.env`. Dev credentials must never be substituted
   for release credentials. End-user access and refresh tokens are runtime
   Keyring state and must never enter an image.

8. Internal secrets that are *not external provider credentials* remain with their owning subsystem. Example: a Restic repository encryption password is a Backup secret, not an Online Account.

9. **No generic production logging.**

   * JS/Bun: existing AppMage logger / `this.log`.
   * Python: established AppMage/Python logging infrastructure.
   * Rust/native: established component/system logging.
   * No `console.log()`.
   * No production `print()`.
   * No ad-hoc stdout/stderr debugging.

10. Every stage must end green before the next begins.

---

# 3. Terminology

These concepts must remain distinct throughout code, UI and documentation.

### Provider

An integration type.

Examples:

`google`
`microsoft`
`nextcloud`
`openai`
`anthropic`
`deepgram`
`s3`
`sip`
`claude-code`

### Account

A configured instance of a provider.

Examples:

`Alex's Google account`

`Company OpenAI`

`Personal Deepgram`

`Claude Code subscription`

### Authentication mode

How the account proves identity:

`oauth2`
`api_key`
`credentials`
`service_account`
`cli_session`

### Service

Which AppMageOS surfaces may consume the account:

`mail`
`calendar`
`contacts`
`chat`
`files`
`phone`
`ai`
`agent`

### Capability

What the provider/backend can technically perform:

`text-generation`
`vision`
`embedding`
`stt`
`stt-realtime`
`tts`
`tts-streaming`
`realtime-conversation`
`tool-agent`
`coding-agent`
`music` (generated music beds, loops, songs)
`sound-effects` (generated short sounds)

Generated audio (added 2026-12-02) follows the common contract in
`AIProviderBase.generateMusic` / `generateSoundEffect`: callers pass words
(`prompt`, `durationSeconds`, `instrumental`, `lyrics`, `structure`,
`format`), never provider-specific fields, and get back
`{ audioBase64, mimeType, text, model }`. Google implements both with Lyria
(`lyria-3.5` for songs, `lyria-3-clip-preview` for 30 s clips and sound
effects). ElevenLabs implements `sound-effects` (`eleven_text_to_sound_v2`,
0.5–30 s) and is the provisioned default for it: Lyria is a music model and
answered "whoosh"/"click" briefs with chimes. Other providers implement the same two methods to join; routing,
per-request provider/model overrides and provenance come for free through
`AIAgentService.generateMusic` / `generateSoundEffect` and the
`AiAgentRpc` methods of the same names. Both are paid per request, so
the test suites block paid AI hosts (`tests/support/no-paid-ai.js`).

### Backend

The actual implementation chosen to perform an activity.

Examples:

OpenAI API
Deepgram streaming STT
Claude Code CLI
future local Whisper
future local llama.cpp

### Scope

Who owns/controls a resource.

### Assignment

Who is permitted to consume an otherwise non-user-owned resource.

---

# 4. Common Resource Scope Model

Canonical values:

```text
user
group
device
organization
```

## User scope

Owned by one user.

Examples:

* personal Google account
* personal API key
* personal SIP account
* Claude Code subscription
* personal Cloud Drive
* Home Sync
* personal backup
* AI/avatar preferences

`ownerUid` must equal the authenticated user.

User-scoped resources are session-bound.

When homed is inactive:

* user Keyring unavailable
* user account credentials unavailable
* user Cloud Drives stopped/unavailable
* Home Sync paused
* personal backup paused
* personal AI backends unavailable
* CLI subscription accounts unavailable

The current Home Sync/Backup implementation already understands the homed-active boundary. 

## Device scope

Owned by the machine.

Examples:

* machine backup destination
* device-wide storage provider
* machine default AI account
* later device security policies

Can operate without a logged-in user.

Administrative authority required.

## Group scope

Reserved now as a canonical scope.

Examples later:

* family shared storage
* Finance storage
* shared development environment

Do **not** fake group authorization before RBAC/groups exist.

The schema must understand the value, but operations requiring unavailable group-policy infrastructure must clearly return unsupported/not-configured.

## Organization scope

Organization-owned state.

Examples later:

* organization AI credentials
* company storage
* managed accounts
* centrally selected provider defaults

OSPortal will eventually synchronize these.

The endpoint remains the local enforcement/runtime point.

Again, do not pretend full organization authorization exists before the OSPortal/RBAC path supports it.

The audit already found real current concepts corresponding to all four scopes, including shared data and OSPortal-managed catalog/config concepts, so freezing only `user|device` would cause another schema migration later. 

---

# 5. Ownership is separate from assignment

Example:

```json
{
  "scope": "device",
  "ownerUid": 0,
  "assignedUids": [1000, 1001]
}
```

means:

> The device owns the resource; users 1000 and 1001 may consume it.

It does **not** mean those users may change the credential, delete the account or reassign it.

Later RBAC will determine which operations an assigned user can perform.

For this refactor:

* user scope → owner controls it
* device scope → administrator controls it
* assignment grants consumption only
* group/org schemas are future-ready

---

# 6. Online Accounts becomes the external credential authority

Current Online Accounts already supports multiple accounts per provider and provider-defined services/authentication specifications. Credentials are stored separately from account descriptors in the user's Keyring. 

After this refactor there must be **no user-facing concept called Cloud Accounts or Provider Keys**.

Everything external is represented as an Online Account.

Examples:

### Google

`OAuth → Mail + Calendar + Contacts + Files`

### Deepgram

`API Key → STT + Realtime STT + TTS + Streaming TTS`

### OpenAI

`API Key → Text + Vision + STT + TTS + Agent`

### S3-compatible storage

`Access Key / Secret → Files + Backup`

It does not need an email identity to qualify as an Online Account.

### SIP

`Username/password/server → Phone`

### Claude Code

`CLI Session → Coding Agent`

---

# 7. Online Account descriptor

Conceptually:

```json
{
  "id": "acc_xxx",
  "schemaVersion": 2,
  "providerId": "deepgram",

  "scope": "user",
  "ownerUid": 1000,

  "authMode": "api_key",

  "label": "Personal Deepgram",
  "displayName": null,
  "username": null,

  "services": {
    "ai": { "enabled": true },
    "agent": { "enabled": true }
  },

  "agentAccess": {
    "enabled": true
  },

  "config": {},

  "isDefault": false,

  "createdAt": "...",
  "updatedAt": "..."
}
```

Never persist raw credentials in this descriptor.

Provider capabilities should normally be derived from the provider registry rather than copied permanently into every account.

---

# 8. Credential backing

## User account

Metadata:

```text
~/.config/appmage/accounts.json
```

Credentials:

```text
User Keyring
~/.config/appmage/keyring/
```

This remains inside the homed-protected user environment.

## Device account

Metadata:

```text
/var/lib/appmage/accounts/
```

Credentials:

systemd-creds sealed system storage.

Existing Root1 `SecretStore` infrastructure may be reused/refactored rather than introducing another cryptographic implementation.

## Group / organization

Eventually use the system-protected store because the credential cannot belong to one person's Keyring.

Organization credentials pushed by OSPortal must be locally resealed/protected at the endpoint.

---

# 9. CLI-session accounts

Claude Code, Codex and Antigravity are special because the external CLI owns authentication.

Online Accounts must **not copy their OAuth/session tokens into AppMage Keyring**.

An account records only safe metadata such as:

```json
{
  "providerId": "claude-code",
  "scope": "user",
  "authMode": "cli_session",
  "services": {
    "agent": { "enabled": true }
  },
  "agentAccess": {
    "enabled": true
  },
  "config": {
    "profile": "default"
  }
}
```

Authentication state is obtained from the official CLI/runtime.

Prefer an official status command/API over reading private credential files.

---

# 10. Agent access to accounts

Every account has explicit agent-use state.

At minimum:

```json
"agentAccess": {
  "enabled": false
}
```

Future-compatible shape:

```json
"agentAccess": {
  "enabled": true,
  "services": ["mail", "calendar", "files"]
}
```

That lets a person say:

> My Google account may be used by Mail and Calendar, but agents may not access it.

or later:

> Agents may use Calendar but not Mail.

Full enforcement eventually integrates with RBAC; the schema should not require another migration.

---

# 11. Atomic persistence and concurrency hardening

The audit found that Root1 storage stores already use atomic temp-file/replace patterns, while Online Accounts, AI settings and Keyring currently use direct writes. 

This refactor must introduce one reusable JS/Bun atomic persistence helper in `runtime-kit`:

**temporary file in same directory (with target mode e.g. 0o600 from creation) → write → flush/fsync file → rename/replace → flush/fsync parent directory**

### Atomic Persistence Protocol:
1. **Restrictive Mode from Creation**: The temporary file (`<target>.tmp.<pid>.<time>.<rand>`) must be created with the target permissions (e.g. `0o600` for credentials/accounts/keyrings) from initial open, never writing sensitive state to world-readable temporary files.
2. **File Fsync**: Explicitly flush and `fsync` the file descriptor before closing to ensure data pages reach persistent storage.
3. **Atomic Rename**: Atomically rename the temporary file over the target path via POSIX `rename`.
4. **Parent Directory Fsync**: Open the parent directory and `fsync` its file descriptor to ensure the directory entry metadata update is committed durably across power loss.
5. **Mode & Ownership Preservation**: When replacing an existing file without an explicit mode override, preserve the target file's existing mode and ownership.
6. **Per-File Serialization**: Maintain an in-memory per-canonical-path queue/lock to serialize concurrent read-modify-write operations on the same file, preventing lost-update races within the process without coarse global locks.
7. **`readJsonSafe` Semantics**:
   - `ENOENT` (file does not exist): Returns the provided default fallback cleanly without error noise (normal first-run state).
   - Syntax/Parse error or I/O error on existing file: Logs a structured warning via the system `Logger`, preserves the corrupt file for diagnosis (e.g., quarantine copy `<file>.corrupt.<timestamp>`), and returns the fallback or invokes the caller's corruption handler. Corruption is never silently masked as a fresh install.

Use it for:
* Online Accounts (`online-accounts.json`)
* Keyring database and configuration (`keyrings.json`, `*.keyring.db`)
* per-user AI settings (`ai-settings.json`)
* AI permission and trigger stores (`permission-policy.json`, `approvals.json`, `agent-triggers.json`)
* other persistent state touched by this refactor.

A failed or aborted write must leave the previous valid file completely intact (never a 0-byte or truncated file) and clean up all temporary files.

---

# 12. Storage integration

Current Cloud Storage accounts duplicate Online Accounts identity and credentials. The code inspection found duplicated IDs, provider metadata and OAuth credentials between `UserAccountService` and Root1 storage accounts. 

That duplication must disappear.

Storage records become **bindings to Online Accounts**, not another credential authority.

Conceptually:

```json
{
  "storageBindingId": "storage_xxx",
  "scope": "user",
  "ownerUid": 1000,
  "accountRef": "acc_google_personal",

  "storageConfig": {
    "rootId": "root"
  }
}
```

Only storage-specific information remains there.

---

# 13. User storage credential handoff

Never send credentials through D-Bus.

For a user-scoped storage job:

**UserAccountService**
→ resolves account credential from Keyring

→ materializes a provider-specific transient config beneath:

```text
/run/user/<UID>/appmage/
```

with:

```text
0600
owner=<UID>
```

→ Root1 receives an opaque validated reference to that runtime material

→ rclone/Restic subprocess runs with the user's UID/GID wherever possible

→ transient material is deleted in `finally` and at session cleanup.

Existing rclone runtime configuration is already transient; this refactor moves user credential materialization into the user's RAM-backed runtime namespace. 

Device account jobs use system-protected credentials and `/run/appmage/...`.

---

# 14. Root1 authorization rule

For every user-scoped request:

```text
callerUid = kernel authenticated sender UID

load persisted resource

require:
    resource.scope == user
    resource.ownerUid == callerUid
```

For creation:

```text
ownerUid := callerUid
```

Never accept caller-supplied ownership.

For user scope:

```text
assignedUid MUST equal callerUid
```

A forged:

```json
{ "assignedUid": 1001 }
```

from user 1000 must fail.

The audit specifically found this would become a vulnerability if elevation were simply removed without the new assertion. 

For mutations by ID:

```text
load record
verify ownership
then mutate
```

Never authorize solely because the caller knows a drive/account/policy UUID.

---

# 15. User jobs

Current `appmage-job-worker` executes rclone/Restic as root even for user-owned sources. 

Change user-scope jobs to execute subprocesses as:

```text
UID = ownerUid
GID = owner's primary GID
supplementary groups = explicitly appropriate groups
```

Root remains supervisor where required.

Device-scoped jobs retain the required privilege.

---

# 16. User storage lifecycle

User Cloud Drive:

**login → account/keyring available → mount may start**

**logout/homed lock → mount stops**

Home Sync:

**active while user/home active**

**inactive → home-inactive / suspended**

Personal Backup:

same.

Device backup:

independent of user session for device-accessible sources.

Do not keep a homed user artificially unlocked merely to keep their personal cloud credential alive.

---

# 17. AI architecture: credentials are NOT backend selection

This separation is mandatory.

Online Accounts answers:

> What authenticated external providers are available?

AI Backend Manager answers:

> Which available backend should perform this particular activity?

The current code already separates STT and TTS to some degree and contains working streaming chat, tool loops and full-duplex PipeWire voice, making a capability resolver a natural seam rather than a replacement. 

---

# 18. AI capability catalog

Canonical initial capabilities:

```text
text-generation
vision
embedding

stt
stt-realtime

tts
tts-streaming

realtime-conversation

tool-agent
coding-agent
```

Provider definitions declare supported capabilities.

Examples:

Deepgram:

```text
stt
stt-realtime
tts
tts-streaming
```

Claude Code:

```text
coding-agent
```

OpenAI API account may expose:

```text
text-generation
vision
stt
tts
tool-agent
```

depending on provider implementation/model support.

---

# 19. `AIBackendManager`

Introduce a resolver without destroying `AIInferenceManager`.

Conceptual API:

```javascript
resolveBackend({
    capability,
    activity,
    preferredBackend,
    model,
    realtime
})

listBackends(...)
getBackend(...)
getHealth(...)
```

Backends may come from:

```text
Online Account + cloud API
Online Account + CLI session
future local runtime
```

The existing providers and `AIInferenceManager` become the first cloud/API execution backend behind this resolver.

---

# 20. Activity-specific routing

User settings must support independent selections for:

```text
chat
avatar
stt
tts
voiceRealtime
toolAgent
codingAgent
```

Example:

```text
Chat             → Gemini API
Avatar LLM       → Gemini API
Realtime STT     → Deepgram
Streaming TTS    → Deepgram
Coding Agent     → Claude Code
General OS Agent → OpenAI API tool loop
```

That is the whole reason accounts and AI backends must remain separate.

---

# 21. Backend selection behavior

Each activity supports:

```text
fixed
auto
```

### Fixed

Use selected backend.

If unavailable, report that backend unavailable.

Do **not** silently start spending money on another provider.

### Auto

Resolver may choose another healthy backend that satisfies the capability.

Backend resolution precedence:

1. explicit activity selection
2. user default
3. usable assigned device/org default
4. auto-capable backend if activity is configured for auto
5. clear unavailable state

---

# 22. AI settings ownership

Move user preferences away from the current system-wide-only design.

## User settings

Store under the user's config.

Includes:

* assistant name
* assistant/system-prompt customization
* avatar preference
* chat backend/model
* avatar backend/model
* STT backend/model
* TTS backend/model/voice
* realtime voice backend
* coding-agent backend
* tool-agent backend

## Device defaults

Existing system AI settings may become defaults.

User selection overrides them unless later policy forbids it.

## Security policy

Remain device scoped:

* shell approval
* write/delete approvals
* `os-cfg` approval
* privileged tool behavior

The code audit found that AI settings currently mix user preferences and device-security configuration; this split fixes that. 

---

# 23. Agent Runtime Manager

Do not force all agent implementations into `AIInferenceManager`.

Introduce normalized agent runtimes.

### `InProcessApiRuntime`

Uses current:

```text
AIAgentService
AgentToolLoop
AgentToolRegistry
AIInferenceManager
```

This remains the current API-model agent.

### `SubprocessCliRuntime`

Supports:

* Claude Code
* Codex CLI
* Antigravity CLI

### Future `LocalAgentRuntime`

For local models/tool agents.

The current thread store, tool approval UI and streaming infrastructure are reusable. 

---

# 24. Normalized Agent events

All runtimes emit a common event vocabulary such as:

```text
session.started
status.changed

message.delta
message.completed

tool.started
tool.completed

approval.required
approval.resolved

file.changed

task.completed
task.cancelled
error
```

Do not create or expose hidden chain-of-thought events.

Avatar animation may derive states like:

```text
working
waiting
speaking
success
error
```

from these runtime events.

---

# 25. Claude Code / Codex / Antigravity adapters

Each gets an isolated adapter.

Required adapter contract:

```text
probe()
authStatus()

startSession()
resumeSession()

send()
cancel()

approve()
deny()

events()

close()
```

## Rules

* subprocess runs as the logged-in user's UID
* project CWD is explicitly assigned
* no root execution
* no default `dangerously-skip-permissions` type mode
* native approval mechanisms should be preserved and mapped to AppMage approval UI where practical
* no assumptions about vendor token-file formats
* no copied vendor login token
* no vendor-specific event structures escaping the adapter
* adapter failure must never crash AIAgentService/user-session-server

Before implementing each adapter, implementers must inspect the **installed CLI version and its actual supported noninteractive/structured interface** rather than copying stale flags from an external specification.

Adapter capability probing must degrade gracefully when the CLI is absent or incompatible.

---

# 26. Existing agent threads

Continue using:

```text
~/.config/appmage/agent_threads.db
```

CLI-agent threads may add metadata conceptually like:

```json
{
  "runtime": "cli",
  "provider": "claude-code",
  "accountId": "acc_x",
  "projectDir": "/home/user/project"
}
```

Do not create three separate chat-history systems.

---

# 27. Future local AI

**Do not implement local AI management in this refactor.**

But prove the architecture supports it.

A future local backend:

```text
does not require Online Accounts
```

It registers with `AIBackendManager` directly.

Potential future sources:

* local LLM runtime
* local Whisper
* local TTS
* embedding runtime

It may expose:

```text
runtimeId
modelId
capabilities
device requirements
GPU/CPU state
health
```

At least one mock/test local backend must be registered during testing to prove that `AIBackendManager` does not assume every backend has an `accountId`.

---

# 28. Avatar and realtime voice

Do not rewrite the working PipeWire pipeline.

Current AppMageOS already has direct PipeWire microphone capture/playback, streaming STT → LLM → streaming TTS, interruption/barge-in and avatar lip-sync plumbing. 

Only replace direct provider selection with backend resolution.

Conceptually:

```text
RealtimeVoiceService
        ↓
AIBackendManager.resolve(stt-realtime)
        ↓
STT backend

        ↓ transcript

AIBackendManager.resolve(text-generation / avatar)
        ↓
LLM

        ↓ text stream

AIBackendManager.resolve(tts-streaming)
        ↓
TTS backend
```

Everything underneath PipeWire continues working.

---

# 29. `os-cfg accounts`

This becomes a first-class self-documenting interface.

Agents must not need to know `AccountRpc`, `StorageRpc`, DB paths or internal methods.

All commands must support stable machine-readable output.

## Discovery

```text
os-cfg accounts --help
os-cfg accounts schema
os-cfg accounts providers list
os-cfg accounts providers show <provider>
```

Provider output includes:

* provider ID
* display name
* category
* supported authentication modes
* services
* capabilities
* whether user/device/org scope is supported
* current availability

## Account introspection

```text
os-cfg accounts list
os-cfg accounts show <account-id>
os-cfg accounts status <account-id>
os-cfg accounts health <account-id>
```

Filters:

```text
--scope user
--provider openai
--service files
--capability stt-realtime
--agent-enabled
```

Output must show:

* account ID
* label
* provider
* scope
* owner-safe descriptor
* assignment summary
* authentication mode
* authentication status
* health
* enabled services
* capabilities
* agent-use state
* default status
* last successful check
* actionable error state

Never secret material.

---

# 30. Account creation/authentication

```text
os-cfg accounts add
os-cfg accounts authenticate <id>
os-cfg accounts reauthenticate <id>
os-cfg accounts test <id>
os-cfg accounts remove <id>
```

Examples:

```text
os-cfg accounts add --provider openai --scope user
```

```text
os-cfg accounts add --provider google --scope user
```

```text
os-cfg accounts add --provider claude-code --scope user
```

Secrets must **never** be accepted as ordinary CLI arguments such as:

```text
--api-key sk-xxxxx
```

because command history/process listings may expose them.

Credential entry must use:

* protected interactive prompt
* secure stdin/FD mechanism
* UI-mediated credential input
* appropriate OAuth/CLI authentication flow

---

# 31. Account services

```text
os-cfg accounts services list <id>

os-cfg accounts services enable <id> <service>
os-cfg accounts services disable <id> <service>
```

Example:

```text
os-cfg accounts services enable acc_google files
```

---

# 32. Agent use

```text
os-cfg accounts agent-use show <id>
os-cfg accounts agent-use enable <id>
os-cfg accounts agent-use disable <id>
```

Future-compatible:

```text
os-cfg accounts agent-use enable <id> --services calendar,contacts
```

---

# 33. Defaults and assignments

```text
os-cfg accounts defaults list
os-cfg accounts defaults set ...
os-cfg accounts defaults clear ...
```

Device/org assignment commands may exist but must require appropriate authority:

```text
os-cfg accounts assignments list <id>
os-cfg accounts assignments add <id> ...
os-cfg accounts assignments remove <id> ...
```

Do not pretend RBAC groups are implemented if they are not.

---

# 34. `os-cfg ai`

AI backend state should be separate from accounts.

```text
os-cfg ai backends list
os-cfg ai backends show <backend>
os-cfg ai backends resolve --capability <capability>
os-cfg ai backends health
```

Examples:

```text
os-cfg ai backends list --capability stt-realtime
```

could return:

```text
Deepgram / Personal Deepgram / healthy
```

while:

```text
os-cfg ai backends list --capability coding-agent
```

could return:

```text
Claude Code / authenticated
Codex / needs authentication
Antigravity / unavailable
```

This gives agents a perfect model of **what is usable**, rather than merely what credentials exist.

---

# 35. `os-cfg` implementation principle

Do not make agents invoke raw internal RPC methods.

However, `os-cfg` itself should not need to spawn unnecessary processes internally.

Create/reuse a typed service/library boundary that:

```text
UI
os-cfg
AgentToolRegistry
```

can all consume.

Thus:

> One domain API, multiple control surfaces.

The existing agent currently has a generic direct RPC tool, so accounts/backend operations should move toward typed `os-cfg` semantics rather than teaching the model internal RPC names. 

---

# 36. Online Accounts UX

## Settings → Online Accounts

No:

```text
Cloud Accounts
Provider Keys
AI Keys
```

Instead:

### Your accounts

Cards such as:

**Google**
[alex@example.com](mailto:alex@example.com)
Mail · Calendar · Contacts · Files
Connected

**Deepgram**
Personal Deepgram
Speech recognition · Voice
Connected

**Claude Code**
Personal subscription
Coding Agent
Connected

**S3-Compatible Storage**
Backup Storage
Files · Backup
Connected

---

# 37. Add Account UX

```text
Add Account
    ↓
Choose provider
    ↓
Provider tells UI which authentication UI it needs
```

OAuth:

**Sign in with Google**

API key:

**Enter API key**

Credential provider:

fields specified by provider

CLI:

**Sign in to Claude Code**

The user never has to understand why one provider uses OAuth while another uses an API key.

---

# 38. Scope UX

Do not lead ordinary users with architecture terminology.

For a personal account simply show:

**Personal**

Administrator/device account:

**This device**

Future organization account:

**Managed by your organization**

Group:

appropriate shared/family/team wording.

Raw `scope=user` belongs in advanced/admin/`os-cfg`, not as the primary UX.

---

# 39. AI UX

## Settings → AI & Agents

Sections:

### Assistant

Backend
Model

### Voice

Speech recognition
Voice output
Realtime voice

### Coding Agents

Claude Code
Codex
Antigravity

### Avatar

Assistant backend
Voice
Avatar preferences

Backend dropdowns should show meaningful choices such as:

```text
Gemini — Personal Google AI
OpenAI — Work Account
Claude Code — Personal Subscription
```

Future local models appear separately:

```text
On this device
```

not under Online Accounts.

If a backend has no account:

**Add account**

If CLI is present but unauthenticated:

**Sign in**

If executable missing:

**Not installed**

---

# 40. Storage UX

## Settings → Storage

Sections:

### Cloud Drives

Shows mounted/available drives.

Creation defaults to **Only me**. The user selector is not rendered unless the
user chooses **Selected users**; **Everyone** and cross-user selections are
visibly administrator-managed and request elevation only on save.

If no suitable account:

**Add storage account**

which opens Online Accounts.

### Home Sync

User selects from eligible Online Accounts with Files capability.

No elevation for personal Home Sync.

The quick path synchronizes the current user's entire active home and applies
the standard cache/temporary-file exclusions automatically. **Customize**
reveals folder selection, direction, other-user/shared sources, and additional
exclusions. An empty relative path is valid only for a UID-brokered user-home
source; the shared-data root remains forbidden.

### Backup

Personal:

user may configure user-owned backup without admin elevation.

The quick path protects the current user's whole home on the recommended daily
schedule with standard retention and automatic cache exclusions. Workload,
system, shared-data, other-user, retention, power, and custom exclusion choices
live under **Customize**.

Device:

admin/elevation required.

Android Box data has an explicit stopped-only source. Wine runs in a Box. VM,
container, and installed-app inventory/configuration sources must remain absent
until workload-aware snapshot/export and staged-restore contracts exist; raw
copies of live workload directories are not an acceptable substitute.

Do not expose the underlying duplicate “storage account” object.

---

# 41. Migration/deprecation behavior

This work does **not** implement the OS 0.1 → 0.2 upgrade mechanism.

However, internal schemas must be versioned and migration-capable so the future upgrade system has a well-defined conversion target.

Deprecate:

```text
AiProviderKeysPanel
AiAgentRpc.saveProviderKey
AiAgentRpc.getProviderKeyStatus
user-facing Cloud Accounts
duplicated storage-provider credentials
```

Do not delete compatibility code until all current consumers have moved and regression tests pass.

Where practical, keep compatibility readers for one schema generation.

---

# 42. What this refactor does NOT touch

Do not opportunistically refactor:

* firewall
* SELinux
* App Center authorization
* Podman ownership model
* Incus ownership model
* Windows ownership
* Android ownership
* Wi-Fi
* Supernet
* Remote Desktop
* compositor
* upgrade pipeline

The cross-codebase audit found these will eventually benefit from the common scope vocabulary, but they do not need modification to complete this refactor. 

---

# 43. Stage execution protocol

**This instruction is mandatory for every stage.**

Before modifying code implementers must:

### A. Inspect

Re-open relevant current files.

Never implement from memory or this specification alone if the active source differs.

### B. Produce a short stage implementation plan

Include:

* files to modify
* files to add
* schemas affected
* compatibility impact
* tests to add/update
* docs to update
* risks

### C. Implement

Complete the whole stage.

Do not stop after skeletons/interfaces/TODOs.

### D. Test

Run existing + new stage-specific tests.

### E. Fix

Continue until stage tests are green.

### F. Documentation

Update existing canonical docs.

### G. Completion report

Report:

* what changed
* tests run and results
* remaining known issues
* docs modified
* confirmation that stage exit criteria are met

**Only then begin the next stage.**

---

# 44. Stage 0 — Baseline and guardrails

No architectural changes yet.

### Work

* run current Online Accounts tests
* Root1 storage tests
* session-agent security tests
* AI agent tests
* voice tests where available
* record baseline
* identify stale/duplicate documentation
* confirm current clean working tree/branch

Current test infrastructure already contains Root1 storage tests, Online Accounts tests, elevation-boundary tests, AI service tests and a two-user dev VM path. 

### Exit

Existing baseline failures clearly distinguished from regressions.

### Docs

Create/update the task/design status page describing refactor scope and explicitly state upgrade work is excluded.

---

# 45. Stage 1 — Scope foundation + persistence hardening

### Implement

Canonical scope enum in `runtime-kit/Scope.js`:

```text
user | group | device | organization
```

Contextual scope defaults (e.g., Online Accounts defaults missing record scope to `user`, but no blind universal default for arbitrary future resources). Ready for future unified authorization interface without hard-coded `isAdmin`, `wheel`, or role-name checks.

Atomic JS persistence helper in `runtime-kit/AtomicPersistence.js`:
- Temporary sibling file creation with restrictive mode from open (`0o600` default)
- Data write + file descriptor `fsync`
- POSIX atomic rename
- Parent directory file descriptor `fsync` for durable directory entry modification
- Mode and ownership preservation on existing file replacement
- In-memory per-file mutex queue to prevent lost-update races
- `readJsonSafe` distinguishing missing file (clean fallback) from corrupt file (structured logging via AppMageOS `Logger`, quarantine copy, fallback)

Migrate stores touched by this refactor:
* Online Accounts writes (`UserAccountService`)
* Keyring writes (`KeyringService`)
* User AI settings persistence (`AIAgentSettingsStore`)
* AI permission & trigger stores (`PermissionPolicyStore`, `PersistentApprovalStore`, `ThreadPermissionStore`, `AgentTriggerStore`)

No behavior changes yet beyond persistence safety, scope metadata, and concurrency hardening.
Strict production logging enforced (no `console.log` / `console.warn` / `console.error`).

### Tests

* valid scopes accepted (`user`, `group`, `device`, `organization`)
* invalid scope rejected with structured error
* contextual scope defaulting per store
* atomic write success (mode `0o600` verified on disk from initial creation)
* dual fsync (file fd + parent dir fd) executed
* simulated write failure leaves prior data completely intact (no 0-byte or partial files)
* temporary files cleaned up after successful and failed operations
* per-file concurrency serialization prevents lost updates under overlapping read-modify-write calls
* malformed/corrupt file logged via `Logger`, quarantined, and handled safely without unhandled crashes
* existing user account, keyring, and AI settings behavior unchanged

### Docs

Update:

* ownership/scope architecture
* persistence conventions
* developer guide

### Exit

No existing user workflow changes. All persistence operations durable and atomic. Dedicated Stage 1 test suite, system-ui-server test suite, and `just test-os-core` fully green.

---

# 46. Stage 2 — Root1 user-first authorization

### Implement

User-scoped resource creation/mutation without elevation.

Persisted ownership validation.

`assignedUid == callerUid` enforcement.

Mutation-by-ID ownership checks.

Drop user sync/backup subprocesses to user's UID/GID.

Device operations unchanged.

### Security tests

Alice must fail when attempting:

* Bob's account ID
* Bob's drive ID
* Bob's sync policy
* Bob's backup
* `assignedUid=Bob`
* paths outside Alice's allowed source
* symlink path escape
* hand-crafted RPC bypass

Admin/device behavior must remain unchanged.

### Docs

Update:

* Root1 authorization model
* user vs device execution model
* privilege/elevation developer docs

### Exit

User operations work without elevation **and** cross-user attack tests are green.

---

# 47. Stage 3 — Online Accounts authority

### Implement

Expand provider/auth model:

```text
oauth2
api_key
credentials
service_account
cli_session
```

Introduce device/system-backed Online Account support.

Add:

* account scope
* agentAccess
* capability discovery
* health/auth state
* clean provider descriptors

Add API-key providers currently used by AI.

Represent S3/B2 etc. as Online Account providers.

Do not move AI backend routing yet.

### Tests

* multiple accounts per provider
* OAuth account
* API-key account
* credentials account
* user Keyring secret never returned
* device secret never returned
* account removal cleans secrets
* health/status sanitized
* agent-use flag
* user cannot access another user's account

### Docs

Update:

* Online Accounts user guide
* provider-development guide
* credential architecture
* remove documentation implying Online Accounts means OAuth only

### Exit

Online Accounts is capable of representing every current external credential type.

---

# 48. Stage 4 — `os-cfg accounts`

Implement the full account command tree.

### Tests

Every command:

* human-readable
* `--json`
* invalid ID
* unavailable provider
* unauthenticated
* healthy
* expired/error
* user vs device authorization
* output contains **zero secret material**

Run automated grep/assertions against known test secrets.

### Agent test

Give the current AppMage agent only the `os-cfg accounts` capability and verify it can accurately answer:

> Which accounts do I have?

> Which account can provide realtime STT?

> Is Claude Code authenticated?

> Which accounts allow agent use?

without knowing internal RPC names.

### Docs

Generate/update canonical:

**`os-cfg accounts` Command Reference**

with examples.

### Exit

Accounts are fully observable/controllable through the canonical agent OS surface.

---

# 49. Stage 5 — Storage consolidation

### Implement

Replace duplicated cloud credentials with Online Account references.

Wire:

* Cloud Drives
* Sync
* Home Sync
* Backup remote provider access

User runtime credential materialization under `/run/user/<UID>`.

Device credential runtime materialization under `/run/appmage`.

User mount/session lifecycle.

Do not alter established rclone/Restic functional behavior beyond account integration and privilege correction.

### Tests

Google/Nextcloud/S3-style provider fixtures.

Verify:

* mount
* unmount
* stale FUSE recovery
* sync
* Home Sync
* backup
* restore
* logout
* login
* homed inactive
* credential refresh
* multiple users
* device account
* user account
* no duplicate secret created

### UX tests

No UI text or menu called:

**Cloud Accounts**

Storage directs account creation to Online Accounts.

### Docs

Update:

* Cloud Drives
* Home Sync
* Backup
* storage architecture
* remove old Cloud Account setup documentation

### Exit

Storage has exactly one external credential authority: Online Accounts.

---

# 50. Stage 6 — AI settings + AI Backend Manager

### Implement

Move user AI preferences to user configuration.

Preserve device defaults/security policy.

Introduce capability registry.

Introduce `AIBackendManager`.

Route existing:

* chat
* avatar inference
* STT
* realtime STT
* TTS
* streaming TTS

through backend resolution.

Existing `AIInferenceManager` remains working behind the cloud/API adapter.

Remove direct `ai-provider-key` credential lookup and resolve account credentials through Online Accounts.

### Tests

Mixed-provider configuration:

```text
Gemini chat
Deepgram realtime STT
OpenAI batch TTS
```

Verify each independent backend is selected.

Test:

* unavailable account
* disabled service
* agent-use disabled
* fixed backend
* auto backend
* multiple provider accounts
* model selection
* per-user isolation

Register a fake **local backend without an Online Account** and prove it resolves.

### Docs

Update:

* AI architecture
* backend/capability model
* AI Settings guide
* provider implementation guide

Remove Provider Keys documentation.

### Exit

API-key providers work exclusively through Online Accounts and AI activities independently select appropriate backends.

---

# 51. Stage 7 — Claude Code, Codex, Antigravity runtimes

Handle one adapter at a time **inside the stage**, with its own mini-plan/tests before proceeding to the next adapter.

Order may be based on whichever installed CLI has the cleanest supported structured interface.

For each:

### Inspect

* installed version
* `--help`
* auth flow
* structured/headless mode
* streaming event format
* cancellation
* session continuation
* approval mechanism

### Implement

Provider definition + `cli_session` Online Account.

Runtime adapter.

Normalized events.

Thread integration.

Project CWD.

Cancellation.

Authentication state.

Approval mapping where supported.

### Test

* executable missing
* unauthenticated
* authenticated
* session start
* streaming
* cancellation
* restart/resume where supported
* working directory
* tool/approval event where supported
* CLI crash
* malformed output
* process cleanup on logout
* no copied tokens
* no root execution

### Documentation

Each adapter gets a concise user + developer section.

### Exit

All three function through the same Agent UI/runtime abstraction.

---

# 52. Stage 8 — UX cleanup + full regression

Remove/deprecate final stale surfaces.

Final Settings IA:

```text
Online Accounts
Storage
AI & Agents
```

No separate Provider Keys.

No separate Cloud Accounts.

Run complete regression.

---

# 53. Final multi-user acceptance matrix

Use at least:

```text
adminuser UID 1000
normaluser UID 1001
```

Verify:

### Accounts

* Alice creates personal Google/API account without elevation
* Bob cannot enumerate it
* Bob cannot reference it by guessed UUID
* raw secret never enters frontend
* logout makes Alice's account unavailable

### Device accounts

* normal user cannot create/edit
* admin elevation required
* assigned user can consume but cannot administrate

### Storage

* personal drive mounts
* Home Sync works
* personal backup works
* jobs run with expected UID
* logout cleans/suspends
* device backup behavior unchanged

### AI

* Alice and Bob can select different chat/STT/TTS providers
* one user's API key cannot service another user's request
* avatar voice continues working
* realtime voice continues working
* tool approvals continue working

### CLI Agents

* Claude/Codex/Antigravity run under requesting UID
* correct project CWD
* sessions isolated between users
* cancellation works
* logout kills/cleans user runtime

### `os-cfg`

* complete account state visible appropriately
* cross-user state hidden
* machine-readable output stable
* no secrets
* capability resolution correct

### Reboot

* metadata survives
* Keyring survives
* device account survives
* no corrupt JSON
* no user resource incorrectly started before homed/session availability

---

# 54. Documentation requirements for every stage

Documentation is part of **Definition of Done**.

Implementers must search existing documentation before adding new pages.

Prefer updating canonical docs instead of creating duplicates.

Every stage must:

* update architecture docs
* update relevant user docs
* update developer/API docs
* update `os-cfg` documentation when commands change
* update diagrams when call flows change
* update schemas/examples
* remove stale terminology
* update changelog/task state
* run link/reference validation where available

At the end perform a repository-wide search for stale concepts including:

```text
Cloud Accounts
Provider Keys
AiProviderKeysPanel
old storage credential flow
old global-only AI settings claims
```

Any remaining occurrence must be either intentionally historical/deprecation documentation or fixed.

---

# 55. Logging requirement

This applies verbatim to every implementation task:

> **Production logging policy:** All implementation must use the established AppMageOS infrastructure logger. In JS/Bun services use the existing service logger (`this.log` or the established injected logger). In Python/Rust/native components use the existing logging mechanism for that subsystem. Do not introduce `console.log`, `console.error`, `print()`, ad-hoc stdout debugging, or temporary production logging. Sensitive values, OAuth tokens, API keys, passwords, CLI session tokens, generated runtime configurations and credential contents must never be logged at any level.

---

# 56. Final architectural result

When this is finished:

```text
                         ONLINE ACCOUNTS
              identity / auth / credentials / health
                    /          |           \
                   /           |            \
               Storage         AI          Phone/etc.
                  |             |
             accountRef        |
                               ▼
                      AI BACKEND MANAGER
                   capability/activity resolver
                     /        |          \
                    /         |           \
               Cloud API   CLI Agent    Local AI
                  |        Runtime       (future)
                  |       /   |   \
                  |    Claude Codex Antigravity
                  |
                  ▼
              AGENT RUNTIME
             /             \
      API Tool Loop       CLI Runtime
             \             /
              unified events
                    |
             AIAgentService
             /     |      \
          Chat   Avatar   Voice
```

And underneath all of it:

```text
Human UI
Agents / os-cfg
      ↓
user-session-server
      ↓
session-agent / authenticated caller UID
      ↓
Root1 where privilege is genuinely required
```

That is exactly why this refactor should be relatively safe: **we keep the working OS execution boundaries and replace the ad-hoc ownership/credential decisions above them with one coherent model.** The current audit confirms that the existing architecture already has the necessary seams; the main changes are ownership validation, credential consolidation, user privilege dropping, AI capability routing and UI cleanup. 

**Upgrade implementation comes only after all eight stages are green and this persistent model is frozen.** That way the upgrade path is written once against the architecture we actually intend to keep.
