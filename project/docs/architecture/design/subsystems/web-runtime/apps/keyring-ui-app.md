---
title: Keyring & Wallet (Secret Service) Subsystem
description: Architecture, D-Bus Secret Service API integration, and security design for the OS Wallet and Keyring manager.
status: active
date: 2026-08-11
guide: architecture
version: 0.1.0
last_updated: 2026-12-17
maturity: concept
---

# Keyring & Wallet (Secret Service) Subsystem Design

This document specifies the architecture, security standards, and integration protocols for the standards-compliant OS Wallet and Keyring system in AppMageOS.

---

## 1. System Architecture

The subsystem spans the native OS service level (D-Bus), the session coordination server (Node/Bun backend), and the web-native UI layer (compositor overlay and core desktop apps).

```
┌────────────────────────────────────────────────────────┐
│             APPLICATIONS & SYSTEM CLIENTS              │
│    (Chrome / VS Code / SSH Agent / secret-tool)        │
└───────────┬────────────────────────────────┬───────────┘
            │ (D-Bus: org.freedesktop.secrets)
            ▼
┌───────────────────────────────┐
│     D-BUS SECRET SERVICE      │
│  (appmage-dbus-daemon.py)     │
└───────────┬───────────────────┘
            │ (Local Unix Socket HTTP API)
            ▼
┌───────────────────────────────┐          ┌───────────────────────────┐
│       SYSTEM-UI-SERVER        │◄────────►│     FRONTEND WEB UI       │
│  • KeyringService (Core DB)   │ (RPC WS) │  • OS Wallet App          │
│  • KeyringRpc (Handlers)      │          │  • KeyringPrompt Overlay  │
└───────────────────────────────┘          └───────────────────────────┘
```

---

## 2. Standards Compliance: D-Bus Secret Service

To support standard Linux applications, we implement the freedesktop.org **Secret Service API** at the well-known bus name `org.freedesktop.secrets`.

### A. Interfaces & Objects
The D-Bus daemon exposes the following object path structure:
- `/org/freedesktop/secrets` (Implements `org.freedesktop.Secret.Service`)
- `/org/freedesktop/secrets/session/<id>` (Implements `org.freedesktop.Secret.Session`)
- `/org/freedesktop/secrets/collection/<name>` (Implements `org.freedesktop.Secret.Collection`)
- `/org/freedesktop/secrets/collection/<name>/item/<id>` (Implements `org.freedesktop.Secret.Item`)
- `/org/freedesktop/secrets/aliases/default` (the default collection again, at its alias path)
- `/org/freedesktop/secrets/prompt/<id>` (Implements `org.freedesktop.Secret.Prompt`)

### B. Session and Encryption Scheme
- **Sessions**: two algorithms are supported, `plain` and `dh-ietf1024-sha256-aes128-cbc-pkcs7`; any other algorithm is refused with `org.freedesktop.DBus.Error.NotSupported`, which tells libsecret to fall back to `plain`. The full contract is in §7.
- **D-Bus Secrets Exchange Structure**:
  Secrets are represented over D-Bus as a tuple `(o, ay, ay, s)`:
  1. `session`: Object path of the session (`Session` interface).
  2. `parameters`: Association parameters (empty for "plain" session).
  3. `value`: The actual secret value as a byte array (`ay`).
  4. `content_type`: MIME type of the secret (usually `text/plain`).

---

## 3. Multiple User-Controlled Databases (Zero Hardcoding)

Users are not restricted to a single pre-defined database. They have full ownership and control over their password files.

### A. Database Storage and Configuration
- **Arbitrary Paths**: Users can save database files at any location on their home directory (e.g. `~/.config/keyring.db`, `~/Documents/passwords.db`).
- **Configuration Index**: The `OSConfigurationService` maintains a user-specific list of registered database references:
  ```json
  {
    "keyrings": [
      { "name": "Default Keyring", "path": "/home/appmage/.config/default.db", "isDefault": true },
      { "name": "Work Secrets", "path": "/home/appmage/Documents/work.db", "isDefault": false }
    ]
  }
  ```
- **Portability**: Database files are completely self-contained and portable. A database can be copied, exported, or imported on another AppMageOS installation simply by referencing its path and providing its master passphrase.

### B. Transparent Auto-Unlock of the Default Keyring
To prevent user annoyance when third-party applications (like Google Chrome, VS Code, Git, etc.) attempt to store or retrieve secrets on startup:
- **Automatic Initialization**: On first login or if the default database does not exist, the system automatically creates a `default.db` database inside the user configuration directory (`~/.config/appmage/keyring/default.db`).
- **Session Key Generation**: The system generates a cryptographically secure random 256-bit key. It is stored only sealed, as `default.key.cred` beside the database (mode `0600`), by `systemd-creds encrypt --user` (`SealedKeyFile`, 2026-12-16). The seal binds the key to this machine's credential key (and TPM2 when present), its machine ID and the account's UID and name, so a copy of the folder (backup, home sync, disk image) does not carry a usable key. The same user opens it through systemd's credential service without root. A plaintext `default.key` from an earlier release is sealed, verified and then removed at the next keyring start. Where sealing is unavailable (no persistent host key and no TPM2, e.g. the live image) the key stays a private plaintext file.
  - **Trade-off**: restoring a home to a different machine or a reinstalled system (new machine ID) cannot open the default keyring. Moving a keyring between machines needs a password-wrapped export (future work).
- **Encryption Boundary Integration**: Since the user's home directory is already encrypted at rest by the AppMageOS persistent home overlay subsystem, storing the decryption key in the user's home directory is cryptographically secure.
- **Transparent Session Unlock**: When the `KeyringService` starts inside the user systemd session, it automatically opens the sealed key to decrypt and unlock `default.db` in volatile memory. Third-party applications can read and write to this default collection transparently without triggering manual password prompts or requiring user intervention. Opening the sealed key costs one `systemd-creds decrypt` (about 2 s on a TPM), so it happens once per session: `initKeyrings()` is a one-time start shared by every caller, and `autoUnlockDefault()` returns at once while the keyring is open, while a retry is scheduled or when the key was sealed elsewhere, with one run shared by concurrent callers. A lock wipes the key and contents from memory; the next caller that needs the default keyring opens it once more, and an open still running when the lock arrives is discarded (2026-12-16: a per-call decrypt kept `UserAccountService` from starting with nine accounts).
- **Authorization Boundary**: Even with auto-unlock, the interactive `KeyringPrompt` overlay can still enforce double-gate permissions when unknown or unverified applications attempt to read secrets.

### C. AES-256-GCM On-Disk Encryption Format
Each database is serialized as a JSON string and encrypted using **AES-256-GCM** to ensure confidentiality and cryptographic integrity. The file structure contains:

```json
{
  "version": 1,
  "salt": "a4d3f... (hex, 16 bytes)",
  "iv": "3c9f2... (hex, 12 bytes)",
  "tag": "e2a1b... (hex, 16 bytes)",
  "ciphertext": "f3b9c8d... (hex string)"
}
```

*   **Key Derivation**: The user's master passphrase is run through **PBKDF2-HMAC-SHA256** with:
    - Iterations: `100,000`
    - Salt: `16 random bytes` (stored in the file)
    - Output size: `32 bytes (256 bits)`
*   **Decryption Strategy**: Decrypted secrets are kept **only in volatile memory** (RAM) inside the Node `KeyringService` instance. They are wiped immediately upon explicit locking or session termination.

---

## 4. UI Components

### A. The OS Wallet App (`org.appmage.Wallet`)
A premium, responsive utility in the AppMageOS desktop environment:
- **Sidebar**:
  - Displays registered databases.
  - Interactive Lock/Unlock toggles next to each database name.
  - Controls to "Create Database", "Add Existing Database", and "Remove Database".
- **Details View**:
  - Grid/List view of credential cards containing:
    - **Title** (e.g., "Google Account")
    - **Username / Identifier**
    - **Password** (masked with toggleable visibility and copy button)
    - **URL** (launches default browser on click)
    - **Notes**
    - **Custom Attributes / Labels** (crucial for matching D-Bus lookup fields)

### B. KeyringPrompt Authorization Overlay
To protect credentials from rogue background applications, any D-Bus access request triggers an interactive screen-level prompt:
1. When a client calls `GetSecret` or `SearchItems` on a collection, `appmage-dbus-daemon.py` intercepts the call.
2. If the request requires authorization or the target collection is locked, the daemon suspends the D-Bus invocation.
3. The daemon dispatches an authorization request to `/api/keyring/authorize` via the local session Unix socket.
4. `KeyringService` processes this request, assigns a unique `promptId`, and notifies the `OsSystemOverlay` window.
5. The `OsKeyringPrompt` component displays:
   - Requesting application (extracted from connection metadata or PID).
   - Operation (e.g., "Google Chrome requests read access to 'Default Keyring'").
   - Action buttons: **"Allow Once"**, **"Always Allow"**, and **"Deny"**.
   - If the database is locked, it prompts the user to input the master passphrase.
6. User action completes/authorizes the prompt, sending the result back to the D-Bus daemon which completes the D-Bus method or returns an access denied error.

---

## 5. Keyring Service RPC API

```typescript
interface KeyringRpc {
  getDatabases(): Promise<{ path: string; name: string; locked: boolean; isDefault: boolean }[]>;
  createDatabase(payload: { name: string; path: string; passphrase: string }): Promise<{ success: boolean }>;
  addDatabase(payload: { name: string; path: string }): Promise<{ success: boolean }>;
  removeDatabase(payload: { path: string }): Promise<{ success: boolean }>;
  unlockDatabase(payload: { path: string; passphrase: string }): Promise<{ success: boolean; error?: string }>;
  lockDatabase(payload: { path: string }): Promise<{ success: boolean }>;
  getSecrets(payload: { path: string }): Promise<{ success: boolean; items?: CredentialItem[]; error?: string }>;
  saveSecret(payload: { path: string; item: CredentialItem }): Promise<{ success: boolean }>;
  deleteSecret(payload: { path: string; itemId: string }): Promise<{ success: boolean }>;
  respondToPrompt(payload: { promptId: string; action: 'allow' | 'deny'; duration: 'once' | 'always' }): Promise<{ success: boolean }>;
}

interface CredentialItem {
  id: string;
  label: string;
  secret: string;
  attributes: Record<string, string>;
  created: number;
  modified: number;
}
```

## 6. Runtime Synchronization Contract

`appmage-dbus-daemon.py` performs one synchronous registry import when it
starts, then refreshes the exported Secret Service objects every three seconds
with `GLib.timeout_add_seconds`. The initial import must never be registered
with `GLib.idle_add(sync_secrets)`: `sync_secrets` returns `True` to preserve
the periodic timeout, and the same return value on an idle source causes GLib
to invoke it continuously. That creates an unbounded Unix-socket request loop
between the D-Bus daemon and `user-session-server`, saturating the session and
eventually starving native application RPC traffic.

The source-level Secret Service regression test enforces the one-shot startup
call plus periodic-only refresh. Long-idle Technical Preview smoke tests must
also verify that both processes return to idle CPU and that opening a built-in
application still establishes `NativeTransport` after the idle interval.

## 7. Secret Service behaviour contract (2026-12-12)

This section is the expected behaviour of `org.freedesktop.secrets` as apps see
it. Code and tests cite it as "keyring spec §7.x". It follows the freedesktop
Secret Service API 0.2.

### 7.1 Who serves it

- `appmage-dbus-daemon.py` (systemd user unit `appmage-session-services.service`,
  D-Bus activatable through `org.freedesktop.secrets.service`) owns the name and
  exports the D-Bus objects. It holds no secret values and writes none to disk.
- `KeyringService` in the user's session server holds the keyrings, decrypts and
  encrypts transfer payloads, and writes the encrypted files. The daemon reaches
  it only through the user's own `/run/appmage/sessions/<uid>/runtime.sock`.
  The `/api/keyring/*` endpoints there refuse (403) any request the gateway
  proxied (it always carries `x-appmage-uid`), so no web page, app or browser
  tab at the gateway origin can reach the keyring backend over HTTP.
- If the session server is not running, calls fail with
  `org.freedesktop.Secret.Error.Failed` (or return empty searches); nothing is
  stored anywhere else as a fallback.

### 7.2 Sessions and transfer algorithms

- `OpenSession("plain", "")` returns an empty string output and a session path.
  Secret values travel as raw bytes and `parameters` is empty.
- `OpenSession("dh-ietf1024-sha256-aes128-cbc-pkcs7", ay client_public)`:
  the service creates a Diffie-Hellman key pair on the RFC 2409 1024-bit MODP
  group (generator 2), returns its public key as `ay`, and derives the session
  key as HKDF-SHA256 (no salt, no info, 16 bytes) of the shared secret padded on
  the left to 128 bytes. Each secret is AES-128-CBC with PKCS#7 padding;
  `parameters` is the 16-byte IV, freshly random for every secret sent.
  A public key that is not `ay`, is empty, or is outside 2..p-2 is refused with
  `org.freedesktop.DBus.Error.InvalidArgs`.
- Any other algorithm is refused with `org.freedesktop.DBus.Error.NotSupported`
  (libsecret then retries with `plain`). It is never accepted silently.
- Session paths are unique for the life of the daemon (`/session/s<n>`, never
  reused). A session belongs to the bus connection that opened it: a secret
  passed with another connection's session, or an unknown or closed session, is
  refused with `org.freedesktop.Secret.Error.NoSession`. A session closes on
  `Session.Close()` or when its owner leaves the bus, and its key is dropped.
- A secret that fails to decrypt (bad IV length, bad padding) is refused with
  `InvalidArgs`. Secret values must be UTF-8 text (every Wallet item is text);
  other bytes are refused with `InvalidArgs`, never stored mangled. The
  `content_type` is kept with the item and returned on read (default
  `text/plain`).

### 7.3 Collections and aliases

- Every registered keyring is one collection at
  `/org/freedesktop/secrets/collection/<file name without .db>`; the default
  keyring is `/collection/default`.
- The alias `default` always names the default keyring:
  `ReadAlias("default")` returns its collection path, and the same collection is
  also exported at `/org/freedesktop/secrets/aliases/default`, which is the path
  libsecret writes to when an app stores without naming a collection. Other
  aliases resolve by keyring name or file name, else to `/`.
- `CreateCollection(props, alias)` with an alias that already names a
  collection returns that collection and prompt `/` (no new keyring, no
  passphrase prompt), as the spec requires. A genuinely new collection needs the
  user to choose a passphrase, so it returns a Prompt (see 7.5).
- The service object exposes the `Collections` property.

### 7.4 Items

- `CreateItem(props, secret, replace)`: with `replace=true`, an existing item
  in that collection whose attributes are exactly equal to the new attributes
  is updated in place (same path, `Created` kept). Labels never decide a
  replace, and an item with different attributes is never overwritten. With
  `replace=false` a new item is always created.
- `SearchItems` matches items whose attributes contain all the queried pairs.
  Items in a locked collection are returned in the `locked` list as the
  collection path, without listing its items.
- `GetSecret`/`GetSecrets` encode the value for the caller's session (7.2).
- `Item.Delete` removes the item and saves the keyring before it returns.
- Every write is saved to disk (atomic replace) before the method returns, so
  an item survives a restart of the daemon, of the session server, logout and
  reboot.

### 7.5 Locking and prompts

- The default keyring is unlocked at session start from `default.key` (§3.B)
  and needs no prompt. Other keyrings start locked.
- `Unlock` returns already-unlocked objects at once with prompt `/`. For a
  locked keyring it returns a Prompt object instead of blocking the bus.
  `Prompt.Prompt(window_id)` shows the Keyring prompt overlay (labels and names
  in it are shown as text, never markup); when the person
  answers, the Prompt emits `Completed(dismissed, result)` with the unlocked
  paths (`ao`), or `dismissed=true` with an empty result on cancel, a wrong
  passphrase or the prompt's timeout. `Prompt.Dismiss()` cancels it the same way.
- `CreateCollection` for a new keyring returns a Prompt the same way; its
  result is the new collection path (`o`).
- `Lock` locks the named keyrings and wipes their decrypted data from memory.
- Known gap: reading from or writing to a keyring other than the default asks
  for approval inside the method call (`promptAuthorization`), not through a
  Prompt object, so that call holds the D-Bus daemon until the person answers.
  Tracked as a follow-up task; the default keyring never prompts.

### 7.6 Storage and protection at rest

- Keyrings are AES-256-GCM files (§3.C), written with mode `0600` in
  `$XDG_CONFIG_HOME/appmage/keyring/` (directory `0700`). Since 0.3 a person's
  `XDG_CONFIG_HOME` is `~/.config` in their home; the greeter, system and live
  accounts (and a person not yet moved) use `/var/lib/appmage/users/<uid>/config`
  ([where things live](../../storage/user-home-persistence.md#0-where-things-live-the-one-table)).
  The default keyring's key is `default.key.cred`, sealed with `systemd-creds`
  to this account; a machine that cannot seal keeps the plain `default.key`
  (`0600`) beside it, and the 0.3 move never copies a plain key into the home
  while a sealed one can replace it. A passphrase keyring's key is derived
  with PBKDF2 and never stored. Verified on `manual` 2026-12-17:
  `~/.config/appmage/keyring/{default.db,default.key.cred,settings.json}`.
- Honest limit: the default keyring at rest is protected by file permissions
  and by whatever encrypts `var` (whole-`var` LUKS2 on a protected install,
  nothing on a portable or unprotected one). There is no per-home
  encryption. With a plain `default.key`, root and anyone who can
  read the raw unencrypted disk can decrypt it. Binding the key to the login
  secret is tracked as a follow-up task.
- Decrypted items live only in the session server's memory. The daemon keeps
  only object paths, labels, attributes, timestamps and the per-session
  transfer key; never a stored secret value.

### 7.7 Logs

- No secret value, transfer key, DH key, passphrase or decrypted payload is
  ever logged, by the daemon or by `KeyringService`. Logs may name the method,
  the algorithm and the caller's process name; item labels and attributes are
  not logged either, since they can name accounts.
- The daemon logs to its systemd unit's journal (`journalctl --user -u
  appmage-session-services`), which only the user and administrators can read.
  It never writes a log file in a shared directory such as `/tmp`.

### 7.8 Who may read secrets (current rule, stated honestly)

- Any process of the same user that can talk to `org.freedesktop.secrets` on
  the user's session bus can search, read, write and delete every item in the
  default keyring without a prompt. This is the same trust model as GNOME
  Keyring and KWallet: the session bus is per user, and other users and
  system services cannot reach it.
- A Flatpak app reaches the service only if its manifest grants
  `--talk-name=org.freedesktop.secrets`; once granted it has the same access as
  a native app. There is no per-app isolation of items yet (no
  `xdg-desktop-portal` Secret portal backend, no app-ID tagging of items).
- A keyring other than the default asks the person to approve each read and
  write (7.5).
