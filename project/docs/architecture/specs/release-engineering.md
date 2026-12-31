---
title: Release Engineering
description: Versioning, changelog, release-notes, and build-numbering policy for AppMageOS.
guide: architecture
version: 0.1.0
last_updated: 2026-12-25
maturity: preview
---

# Release Engineering

How AppMageOS versions, changelogs, release-notes, and publishes releases, deterministically and repeatably.

This process is run as a fixed workflow under the general Workflow System spec — read that first if you want the mechanism by which this procedure is defined and enforced, rather than the procedure's content itself.

## 1. Versioning

- **Scheme:** [SemVer 2.0.0](https://semver.org) — `MAJOR.MINOR.PATCH`, optional `-PRERELEASE`, optional `+BUILD`.
- **Pre-1.0 rule:** while AppMageOS is pre-1.0, `MINOR` bumps may include breaking changes; `PATCH` is fixes only. This is standard SemVer pre-1.0 behavior, not a project-specific exception.
- **Source of truth:** `mkosi.version` at repo root. Every other artifact (git tag, `os-release`, `version.json`, changelog heading) is derived from it, never edited independently.
- **Tags:** annotated git tag `vMAJOR.MINOR.PATCH[-PRERELEASE]`, created on the exact commit that was built and published. Tags are never reused, moved, or deleted after publish — a bad release is yanked (§5), not un-tagged.
- **Version numbers may be skipped.** Not every `PATCH`/`MINOR` needs to ship. The only hard rule is monotonic ordering — each release orders higher than the last.
- **Pre-release channels:** `-alpha.N`, `-beta.N`, `-rc.N` suffixes for anything before a final release (e.g. `0.2.0-rc.1`). These sort before the final version per SemVer precedence rules and are used for internal or early-access builds. "Technical Preview" builds use this channel.

### 1.1 Pre-release builds between releases

An image built after a release and before the next one carries the next
version with a pre-release suffix in `mkosi.version`, so it can never be
mistaken for the released version or for the next final one: after 0.2.0,
the next build is `0.3.0-alpha.1`, then `-alpha.2`, and so on. OS updates are
ordered by the channel's `releaseSequence`, not by this string: the final
release needs a higher number than any test image or candidate before it, or a
computer that runs one of them would call itself up to date. A release build
stops when it isn't. The release cut (§9, step 6) sets the final `X.Y.Z`.

### 1.2 Image size, slot layout and custom packages

What may enter an image, how large it may grow, how the release root is
compressed, the install-time slot sizes and the custom-package allowlist are
specified in [Image size, compression and partition layout](image-size-and-partition-layout.md).

### 1.3 Per-app qualification exception

The 0.2.x per-app qualification exception is extended to exactly 0.3.0 and exactly 0.3.1. Run the prebuild audit. Incomplete coverage is
disclosed in known issues; for 0.3.1 the audit's output is kept with the build records instead. No release text may say that all apps
were checked. Invalid audit inputs and execution errors still fail the
build. Every other version, 0.4 included, retains strict qualification.
Installer and delta-upgrade scenarios and both live and installed hardware
checks on the exact artifact remain mandatory before tagging.

## 2. Build numbers

- **Field:** `BUILD_ID` in `/etc/os-release` (the standard freedesktop.org field for this — not a bespoke one).
- **Format:** `YYYYMMDD.<git-short-sha>`, e.g. `20260814.a3f9c1e`.
- **Generation:** fully automatic at build time (`date -u +%Y%m%d` + `git rev-parse --short HEAD`). No manual step, always unique, never affects version precedence.
- **Where it appears:** `os-release` (`BUILD_ID=`), and mirrored into `version.json` (§1.4) as `buildId`.

## 3. Changelog vs. release notes — two files, different publish timing

These are kept separate on purpose so that in-progress work is never visible on the live site before a release actually ships.

| File | Location | Publish timing | Audience |
|---|---|---|---|
| `CHANGELOG.md` | repo root (git only, **not** under `project/docs/`) | Updated incrementally, one PR at a time, under `## [Unreleased]` | Developers, repo readers |
| `release-notes.md` | `project/docs/user/release-notes.md` | Updated **only** by the release workflow, **only** at the version-cutover step | Website / end users |

**The invariant:** nothing except the release workflow's cutover step (§1.6, step 4) ever writes to `release-notes.md`. Because `project/docs/` may be republished many times between releases (typo fixes, unrelated page edits), and every such publish goes live immediately, `release-notes.md` must never contain anything not yet released — and it can't, because nothing else touches it. This is enforced by convention + code review, not by a runtime visibility flag.

`CHANGELOG.md` format: [Keep a Changelog](https://keepachangelog.com) — fixed categories `Added / Changed / Deprecated / Removed / Fixed / Security`, `## [Unreleased]` at the top at all times.

`release-notes.md` format: one page, all releases, newest first (`## v0.1.0 — 2026-08-14 {#v0-1-0}`; the explicit `{#vX-Y-Z}` id is the stable anchor `version.json` links to), populated by carrying over that version's changelog section, lightly reworded for a user audience if needed. Same underlying facts — cannot drift from the changelog because it's copied from it, not independently authored.

## 4. `version.json` — the website's source of truth

Written by the release workflow at build time into `dist/public/version.json`, published alongside the artifact:

```json
{
  "version": "0.1.0",
  "buildId": "20260814.a3f9c1e",
  "releaseNotesUrl": "/docs/user/release-notes#v0-1-0",
  "publishedAt": "2026-08-14T18:32:00Z"
}
```

The OSPortal downloads page reads this (in addition to the existing `/artifacts/index.json` file listing) to show "Latest version: 0.1.0" and link to release notes, instead of inferring a version string from a filename. Because this file is only ever written during a release build, the website cannot show a version that hasn't actually shipped — regardless of how many times other parts of the site get redeployed.

## 5. Yanking a bad release

If a published release is found broken after the fact:

1. Remove its artifact from the live downloads listing (delete/move out of `dist/public/` on the download host — the artifact stays archived, §1.7, it's just not the advertised download).
2. Edit its `release-notes.md` entry in place to prepend `**[YANKED]**` and a one-line reason. Never delete the entry — history stays honest.
3. Do **not** delete or reuse the git tag.
4. Cut a new release (patch or minor, per judgment) with the fix. The yanked version number is never reissued.

## 6. Artifact retention

- The downloads page shows the latest release only.
- All previously published artifacts remain reachable via an archive index (`/artifacts/archive` or equivalent listing) rather than being deleted — needed for bug reproduction and rollback.
- Retention policy (how far back, disk-budget limits) is intentionally left open for now; revisit once storage becomes a real constraint.

## 7. Signing

Every artifact a machine or a person must trust is signed with a key that
exists only offline and in a hardware key. Decided 2026-12-17: new
keys for 0.3, made offline, imported into a PKCS#11 hardware key (pico-hsm
on an ESP32-S3 now, YubiKey PIV later), never generated on the device, with
an encrypted backup kept apart. No PGP.

### 7.1 Keys

| Key | Algorithm | Signs | Public half | Used by |
|-----|-----------|-------|-------------|---------|
| `secureboot-root` | RSA 2048, self-signed CA, pathlen 0, 20 y | signing certificates and the PK/KEK/db enrollment files, at a ceremony only | UEFI db; a future shim's vendor certificate | nothing at build time (offline, backup only) |
| `secureboot-signing` | RSA 2048, leaf of the root, codeSigning, 5 y | systemd-boot and the UKIs | chains to the root in db | `build-os.sh` |
| `pcr-signing` | RSA 2048 | the UKI's PCR 11 policy for the disk unlock | in each UKI and in the image | `prepare-pcr-unlock-key.sh` |
| `verity` | RSA 4096, X.509 | dm-verity root hash (PKCS#7) | kernel keyring | not wired yet |
| `update-signing` | ECDSA P-384 | OS-update channel pointer and manifests | `mkosi.extra/usr/lib/appmage/update/trusted-keys/*.pem` | `sign-update-manifest.sh` |
| `download-signing` | ECDSA P-384 | the downloadable image (`.img.xz.sig`) | `signing/download-keys/*.pem`, published as `AppMageOS-download-signing-key.pem` | `build-installer-media.sh` |

All six are made in one offline run by `scripts/release-keys/` (see its
`README.md`). A release build makes the Secure Boot and PCR signatures on the
hardware key: `build-os.sh` gives mkosi and ukify the keys' PKCS#11 addresses,
and refuses to start without the hardware key. It never reads a key file. The
all-phase PCR policy is signed with `secureboot-signing`, the one that opens the
disk with `pcr-signing`
([Disk Encryption](disk-encryption-and-home-storage.md) §5.3). A dev build uses
keys made on the workstation. The verity signature is not made yet.

Secure Boot is a two-level hierarchy so the signing key can be replaced, and
a Microsoft-signed shim adopted later, without re-enrolling any machine:
firmware trusts the root certificate in `db`, and EDK2 accepts an
Authenticode signature whose signer chains to a `db` certificate (OpenSSL
`PKCS7_verify` with the `db` certificate as trust anchor, partial chains
allowed, any purpose: `CryptoPkg/Library/BaseCryptLib/Pk/CryptPkcs7VerifyCommon.c`),
the same way the Microsoft UEFI CA in `db` admits binaries signed by
Microsoft's signing certificates. The ceremony checks it: systemd-boot signed
by the leaf passes `sbverify` against the root and fails against an unrelated
certificate. The root also signs the PK/KEK/db enrollment files once, so no
build needs the root key.

**Enrollment keeps Microsoft's certificates.**
mkosi's `SecureBootAutoEnroll=` is off in both profiles: it (and `bootctl
--secure-boot-auto-enroll`) writes `loader/keys/auto` with only our
certificate as PK, KEK and db, so enrolling it removed Microsoft's keys and
with them Windows on the same machine and Microsoft-signed option ROMs
(discrete GPUs, some NICs and storage controllers: a black screen). Instead
the ESP carries `loader/keys/AppMageOS/{PK,KEK,db}.auth`:

| Variable | Contents |
|----------|----------|
| PK | our certificate |
| KEK | ours + Microsoft Corporation KEK CA 2011, KEK 2K CA 2023 |
| db | ours + Windows Production PCA 2011, Windows UEFI CA 2023, Microsoft UEFI CA 2011, Microsoft UEFI CA 2023, Option ROM UEFI CA 2023 |

The Microsoft certificates are pinned in `signing/secureboot/microsoft/`
(official links, compared with `microsoft/secureboot_objects`, SHA256SUMS,
sources in its README); our entries carry owner GUID
`577320ca-dd60-4cf1-9aec-e17b3b7b5cc7`, Microsoft's carry
`77fa9abd-0359-4d32-bd60-28f4e78f784b`. One script makes the files,
`scripts/release-keys/secureboot-enroll.sh`: the ceremony runs it with the
root key (`public/secureboot-enroll/`, also `run.sh enroll <dir>` from a
restored backup); `build-os.sh` calls `scripts/secureboot-enroll-files.sh`,
which ships the ceremony files from `signing/secureboot/enroll/` (after
checking that the signing certificate chains to `root.crt` there and that db
and KEK hold the root and every Microsoft certificate) or, for dev and test
releases, makes them from the signing key itself (dev: `mkosi.key`).
`mkosi.extra/efi/loader/loader.conf` sets `secure-boot-enroll manual`:
systemd-boot (>= 253) then only lists "Enroll Secure Boot keys:
AppMageOS" while the firmware is in Setup Mode and enrolls when
it is chosen, never by itself (the default `if-safe` would auto-enroll a
directory named `auto` in a VM). On real hardware it shows a 15 s abortable
warning first (`secure-boot-enroll-timeout-sec`). Verified 2026-12-17 on a
Secure Boot OVMF VM (`just instance <name> configure ... --secure-boot`):
the entry enrolls, the firmware leaves Setup Mode with Secure Boot on, PK/KEK/db
read back as above, the signed systemd-boot and UKI boot, an unsigned and a
foreign-signed EFI binary are refused, and Microsoft-signed shim loads.
Follow-ups: no `dbx.auth` is shipped (firmware that clears dbx with the keys
starts with an empty revocation list until Windows updates it); the live
medium's menu is hidden, so a person taps Space to reach the entry; an
in-OS "Enroll and restart" could use `bootctl set-oneshot
secure-boot-keys-AppMageOS`.

**Machines installed before 2026-12-17** still have `loader/keys/auto` (our
certificate only, all-zero owner GUID) on their ESP. One module,
`/usr/lib/appmage/appmage_secureboot_keys.py` (`refresh()`), brings such an ESP
to the layout above, and runs at three points: the update finalize step (after
the new UKI is committed), the update engine on the first good boot of a new
release (`system_update.mark_boot_result`, which covers updates whose finalize
predates the module) and the installer's boot-image refresh on a reinstall or
coexist install. It removes an `auto` folder (on the ESP or XBOOTLDR) only when
every file in it is an `.auth` enrollment file and every entry is an X.509
certificate that is ours: identical to, or verified by `openssl verify
-partial_chain` against, a certificate the current AppMageOS
files carry under our owner GUID. A folder with any other certificate, a
Microsoft entry, a hash, another file or anything unreadable stays. It then
installs the AppMageOS folder (from the medium, or from the
image's copy in `/usr/share/appmage/secureboot/`, which `build-os.sh` adds
because the image's own `/efi` is hidden under the mounted ESP) and makes
`loader.conf` say `secure-boot-enroll manual`, leaving every other line and a
`manual` or `off` the person set. Every step is best effort: it never fails an
update or an install. Tests: `tests/test_secureboot_keys_refresh.py`.

### 7.2 Why ECDSA P-384 for updates and downloads

It is the strongest signature both target devices can hold **and import**:

- pico-hsm supports secp384r1 and ECDSA with SHA-384, and imports external
  keys (wrapped under its DKEK, see the ceremony README).
- YubiKey PIV has had ECC P-384 (`ECCP384`) since firmware 5.0; 5.7 adds
  RSA 3072/4096 and Ed25519. Imported with `ykman piv keys import`.
- Ed25519 was rejected: PIV only from 5.7, and PKCS#11 EdDSA support in the
  OpenSSL and OpenSC tool chain is not uniform. RSA stays where the consumer
  requires it (UEFI db, TPM 2.0 PolicyAuthorize, kernel verity).

The Secure Boot leaf is RSA 2048, the size every firmware verifies
(Microsoft's UEFI CA and its signing certificates are RSA 2048). The root is
RSA 2048 as well, today's standard: Microsoft's own 2023 KEK is RSA 2048 ("KEK 2K CA 2023"), and
some firmware refuses RSA 4096 keys. The root cannot change without
re-enrolling every machine.

### 7.3 Making a signature

`scripts/lib/release-signing.sh` is the only signing code. Each role reads
its key from an environment variable or a git-ignored local build environment file:

| Role | Variable | Trusted keys (the signature must verify with one) |
|------|----------|---------------------------------------------------|
| update | `APPMAGE_UPDATE_SIGNING_KEY` | `APPMAGE_TRUSTED_KEYS_DIR`, default the image trust directory |
| download | `APPMAGE_DOWNLOAD_SIGNING_KEY` | `APPMAGE_DOWNLOAD_KEYS_DIR`, default `signing/download-keys` |

The value is a private key file (test releases) or a PKCS#11 URI such as
`pkcs11:token=...;id=%04;type=private`, with `APPMAGE_PKCS11_MODULE` naming
the device's module (`/usr/lib/opensc-pkcs11.so`). The file is hashed with
SHA-384 by `openssl`; a key file signs with `openssl dgst -sign`, a device key
with OpenSC `pkcs11-tool --mechanism ECDSA --signature-format openssl`.
The PIN is asked on the terminal, or read from a `pin-source=file:` attribute;
never from argv. Before `<file>.sig` is kept, it is verified with the key's
public half, and that public half must be a trusted key of the role; a
signature nothing would accept is refused instead of published.

`release-signing.sh` does not use the OpenSSL pkcs11 provider: pkcs11-provider 1.3 with OpenSSL 4.1
(the pinned Arch snapshot) fails digest-sign and crashes on exit (tested
2026-12-17 against SoftHSM).

### 7.4 Checking a signature

- **Installed machines**: `system_update.py` (through `signed_artifacts.py`) downloads `channels/stable.json`
  and the release `manifest.json` with their `.sig`, and accepts each only if
  `openssl dgst -sha384 -verify <key> -signature <file>.sig <file>` succeeds
  for **any** key in `/usr/lib/appmage/update/trusted-keys/`. No key, a
  missing or empty signature, or no matching key fails closed with the same
  error codes as before (`verify` for a bad signature).
- **Downloads**: people check `AppMageOS-<v>-x86_64.img.xz.sig` with the
  published `AppMageOS-download-signing-key.pem`
  ([Download & Verify](../../user/getting-started/download-and-verify.md)).

### 7.4.1 What the client checks

Anything root downloads and then installs, merges, mounts or boots is verified first by the one
verifier, `appmage_dbus_server/signed_artifacts.py`: a signature by a trusted release key (for an app package: by the key its description names), the hash
from the signed document, and what the document says it is for. The address it came from is never
part of the decision.

| Document | Signed by | Also required |
|---|---|---|
| `channels/<channel>.json` (`os-channel`) | update key | product, kind, channel, profile, architecture, release sequence at or above the floor, issue time, **expiry**, version, manifest hash |
| `releases/<v>/manifest.json` (`os-manifest`) | update key | the same binding, the pointer's version and sequence, root hash and artifact hashes. No expiry of its own: it is only accepted through the hash in a pointer that has one |
| `appmage-<id>.payload.json` (`extension`) | update key | the same binding, expiry, the extension's id, the image's size and SHA-256; never lower than the sequence last installed |
| `releases/<v>/container.json` (`container-image`) | update key | the same binding, expiry, the version asked for, sizes and SHA-256 of the image's two files and the fingerprint Incus gives it; never older than one recorded before |
| an app package's `package.json` | the package's publisher key (ed25519), or the App Center's key for that app | the app's ID, the image's fs-verity digest; for device content also its SHA-256 and size. Details: [app packages](app-packages-format-install-and-updates.md) §4 |

- **Floor.** A computer never installs a release below the higher of its image's own sequence
  (`/usr/lib/appmage/release.json`, inside the verified root) and the highest sequence it has staged.
- **Release sequence.** `mkosi.release-sequence` holds `<version> <number>`. The build stops when its
  version is not the one in `mkosi.version`, so every version, pre-releases included, gets a new and
  higher number. `package-os-update.sh` refuses a number other than the image's.
- **Clock.** The expiry is compared with the clock, or with the image's build time when the clock is
  before that. A computer with a lost clock is never refused for good. An expired pointer changes
  nothing on the computer; Settings says that the information is out of date and to check the date.
- **Refreshing the pointer.** A pointer is valid for 90 days (`APPMAGE_CHANNEL_VALID_DAYS`). Before it
  expires, `scripts/refresh-update-channel.sh` gives the same pointer a new expiry and signs it, and
  `publish-os-update.sh` publishes it.
- **Warning before the end.** From 30 days before the expiry `just check-update-channel` fails and says what to
  run. `.github/workflows/update-channel.yml` runs it every Monday on the public repository, where a failed run
  mails the maintainers. While the channel isn't published (404) the run passes with a warning that says so.
  `publish-os-update.sh` refuses to upload a pointer with less than 30 days left.
- **Issue time.** Information issued more than a day in the future is refused like an expired one, because then
  the date here or the date of the signing is wrong. A lost clock is not used for this.
- **Before the commit.** The finalize step compares the staged manifest with the verified hash, reads
  the root hash out of the UKI and stops if either differs or if the person cancelled.
- **The container image** is made and signed by `package-os-update.sh` in the same step as the manifest and the channel
  pointer (`package-container-image.sh`). `publish-os-update.sh` publishes no release without it, with files that differ
  from the description, or with a signature that no trusted release key made. A release image accepts no test key;
  development images also accept the workspace's own key.
- **Extensions** come from the computer's own portal over https. `publish-subsystems.sh` binds and
  signs each description. An extension installed earlier keeps working; its next install or update is
  verified. Development images also accept the workspace's own key and http.

`scripts/update-metadata.py` is the only writer of these fields and
`scripts/test/update-metadata.test.sh` compares them with what the client requires.
`scripts/check-root-downloads.py` (build, `just sync`, `scripts/test-all.sh`) fails on a root download
that neither calls the verifier nor says where it is checked.

### 7.5 Rotation

Several keys may be trusted at once. To rotate the update key: add the new
public key to the trust directory, release an image that trusts both, then
sign with the new key; drop the old key from the trust directory in a later
release. A release build warns when the trust directory holds no key, since
that image could never update.

### 7.6 0.2 cannot update to 0.3

0.2 trusts only its PGP update key, which 0.3 no longer signs with, and only
our own machines run 0.2. They move to 0.3 by reinstalling with "keep my
files". The 0.2 PGP keys are retired; `signing/appmage-release.pub.asc` is
kept only so old 0.2 downloads can still be checked.

## 8. Drift is possible — this is not a fully self-enforcing system

`mkosi.version`, the git tag, `os-release`'s `VERSION_ID`/`BUILD_ID`, and `version.json` are only guaranteed to agree if they were all produced by the same workflow run. Nothing stops someone from hand-editing `mkosi.version` directly, or pushing a tag manually without running the release steps — that would silently desync them, since each file is written independently at a different step.

**`scripts/verify-release-consistency.sh`** is the gate that catches this: it compares `mkosi.version`, the git tag on `HEAD` (if any), and `dist/public/version.json`, and fails loudly (non-zero exit, printed mismatch) if any of them disagree. `scripts/publish-release.sh` runs it automatically before publishing — a publish cannot proceed while these three are out of sync. This is a check, not a fix: if it fails, the correct response is to find out *why* they diverged (usually: someone skipped a step or two workflow runs interleaved), not to silence it.

Known gap it does **not** catch: a crash mid-build between writing the image and writing `version.json` could leave a stale `version.json` next to a newer artifact, or vice versa. The workflow's step ordering (§9) minimizes this window but doesn't eliminate a crash-mid-step case; re-running `build-installer-media` regenerates both together and is the recovery path if this is ever suspected.

**`scripts/check-source-rules.sh`** is the one list of checks of the source tree. The image build, `just sync` and `scripts/test-all.sh` all call it, so a tree that passes one of them passes the checks of the others. A new check gets its line there; `scripts/test/check-source-rules.test.mjs` fails on a check that is in no list, and on a second list. It is run after every merge, before the next one.

### 8.1 Subsystem sysext compatibility (`SYSEXT_LEVEL`)

The [Android and Wine Box providers](linux-boxes.md) are outside the extension release process. For optional `systemd-sysext` images, extension release files must declare `ID=appmageos` and `SYSEXT_LEVEL=2026.06`. `systemd-sysext` merges an extension only when these match the host's `os-release`, so a core release that changes either value without matching subsystem images leaves every installed subsystem unmerged after the upgrade.

Policy:

- `SYSEXT_LEVEL` names a compatibility epoch, not a release date. It changes only for a breaking change to what a subsystem image depends on from the core: the ABI of host libraries a subsystem links against, the layout of `/usr` paths it overlays, or the subsystem payload/manifest schema. An ordinary release keeps the level, and existing subsystem images keep working.
- A release that changes the level must rebuild and republish every subsystem sysext at the new level before the core release is published.
- The level is written in six places: `mkosi.extra/etc/os-release`, `subsystems/base-tree/usr/lib/os-release`, each subsystem's `build-base/usr/lib/os-release` and `sysext.extra/.../extension-release.*`. `scripts/build-sysext.sh` and `scripts/check-subsystems.sh` require the exact value, so changing the core `os-release` alone fails both. That is a tripwire, not a release gate: nothing yet stops a core release from shipping while the published subsystem images are at an older level.

## 9. The release workflow (procedure)

Implemented as the release workflow (§2 describes the mechanism; this is its content):

1. **Preconditions** — clean working tree, on the correct branch, target fixes actually merged. Checked with real commands; abort on any failure.
2. **Determine bump** — ask (if not stated) which SemVer segment: major / minor / patch, and whether this is a pre-release channel build.
3. **Cut `CHANGELOG.md`** — rename `[Unreleased]` → `[X.Y.Z] - YYYY-MM-DD`. Abort if the section is empty (nothing to release).
4. **Write `release-notes.md`** — append the new version section, carried over from the changelog. This is the one and only place that writes to this file.
5. **Bump `mkosi.version` and `mkosi.release-sequence`** (§7.4.1).
6. **Commit** — `chore(release): vX.Y.Z`.
7. **Build** — produces the image, and generates `BUILD_ID` + `version.json` as part of the build step.
8. **Verify artifact** — the checksum matches the built file.
9. **Tag** — annotated `vX.Y.Z`, on the release commit.
10. **Publish** — push artifact and checksum to the download host, read them back from the public address, then push `version.json`.
11. **Post-publish verification** — `version.json` matches the tag, the downloads page reflects the new version, and a computer with the previous release updates from the public address.
12. **Push** — commit and tag to remote.
13. **Start the next list of new commands** — `node scripts/generate-agent-catalogue.mjs --released vX.Y.Z`, and commit `released-commands.json`. From then on a command counts as new when this release did not have it ([catalogue §4.2](../design/subsystems/ai-abstraction/agent-capability-catalogue-and-full-coverage.md)).

Any step failing halts the workflow. No step is skipped or reordered "because it's probably fine."

This procedure is defined as a workflow per the Workflow System spec, which governs its file format, trigger phrases, and execution rules.

### Download delivery

Release images, update roots and chunks are served from object storage
behind a CDN. Large objects (full images, update roots, VM disks) are not
cached at the edge, so ranged requests always reach the origin and return
206. Signatures, checksums, manifests, chunks and small objects are cached.
Release keys are immutable: a published key is never overwritten. Verify
every published large key with `just check-download-ranges <url> [--resume-check]`.
It requires 206 with the exact Content-Range and a stable ETag for fixed,
random, open-ended, suffix and last-byte ranges, and 416 past the end. With
`--resume-check` the download is interrupted, resumed with `curl -C -` and
must match the published .sha256.

The publish scripts read every published file back with GET from its public address and compare it with the local one
(`scripts/check-published.py`) before the channel pointer or `version.json` is written. An answer to HEAD is no proof: an
address that was asked for before its file was uploaded can go on answering "not found" from the cache.
`scripts/clear-download-cache.py <address>...` clears such single addresses.

Download clients resume with Range and If-Range. On a 200 reply to a ranged
request, or a 416 whose total size differs from the partial file, they
restart from zero rather than fail or splice. This covers the DownloadManager
http worker (App Center assets, AI models) and the Root1 subsystem stager.
OS updates fetch small content-addressed chunks through desync, and browsers
follow the portal's redirect to the downloads host on their own. Clients
verify the signed SHA-256 after a resumed download.

Clients verify the signed channel and manifest against the trusted key and
the referenced digests before use. They reject stale or mismatched metadata
and keep the last working system. When the download service is unreachable
they retry with backoff.
