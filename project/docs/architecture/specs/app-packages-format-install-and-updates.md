---
schemaVersion: 1
id: architecture/specs/app-packages-format-install-and-updates
title: 'App packages (.appmage): format, install and updates'
description: The signed read-only EROFS package used for every kind (app, web app, widget, applet, theme, experience), how it installs, mounts, updates by chunks, rolls back and is turned off.
guide: architecture
version: 0.1.0
created: 2026-12-06T16:06:22.857Z
updated: 2026-12-07T00:00:00.000Z
tags: [packages, apps, security]
links: []
last_updated: 2026-12-23
maturity: planned
---
# App packages (.appmage): format, install and updates

Code: `system-ui-server/src/server/creations/`
(`AppImage.js`, `AppPackages.js`, `AppUpdates.js`, `CreationPackages.js`,
`PublisherKeys.js`, `AppImageMounts.js`) and Root1
`appmage_dbus_server/app_images.py`. Commands: `caps create` / `os-cfg create -h`.

## 1. The file

One file per version, for every kind:

| Bytes | Content |
|---|---|
| 0-7 | `APPMAGE1` |
| 8-11 | big-endian length of the envelope |
| 12-… | envelope: UTF-8 JSON `{ body, signature }` |
| rest | the EROFS image |

`body` holds `format`, `id`, `kind`, `name`, `version`, `manifest` (app.json, or
creation.json for the other kinds), `files` (`[path, sha256, size]`, sorted),
`image` (`fs: "erofs"`, `compression: "lz4hc"`, `sha256`, `size`,
`verityDigest`), `chunks`
(the image's chunk index `[sha256, size]` in order), `chunking` (only when
`"block-4k"`; absent means content-defined, `"cdc-v1"`), `publisher`
(`key`: raw ed25519 public key in base64, `keyId`: the first 32 hex of its
SHA-256, `name`) and optionally `rotation`. `signature` is ed25519 over
`"appmage-package:v1\n" + canonical(body)` (JSON with sorted keys), or `null`
for an unsigned developer package. Because the image hash is in the body, the
signature covers every byte.

**Reproducible.** The builder copies the files with normalised modes (0644,
0755 when executable), refuses symbolic links, skips `node_modules`, `.git` and
`artifacts`, and runs `mkfs.erofs -zlz4hc -T0 --all-root -U<uuid from the id>
-x-1`. The same files give the same bytes (tested). EROFS compresses per file,
so a change stays local to the blocks of the files it touches.

**fs-verity digest.** `image.verityDigest` is the image's fs-verity file
digest (sha256, 4 KiB blocks, no salt). It is the standard Merkle-tree
computation in `FsVerity.js`, and it matches `FS_IOC_MEASURE_VERITY` from the
kernel; the test vectors were measured on btrfs. Verification recomputes it.

**Chunks.** An image of up to 2 MiB is cut at every 4 KiB block
(`chunking: "block-4k"`); a larger one by a gear-hash content-defined chunker
(min 4 KiB, average about 16 KiB, max 64 KiB; the masks test the hash's high
bits). With content-defined chunks an insertion moves the bytes after it, but
the cut points stay in place.

Why two kinds (2026-12-07): EROFS lays out its metadata and each
file's lz4hc clusters in 4 KiB blocks, so a one-line change rewrites a few
blocks and leaves the rest byte-identical where they were. Content-defined
chunks of 4–64 KiB put a small app in one or two chunks, so a one-line change
re-fetched the whole image: every Assistant-built app and web app so far is
4–15 KB. Block chunks cost one index entry per 4 KiB, so they stop at 2 MiB
(at most 512 entries, about 37 KB of envelope); above that content-defined
chunks keep the index small and already reuse most of the image.

Compatibility:

- The rule depends only on the image size, so builds stay reproducible.
- Older packages carry no `chunking` field and are read as content-defined;
  their index is self-describing (`[sha256, size]` in order), so the updater
  reads either kind and old repositories keep working.
- When the installed image and the update are cut differently, the updater
  cuts the installed image the update's way before matching hashes (images up
  to 8 MiB; larger ones fall back to what the installed index supplies, at
  worst a full fetch), so an install made before the change still reuses its
  unchanged blocks on its first update.
- The store and repositories only check that the chunks cover the image and
  match their hashes; they never recompute the chunking.

## 2. Keys

On the first package, the person's publisher key is created. It's an ed25519
key pair in their default keyring (Wallet), item type `appmage-publisher-key`.
It is used only to sign and never reaches the model or a log. A locked keyring
returns `KEYRING_LOCKED`. A deploy of the person's own app with no key falls
back to an unsigned local install.

**One key per store publisher (2026-12-08).** The computer had one key; it
was registered to one store account, and publishing as a second account
failed with `KEY_TAKEN`. The store is right to refuse one key for two
publishers (installs pin by key), so `PublisherKeys.js` keeps several items of
that type, each bound to `{portal, publisherId}` once registered there:

- `signer()` is the computer's default for local packages and deploys: the
  oldest key that isn't revoked (the key from before, when there is one).
- `signerFor(account)` is the key publishing as that account signs with;
  `AppStoreService.ensurePublisherKey()` makes and registers it on the
  account's first publish. An unbound key from before is tried first; the store
  either accepts it (it becomes that account's) or answers `KEY_TAKEN`, and it
  is marked `elsewhere` until its publisher signs in, when `listUploadKeys`
  binds it (`reconcileKeys`). Keys are never deleted, so installs pinned to
  them keep updating.
- A deploy signs with the key the last publish of that app used, else the key
  the installed copy is pinned to (when it is ours and not revoked), else the
  default. When that differs from the pinned key, the pinned key signs a
  rotation to it, so the store copy can still take over by provenance.
- Status per key: `active`, `new` (not registered yet), `revoked`,
  `elsewhere`. `AppStoreRpc.publisherKeys` lists them (never the private
  half); `AppStoreRpc.revokePublisherKey` revokes at the store when it is the
  signed-in account's (`SIGN_IN_AS_OWNER` otherwise) and marks it here.

Permissions: each install, update and rollback passes the live version's
declared permissions to the permission gate (`permissions/PermissionGate.js`):

- low-risk permissions are granted at install;
- sensitive ones wait for a prompt at first use;
- an update keeps the person's earlier decisions, and its added sensitive
  permissions are asked again;
- uninstall removes them all.

## 3. Install

`create install <file>` (`CreationRpc.installApp
{file}`) installs a package as **side-loaded**. A creation deploy installs as
**local**. Store installs follow when publishing lands.

Every install path calls the one install policy (`installPolicy` in
`creations/AppPackages.js`), whatever brought the package and whatever its
kind. No code installs a package by calling the lower-level functions
directly. In order:

1. The format, the image size and hash, the EROFS superblock and the
   signature are checked (`BAD_PACKAGE` / `BAD_SIGNATURE`).
2. An unsigned package is refused (`UNSIGNED`). Only the person can install
   one, each time by their own choice after a warning: App Center › My
   creations › Install an unsigned app (`CreationRpc.installUnsigned`, taken
   from a page only, never from the Assistant, an app or a program). An app
   folder chosen there is packaged first and then passes every other check
   here. There is no setting that allows unsigned packages in general.
3. The known-bad list is checked (`KNOWN_BAD`). Its entries are
   `{id?, keyId?, imageSha256?, reason}`, all named fields must match, and
   they come from `/usr/share/appmage/apps/known-bad.json` (image) plus
   `$XDG_DATA_HOME/appmage/apps/known-bad.json` (the store updates it later).
4. An id under `org.appmage.*`, or one the registry has as a system app, is
   refused (`SYSTEM_ID`).
5. **Pinning.** The first signed install pins its publisher key. A later
   version must use the same key, or carry a `rotation` (`oldKey` plus the
   old key's signature over `"appmage-key-rotation:v1\n<id>\n<newKey>"`).
   Otherwise the result is `KEY_CHANGED`. An unsigned package can't replace a
   signed one, and a package can't take an id installed from another source
   class (`ID_TAKEN`). A folder install can't replace a pinned install.
6. **Source.** A signed side-loaded package needs its source allowed once:
   `publisher:<keyId>`. Otherwise the result is
   `SOURCE_NOT_ALLOWED`, with the source and publisher name to ask the person
   about; then `create allow-source`. The list is in
   `$XDG_DATA_HOME/appmage/apps/sources.json`.
7. **Older versions.** A version older than the installed one is refused
   (`OLDER_VERSION`), also in an update. Going back is the person's rollback.
   The person's own local builds may go back. Parts compare by number, and a
   test version (`1.0.0-beta`) comes before its release (`1.0.0`).
   **Size.** An image is at most 2 GiB, and desktop content unpacks to at most
   1 GiB, checked against the signed list before and while it is unpacked
   (`PACKAGE_TOO_LARGE`, `NO_SPACE`).
   **Transport.** The store is reached over https only; plain http is accepted
   for this computer itself (loopback).
8. An update that declares permissions the installed version didn't is
   refused with `PERMISSIONS_ADDED` and the list, until the person accepts
   (`acceptPermissions` names the added permissions the person was shown; a
   version that wants anything beyond that list is refused again).
9. Apps and web apps go to `apps/<id>/versions/<slot>/` (`app.json`,
   `package.json` = the envelope, `image.erofs`). The new slot is written in
   full, then `state.json` points at it (atomic). The last 3 slots are kept for
   rollback. The data folder `app-data/<id>/` is never replaced.
   Each switch records the previous slot, trust, kind, version, image hash
   and active signer together in the account's private state. Rollback checks
   this record, the installed manifest, the package signature when present
   and the measured image digest before switching. The active signer follows
   the restored slot. The key authorized for future updates stays pinned
   across rollback and key rotation. A missing generation record requires a
   fresh install or update before rollback is available. Private records
   alone cannot authorize cross-account reuse.
10. Themes, widgets, applets and experiences are unpacked without mounting
   (`fsck.erofs --extract`). Every file is checked against the signed list,
   then the kind's own install runs (CreationService). Their pin and source
   are kept in the creation state.
   [Shared application storage](shared-application-storage.md#installing-updating-and-removing) can keep verified theme JSON and widget or applet HTML in the device store. Installation records and placement stay private.

## 4. Mount (Root1)

`installedAppRoot(id)` (CreationService) is the one hand-off that answers
"where are this app's files". The gateway and the backend host use it. For an
image install it calls Root1 `MountAppImage({id, slot, verityDigest})` and returns
`/run/appmage/apps/<uid>/<id>@<slot>`. It refuses a disabled app.
`releaseAppRoot` starts a 10-minute idle timer, then the image is unmounted.
After a reboot `/run` is empty, and the next launch mounts again.
Concurrent requests for one generation share one pending mount. An in-flight
unmount completes before reopening its slot. A different digest cannot reuse
the slot. A missing image on a packaged install fails closed. Only folder
installs can use the metadata directory itself as the application root.

Root1 never takes a path:

- **Who can call:** changes come only from the session server, through the
  session agent's typed verbs `app-image-mount` / `app-image-unmount`. The
  payload is `{id, slot, verityDigest?}`, nothing else, and is validated in
  Rust. Root1 checks that the caller is the verified agent and asks polkit
  `org.appmage.apps.mount` (rule 35). A direct call is refused, even from the
  person's own user manager (verified live). UID 0 is refused.
- **Private image path:** derived from the caller's UID through the
  resolver's data directory (`appmage_user_dirs.resolve(uid)["data"]`):
  `<data>/appmage/apps/<id>/versions/<slot>/image.erofs`, where `<data>` is
  `~/.local/share` for a person since 0.3 and
  `/var/lib/appmage/users/<uid>/data` for a var-layout account. It is opened from `/` one component at
  a time with `O_NOFOLLOW`, so any symbolic link is refused.
- **Device images:** When the private file is absent, Root1 can resolve an
  independent [device grant](shared-application-storage.md) for the active
  account UUID, Store app ID and slot. It verifies the approved digest,
  retention pin and service-owned file before mounting. The worker holds a
  read lease through unmount. A private package envelope with `storage`
  set to `device` directs the launcher to verify the signed Store generation
  before requesting that mount. This field cannot authorize access. See [installing, updating and removing](shared-application-storage.md#installing-updating-and-removing)
  for qualification status. Root1 checks the verified agent and polkit
  `org.appmage.apps.content` for both `AppImageContent` and
  `OpenAppImageForUpdate`. The former publishes, verifies or retires a
  single exact generation. The latter returns only its read-only file
  descriptor to the verified agent for a delta update. Both requests carry
  the app ID, slot, operation, generation, signed size, SHA-256 and
  fs-verity digest. No path, account or UID is accepted.
- **File checks:** a regular file owned by the expected principal, at most 2 GiB, with an
  EROFS superblock.
- **fs-verity:** at install the image file gets fs-verity enabled with
  `FS_IOC_ENABLE_VERITY` (sha256, 4096-byte blocks). The session does this as
  the file's owner, then checks that the digest equals the signed one or the
  install fails. The file is then immutable (any open for writing fails, even
  for root) and the kernel checks every read against its Merkle tree. btrfs
  (`/var`, `/home`) supports this natively. A file system without verity
  refuses the install (`VERITY_UNSUPPORTED`); there is no fallback.
- **Signed description:** Root1 reads the package's description (`package.json`)
  from the folder the image is in and verifies it itself, with the verifier it
  uses for updates (`signed_artifacts.verify_package`): the signature is by the key
  the description names, the description is for this app, and its
  `image.verityDigest` is the requested one (`BAD_SIGNATURE`, `DIGEST_MISMATCH`).
  A description with neither publisher nor signature is an app made on this
  computer, or installed with the developer setting for unsigned packages: it
  mounts for the person who has it and never becomes device content. Which
  publisher an app may come from is decided at install (§3), in the session.
- **Device content is always signed:** `publish` verifies the description of the
  staged image, whose SHA-256, size and fs-verity digest must be the published
  ones. For a theme, widget or applet the staged file must be a file of its signed
  package, of that kind and ID.
- **Measure:** Root1 runs `FS_IOC_MEASURE_VERITY` on the descriptor it opened.
  It must be sha256 and equal `verityDigest` (`DIGEST_MISMATCH`). A file
  without verity is refused (`NO_VERITY`).
- **Mount:** `mount(2)` in Root1 itself, with source `/proc/self/fd/<n>`. That
  is the same inode it measured: nothing is reopened by path, so there is no
  window to swap the file (`mount(8)` would canonicalise the path and reopen
  it). Flags `MS_RDONLY|MS_NODEV|MS_NOSUID`. The kernel reads file-backed
  EROFS directly (`CONFIG_EROFS_FS_BACKED_BY_FILE`), through the verity
  checks. Only private image results report the measured inode `{dev, ino}`.
  A root-only record in `/run/appmage/apps/.sources` binds the kernel mount
  ID to the measured source inode, digest and storage type. After a service
  restart, authorization and this binding must both match before reuse.
- **Unmount:** `UnmountAppImage({id, slot})`. There is nothing else to clean
  up: no copies are kept.
- **List:** `AppImageList` returns the caller's mounts.

## 5. Updates

The repository layout is the same for a local folder, `file://` and (later)
the store's CDN:

```
<repo>/<id>/index.json        { id, latest, versions }
<repo>/<id>/<version>.json    the signed envelope
<repo>/<id>/chunks/<sha256>   each chunk, stored once across versions
```

`create package <project> --repo <folder>` adds a version. `create update
<id> <repo>` then works as follows:

1. It reads the new envelope and checks its signature.
2. It reuses every chunk the installed image already has.
3. It fetches the rest, checking each chunk's hash.
4. It writes a full package and installs it through §3, so pinning,
   permissions and the atomic switch all apply.
5. It returns `fetchedBytes`, `reusedBytes` and `fullSize`.

A damaged chunk installs nothing.

The Store provider runs installation and updates in the App Center queue. The
Assistant and the listing dialog wait for that same task and receive its final
result, including permission requests. The task summary exposes the version
only. Cancelling a queued operation releases the pending caller.

Full packages stream into a private staging file with a byte limit. The
client rejects redirects and checks uncompressed response lengths. The
catalogue size describes the image. The download limit allows space for
the format header and envelope too. If the transfer length is absent or
encoded, progress stays indeterminate until the final byte count. Delta
assembly indexes the required offsets by hash. Each verified chunk goes
directly into all of its target positions. A changed chunking scheme uses
the bounded recut described above. The download total counts missing bytes
once per unique chunk. Setup, retrieval, verification and installation use
the common progress reporter, which limits intermediate download events to
ten per second and preserves the first and final known byte counts.

Measured:

| Test | Image | Fetched | Chunks fetched | Fetched share |
|---|---|---|---|---|
| Host: 32-file web app, one file changed | 1,028,096 bytes | 39,688 bytes | 2 of 53 | 3.9 % |
| VM, live (mkfs.erofs 1.9.4): 4-file app, 1.4 MB text, one line appended to one file | 626,688 bytes | 27,091 bytes | 2 of 37 | 4.3 % (95.7 % saved) |

Rebuilding the same version on the VM gave a byte-identical file.

Small images, one line changed in the middle of one file (host, mkfs.erofs,
images built from copies of the VM projects; 2026-12-07):

| Image | Size | Before (content-defined) | After (4 KiB blocks) |
|---|---|---|---|
| Water Tracker (`app-local-me-watertracker`, 4 files) | 12,288 bytes | 12,288 (1 of 1 chunk, 100 %) | 8,192 (2 of 3, 67 %) |
| Web app (`app-omnix`, 2 files) | 4,096 bytes | 4,096 (1 of 1) | 4,096 (1 of 1) |
| `local.test.Tiny` (4 files, 1.4 MB text) | 626,688 bytes | 40,771 (2 of 37, 6.5 %) | 12,288 (3 of 153, 2.0 %) |

An image of one 4 KiB block can't fetch less than itself, and a 12 KiB image
always rewrites its metadata block plus the changed file's block; the
absolute cost is what matters there (8 KiB).

Live on the dev VM (mkfs.erofs 1.9.4, copies of the same projects under new
ids in a scratch home; `updateFromRepo` reports): Water Tracker 12,288 →
8,192 bytes fetched; Tiny 40,771 → 12,288; the 4 KiB web app 4,096 either
way. An install with the old content-defined index updating to a block-cut
version fetched the same 8,192 / 12,288 bytes, reusing 4,096 / 614,400 bytes
of the installed image.

## 6. Kill switch

`create disable <id>` (or the known-bad list) turns the app off:

- `state.disabled = {reason, by, at}`;
- every slot is unmounted;
- it leaves the launcher registry;
- `installedAppRoot` refuses it;
- the person is notified;
- the data folder is kept.

A known-bad match is found when the app would start, and it is turned off
then. `disabled: false` turns it back on.

## 7. Not yet

- Background automatic updates while the app is not in use.
- Settings › Apps UI for sources and disabled apps.
- The image ships `erofs-utils` from the next build (added to `mkosi.conf`);
  the dev VM got the same snapshot package by hand.


## 8. Store API (OSPortal)

The portal side of the store is built in OSPortal, which documents its full
contract alongside the portal source. What the device needs:

- **Upload key.** Before the first submit, the publisher key (PublisherKeys,
  Wallet) is registered as an upload key:
  1. `StoreRpc.createKeyChallenge` returns a one-time challenge that expires in 5 minutes.
  2. The device signs it with ed25519, over
     `appmage-upload-key:v1\n<challengeId>\n<challenge>\n<publisherId>\n<publicKey>`.
  3. It sends the signature with `StoreRpc.registerUploadKey`.

  Keys can be revoked; a lost key is reset through an operator.
- **Submit.** `StoreRpc.submit {package: base64 .appmage, listing}`:
  - the package is at most 32 MiB by default;
  - the listing has a description, a category and up to 5 PNG or JPEG screenshots of at most 1 MiB each.

  The reply is the submission. When it is rejected, `problems[]` gives a
  `{code, message, fix, file?}` for each problem. `getSubmission`,
  `listSubmissions`, `withdraw` and `appeal` (once) follow it up.
- **Managed signing.** An approved package is re-signed with a per-app
  **store key**:
  - `body.publisher` becomes `{key, keyId, name, store: "AppMageOS Store"}`;
  - `body.provenance` keeps the upload key and the upload signature;
  - the image is unchanged, so the verity digest and chunks are the same.

  `verifyPackage` here accepts the result unchanged. Installs pin the store
  key, so a publisher's lost upload key never strands the app.
- **Install and update.** `/public/app-center/store/catalog.json` lists each app
  with its `appKey`, latest version, `packageUrl`, `repoUrl` and rating summary.
  The repository uses the `AppUpdates` layout
  (`repo/<id>/index.json`, `<version>.json`, `chunks/<sha256>`), so a store app
  is an https source pinned to `appKey`. Before downloading, call
  `StoreRpc.getDownload`: it records the install, and only people with an
  install can rate the app.
- **Kill switch.** `/public/app-center/store/kill-list.json` lists
  `{appId, version|null, reason}`. Feed it to the §6 disable path.
- **Ratings and reviews.**
  - People write and edit them with `StoreRpc.submitReview` (1–5 stars, one per person per app).
  - Publishers answer with `replyToReview`.
  - Anyone can report an app or review with `report`.
  - The public list is at `apps/<id>/reviews.json`.

## 9. The store on the device

One service, `AppStoreService`, reached through `AppStoreRpc` (every method
`system-only`, risk tagged: sign-in, key registration, publish, withdraw,
appeal, reply, review and report are `outward`; install, update and the
kill-list check are `local-write`). The portal address comes only from
`OSSupernet.getPortalUrl()`; `StorePortal` calls only `StoreRpc.*` and
`AuthRpc.login|logout`, and downloads only paths under
`/public/app-center/store/` on that same address, whatever host a catalog
URL names.

**Account.** App Center › My creations signs in with the AppMage Account.
The password goes only to the portal; only the session token is kept, in the
person's keyring (`appmage-store-session`). An expired token gives
`STORE_SIGN_IN_REQUIRED` and the UI asks again. All of this sits behind
`AppStoreService.accountSession()` (`current`, `start`, `end`), the one place
the Online Accounts OAuth account session will replace.

**Publishing.** `create publish <project>` (or Publish in My creations):

1. makes and registers the signed-in account's own publisher key once (§2; an
   ed25519 signature over
   `appmage-upload-key:v1\n<challengeId>\n<challenge>\n<publisherId>\n<publicKey>`;
   a key revoked at the store is replaced by a new one; a `KEY_TAKEN` for a key
   bound to this account is reported with the fix, `registerKey {newKey:true}`);
2. picks a version past the store's latest when none is given;
3. runs the creation's check and review and packages it (§1);
4. builds the listing (`creations/StoreListing.js`):
   - **icon**: the package's own icon (below), or a web app's cached site icon;
   - **screenshots** (at least one, PNG/JPEG, 1 MiB each): the files the person
     names (`screenshots`, only from their home), else the run check's, else a
     capture of the app's window (opened for it and closed again when it was
     not open). With none it stops with `SCREENSHOTS_NEEDED` and asks for them;
     the store also rejects a listing without screenshots (`NO_SCREENSHOTS`);
5. sends it with `StoreRpc.submit`.

**App icons (2026-12-07).** `app.json` `icon` may name a file in the package,
`icon.svg` or `icon.png` (at most 64 KiB; an SVG must be a plain picture: no
script, event handlers, embedded documents or outside references). The package
build puts it in the signed envelope as `body.icon` `{type, sha256, data}`, so
the installer and the store read it without mounting the image
(`creations/AppIcons.js`). The installer writes it next to `app.json`; the
registry gives that file to the dock, the launcher and the native trusted
frame, which names the app with its icon and has its own minimize, maximize
and close buttons (the session's GNOME `button-layout` is empty because
first-party apps draw their own controls, so the frame sets its own layout:
`shell/src/external_app.rs`). A Bootstrap Icons name still validates but shows
as the generic app icon.

`create submission list|status|withdraw|appeal` and `create review
list|reply` follow it up. A rejection lists its problems and next steps;
**Fix with the Assistant** opens a new Assistant conversation with them
(`create submission fix`), and Publish again resubmits.

**Installing.** The store is an App Center source (`store`). Install:

1. downloads the package and checks its signature (§3);
2. requires the id, the store's per-app key (`keyId` and key) and the verity
   digest to match the catalog entry;
3. installs with trust `store`, pinned to that key; other kinds go through
   the extension installer with the same trust;
4. records it in `<data>/appmage/store/installs.json`.

On the publisher's own computer the app is already pinned to their upload key.
A store copy is accepted there when its `provenance` (the upload key and its
signature over the body) verifies against the pinned key; the reverse holds
for their own later builds. A forged copy is refused.

**Updates** use §5 over https (`repo/<id>/…`), with the store key expected
before any chunk is fetched (`KEY_CHANGED` otherwise). An update that asks
for more permissions stops with `PERMISSIONS_ADDED` and the added list;
App Center shows them and **Allow and update** retries with them accepted.

**Ratings, reviews, reports:** `app store rate|report`, and in the App
Center details. A review needs the app installed.

**Kill list.** The service reads `kill-list.json` 45 s after the session's
deferred start and every 6 h after (`app store kill-list` checks now). Each
entry is applied once: a pulled app or web app is turned off through §6
(`by: "store"`, data kept; the reason names the store), and a pulled widget,
applet, theme or experience is removed. When the store restores an app (its
entry is gone), an app the store turned off comes back on; one the person
turned off stays off.

**Commands** (os-cfg and the Assistant): `create publish`,
`create submission list|status|fix|withdraw|appeal`, `create review
list|reply`, `app store status|search|details|install|updates|update|rate|
report|kill-list`. Publish, install and update always ask, even in Auto.
