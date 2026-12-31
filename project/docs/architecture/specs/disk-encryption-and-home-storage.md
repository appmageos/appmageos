---
schemaVersion: 1
id: architecture/specs/disk-encryption-and-home-storage
title: Disk Encryption and Home Storage
description: Whole-var LUKS2 encryption on TPM2 machines with automatic unlock and one machine recovery key, homed subvolume homes in one shared space with optional admin limits, and removal of the per-home LUKS model.
guide: architecture
version: 0.1.1
created: 2026-12-17T00:00:00.000Z
updated: 2026-12-25T00:00:00.000Z
tags: [security, encryption, luks, tpm2, homed, installer, storage, recovery-key]
links: []
last_updated: 2026-12-25
maturity: preview
---
# Disk Encryption and Home Storage

Status: **implemented in the working tree (2026-12-17), not yet built into an
image or qualified on a VM** (§11; `just test-disk-encryption-e2e`). §13 and
§14 record where the implementation differs from the text below and why;
where they disagree with §5–§8, §13/§14 describe what was built. This document replaces the
per-home LUKS design (CRYPT-03), which is described in
[User home persistence](../design/subsystems/storage/user-home-persistence.md)
and in the machine-groups design. The research behind it is the 2026-12-16
home-storage audit (Option B), which is kept outside the repo.

Every user-facing change here touches the installer, early boot and the login
path. That means the
[First-Run Experience and Connectivity](first-run-experience-and-connectivity.md)
rules apply, and §9 answers its review checklist.

## 1. Goals and non-goals

**Goals**

1. On machines with a TPM2 chip, everything a person keeps is encrypted at
   rest: the whole `var` partition, which holds `/var` and `/home`. Startup
   needs no password.
2. Our own updates (A/B/C slots, delta updates, a reinstall that keeps files)
   never cause a prompt.
3. One machine recovery key opens the disk when the TPM can't. It is shown at
   install, administrators can see it again in Settings, and it can be
   replaced. A wrong or missing TPM never bricks the machine.
4. Homes share all of the drive's space. A person can't be locked out of
   their home because some space was reserved for someone else
   (the "login impossible" case from the audit).
5. Administrators can optionally limit a person's home. Limits are off by
   default.
6. *Report lost* actually protects data at rest on this storage model.
7. The per-home LUKS model is removed completely: code, docs and tests.

**Non-goals**

- Cryptographic separation between people on one running machine. Homes are
  protected by file permissions (0700) and homed. Root and administrators can
  read every home while the system runs. This is the same as FileVault and
  BitLocker, and it is an accepted decision.
- A startup password or PIN chosen by the person.
- Encrypting the portable USB install or the live session.
- Converting an existing unencrypted `/var` in place (`cryptsetup reencrypt`).
  0.2 machines upgrade as they are.
- homed `fscrypt`. btrfs fscrypt is not in mainline (audit §1). Revisit it
  once it merges and homed can apply quotas to it.

## 2. Decisions (2026-12-17, binding)

| # | Decision |
|---|---|
| D1 | The whole `var` partition is LUKS2 **only** on machines with a TPM2, and only when the person turns on the installer's **"Encrypt this computer"** choice (off by default since 2026-12-19, see §8). The choice was on by default when a TPM2 is present until 2026-12-19; it is now off by default and turning it on shows the recovery key before installing. Without a TPM2 there is no encryption: the installer says so plainly and asks nothing. The portable USB install is never encrypted. The live session is unchanged. |
| D2 | Unlock is automatic through the TPM2 (`systemd-cryptenroll`), bound to the policy of our signed UKIs so that our updates never prompt. The fallback is the standard initrd prompt in Plymouth, which accepts the recovery key. There is no startup password chosen by the person anywhere. |
| D3 | The recovery key is generated automatically in `systemd-cryptenroll --recovery-key` format. It is shown at install through the existing recovery-key screen (print, save to a file, save to a USB drive; no Copy button, no "I understand" gate, and it never blocks the install). A root-only copy is kept on the encrypted volume (0600). It never appears in logs, argv, the clipboard or the Assistant. Any administrator can view it at any time in Settings after authenticating through polkit (Root1), and can choose **Make a new recovery key** (re-enroll, wipe the old slot, update the stored copy). Non-administrators never see it. Assistant: `agent: false`, human-only. |
| D4 | Homes are systemd-homed `storage: "subvolume"` (btrfs) sharing the drive, with no fixed sizes. The old "Grow home" screen becomes an admin-only per-user **home folder limit**, disabled by default. When it is enabled it sets homed `diskSize` on the subvolume home (btrfs quota). Each person's own password still signs them in. |
| D5 | *Report lost* gets defined behaviour on this model. For example, the TPM keyslot is removed so the next boot needs the recovery key (§5.6). |
| D6 | The per-user LUKS home model is removed completely (§10). 0.2 machines are not a concern: their homes are plain `directory` homes and stay that way. The OS upgrade must still work. |
| D7 | Dev VMs (`scripts/run-vm.sh` and the remote VM launcher `scripts/remote-vm/`) get an optional virtual TPM (swtpm). The test matrix is in §11. |
| D8 | **Secure Boot plays no part in 0.3** (2026-12-17, final). Encryption with automatic TPM unlock is offered, on by default, whether Secure Boot is on or off. The TPM2 slot never binds PCR 7, so turning Secure Boot on or off, or enrolling keys, never asks for the recovery key. Accepted known limitation: the unlock doesn't depend on Secure Boot, so it promises less against someone who has the whole computer (§5.3). The installer shows no Secure Boot hint; the user guide [Secure Boot and AppMageOS](../../user/getting-started/secure-boot.md) explains how to set it up for those who want it. |
| D9 | **Re-seal after a recovery-key startup stays automatic**: after any boot that needed the recovery key, the TPM2 slot is re-sealed to the PCR 12 measured then, unless the machine is reported lost. No "automatic unlock is off" notice for boot changes (§13). |

## 3. Terms

- **Protected install:** a disk install (erase, alongside, or reinstall-reset)
  on a machine with a usable TPM2, where the person kept "Encrypt this
  computer".
- **var container:** the LUKS2 header on the GPT partition labelled `var`.
  It is opened as `/dev/mapper/var`, which holds the btrfs that is mounted at
  `/var` (subvolumes as today, `/home` = `/var/home`).
- **Machine recovery key:** a 256-bit key in modhex64 form, 8×8 characters
  with dashes (`recovery_key.make()`). This is the same format and alphabet
  `systemd-cryptenroll --recovery-key` produces, and it can be typed on any
  keyboard layout.

## 4. Storage model

```
ESP | root A (+verity) | root B (+verity) [| root C] | var
                                                      └─ protected install: LUKS2 (aes-xts-plain64)
                                                         └─ btrfs, subvolumes as VAR_SUBVOLUME_PATHS
                                                            └─ home/  (homed subvolume homes: /home/<user>.homedir)
   unprotected install / portable / live: var = btrfs directly (unchanged)
```

- **LUKS2 keyslots in a protected install:**

  | Slot | Kind | Token |
  |---|---|---|
  | 0 | recovery key (passphrase-type keyslot) | `systemd-recovery` |
  | 1 | TPM2 | `systemd-tpm2` |

  There is no password slot and no key-file slot is left behind.
- **Home records** for every new account, including the first person:
  `{"storage": "subvolume", "imagePath": "/home/<user>.homedir",
  "fileSystemType" absent, "diskSize" absent}`. There is no `rebalanceWeight`,
  `autoResizeMode` or `luks*` field.
- **The homed signing key, the records and every per-user state directory**
  (`/var/lib/appmage/users/<uid>`, container graphs, Assistant traces, Wi-Fi
  secrets, logs) are inside the encrypted volume on a protected install. That
  boundary is the point of this design (audit §2, "What B gains").

## 5. Mechanisms by stage

### 5.1 Detecting TPM2 (installer plan time)

- `appmage-installerd` decides whether a machine can be a protected install
  with `systemd-analyze has-tpm2`. Every element must be present: firmware,
  driver, `tpm2-tss` library, and a `/dev/tpmrm0` that answers. The
  installer then makes a test seal-and-unseal with `systemd-creds --with-key=tpm2`
  on a throwaway credential in `/run/appmage` (deadline 15 s).
- If either check fails, the machine counts as having **no TPM2**. The plan
  records `encryption: {available: false, reason: "no-tpm" | "tpm-not-working"}`.
  "tpm-not-working" covers a firmware TPM that is present but stalls (seen on
  test machines). There is never a half-protected install.
- The plan gains `encryption: {available, enabled}`. `enabled` defaults to
  `available`. The profile field `encrypt: false` is the opt-out, and it is
  ignored when `available` is false. The portable path always plans
  `{available: false, reason: "portable"}` and shows nothing.
- Secure Boot is not checked here and changes nothing (D8). `state.json`
  records `secureBoot` (on/off at install) for diagnostics only.

### 5.2 Creating the var container (installer execute)

Today `execute_erase_install` writes the target GPT with `sgdisk`, then `dd`s
the medium's pristine var btrfs into the new var partition, grows it, and runs
`ensure_var_subvolumes`. Coexist and reinstall-reset do the same through their
own layout code.

**New rule:** the var partition of a protected install is created by
`systemd-repart`, not by `sgdisk` + `dd`.

1. `sgdisk` lays out every fixed partition as today (ESP, root slots, verity)
   and **leaves the var range unallocated**. For coexist, that is the chosen
   free range. For reinstall-reset, it is the range freed by deleting the old
   var.
2. The daemon writes a one-off definitions directory,
   `/run/appmage/install-repart.XXXXXX/` (under `/run/appmage`, see §5.9),
   with one file, `50-var.conf`:
   ```ini
   [Partition]
   Type=var
   Label=var
   UUID=<the medium's var PARTUUID, as erase_layout keeps it today>
   Format=btrfs
   Encrypt=key-file+tpm2
   CopyFiles=/:/
   # coexist: SizeMinBytes=SizeMaxBytes=<chosen size>; erase/reset: no max (rest of the disk)
   ```
   It runs:
   ```
   systemd-repart --dry-run=no --definitions=<dir> --empty=allow \
     --copy-source=/run/appmage/source-var \
     --key-file=/run/appmage/install-key.XXXXXX/key \
     --tpm2-device=auto --tpm2-pcrs=12 \
     --tpm2-public-key=<live UKI pcrpkey> --tpm2-public-key-pcrs=11 \
     <target disk>
   ```
   - `/run/appmage/source-var` is the medium's pristine var partition,
     mounted read-only. It is the same source `dd` copies today, never the
     live tmpfs `/var`.
   - `systemd-repart` gives the root folder of the new `/var` the mode of the
     folder it copies from. The installer sets that to 0755 itself
     (`repart_copy_view`), so it doesn't depend on the installer's umask.
   - The key file holds the plan's machine recovery key: exact bytes, no
     newline, mode 0600, in a 0700 directory under `/run/appmage`. It is
     removed in a `finally` block. LUKS keyslot 0 is then the recovery key
     itself, so no temporary key slot has to be wiped afterwards.
   - **Key derivation:** a key derivation such as argon2id makes guessing a
     password expensive. The recovery key is made by this computer from 256
     random bits, so there is nothing to guess, and argon2id only costs up to
     1 GiB of memory for some seconds, much for a live session on a 4 GB
     computer. Its slot gets the derivation systemd gives such keys
     (`systemd-cryptenroll --recovery-key`, the TPM2 slot): PBKDF2-SHA512 with
     1000 rounds, `EncryptKDF=minimal` for `systemd-repart` and
     `MINIMAL_DERIVATION` for `cryptsetup luksFormat` and `luksAddKey`.
   - **Only the origin of a key decides this**, never its length or look:
     `recovery_key.make()` returns a `GeneratedKey`, and every other text
     (typed, stored, normalized, copied) is an ordinary one. When the origin
     is lost or unclear, the slot gets cryptsetup's default, argon2id. A
     passphrase a person thought up always gets the default.
   - `cryptsetup luksFormat` uses the same setting for the check value of the
     volume key (random as well); `systemd-repart` keeps the default there.
   - Slots made before stay as they are and keep opening: each slot names its
     own derivation.
   - **Verify first:** a passphrase typed at the prompt must match the
     key-file bytes exactly (no trailing newline). This needs a test.
   - The pcrpkey comes from `/.extra/tpm2-pcr-public-key.pem` or
     `/run/systemd/tpm2-pcr-public-key.pem`, whichever systemd-stub provided
     on the live boot. It is the build's public key, the same one the
     installed UKIs carry.
3. Right after repart, the daemon imports a `systemd-recovery` token that
   names keyslot 0 (`cryptsetup token import` with
   `{"type":"systemd-recovery","keyslots":["0"]}`). The slot then looks
   exactly like one that `systemd-cryptenroll --recovery-key` made, and
   `--wipe-slot=recovery` works on it later.
   - Why not call `systemd-cryptenroll --recovery-key` here: it generates its
     own key at enroll time, while the existing installer shows the key on
     Review **before** execution (installer flow 2026-12-16). The format,
     alphabet and token are identical, so this is the same thing at an
     earlier time. See open question Q1.
4. The daemon opens the container with the same key file
   (`systemd-cryptsetup attach install-var <part> <keyfile> luks`), mounts
   `/dev/mapper/install-var`, and continues exactly as today:
   - `ensure_var_subvolumes`
   - `appmage-mark-installed`
   - `copy_wifi_credentials`
   - provision the first person (§5.5)
   - **store the recovery key** (§5.4)
   - **enable simple quotas** (§5.7)
   - write `/var/lib/appmage/security/disk/state.json`:
     `{schemaVersion, encrypted: true, tpmBinding: "signed-pcr11+pcr12", secureBoot, enrolledAt, firstBootResealDone: false}`.

   It then unmounts and detaches.
5. **Unprotected installs** (no TPM2, or the person turned it off) keep
   today's `sgdisk` + `dd` path unchanged. This keeps the change small and
   leaves the sparse-copy speed work alone. `state.json` says
   `encrypted: false, reason: "no-tpm" | "declined"`.
6. **Progress:** "Writing system image" stays. One step, "Protecting your
   data", covers repart, its copy and the TPM enrollment, with a percent
   derived from repart's copy (§8 wording).
7. **No silent fallback** (First-Run rule). If any of steps 2 to 4 fails, the
   install fails visibly with `ENCRYPTION_SETUP_FAILED` and the translated
   message in §8. It never retries unencrypted on its own. The person can go
   back and turn encryption off; that is the honest substitute.

**Reinstall, keep my files** on an encrypted var:
- The plan detects LUKS on the kept var (`blkid -p -s TYPE` = `crypto_LUKS`).
- The installer can't use the TPM in the live session (§5.3, phase
  restriction), so step 2 asks for **this computer's recovery key** instead of
  the account password. The kept var is unlocked read-only with it, over
  stdin, and checked the same way `check_kept_account` checks today.
- Execution re-opens the container with the typed key and re-enrolls TPM2
  only if the kept token's public key differs from the live medium's (key
  rotation, §7). Otherwise the slots are untouched.
- See open question Q4 for whether the account password is still asked as
  well.
- The same holds on a disk set up with **Erase and install**, whose layout
  has no XBOOTLDR (2026-12-17; [Image size and partition
  layout](image-size-and-partition-layout.md) §5, "Reinstall over an erase
  install"): the encrypted var is found and kept the same way, and only the
  system slots and the UKIs on the disk's own ESP are replaced.

**Reinstall, reset** and **erase** create a new container (new header, new
recovery key). The old key stops working, and the Review summary says so.

### 5.3 TPM policy: what the unlock is bound to

What the build signs:
- Every UKI carries two signed PCR 11 policies, made by `scripts/mkosi-tools/ukify`
  (§14, "Q2"): mkosi's own pair, valid in every boot phase (`.pcrpkey`), and
  the disk-unlock pair, valid in `enter-initrd` only.
- dev: mkosi's local `mkosi.key` and a local disk-unlock key. release: two
  separate keys on AppMage's hardware key, never key files
  ([Release Engineering](release-engineering.md) §7.1).
- `SecureBoot=yes`, `SecureBootAutoEnroll=yes` in both profiles.
- Update UKIs are the build's own signed UKIs (`scripts/package-os-update.sh`
  only reads `.cmdline`). Nothing on the device re-builds a UKI, so every
  slot we ship carries a valid signature.

**Binding:**

| PCR | How | Why |
|---|---|---|
| 11 | **signed policy**, our pcrpkey | Kernel, initrd, cmdline, os-release of *any* UKI we signed. Updates and slot changes keep working. |
| 7 | **not bound** (D8) | Secure Boot state and certificates. Binding it would ask for the recovery key every time someone turns Secure Boot on or off or enrolls a key, which people do while getting a new OS to boot. |
| 12 | literal value (expected: only systemd's `os-separator`, measured by `systemd-pcrosseparator.service` in the initrd before the unlock) | systemd-stub measures everything the boot loader adds here: a changed command line, credentials and addons. A start with any of them asks for the recovery key. |

**Phase restriction (required).** By default `systemd-measure` signs all four
boot phases (`enter-initrd`, `…:leave-initrd`, `…:sysinit`, `…:ready`). The
policy the unlock is bound to is signed for **`enter-initrd` only**, with a key
of its own, so a system that has finished its initrd can never open the slot.
How the build makes it: §14, "Q2".

**Fixed initrd order.** Decide how `var` is unlocked, extend PCR 11, then use
`var`. Nothing from a writable partition is read or run before that extension.
An install that was encrypted never continues with an unencrypted `var`; it
stops with a message.

- After the decision (the TPM unlocked it, the TPM didn't, or `var` isn't
  LUKS) `appmage-initrd-var-unlock` extends PCR 11 with `var-decided`. The slot
  is signed for `enter-initrd` only, so from then on it can't be unsealed.
- The all-phase pair (`.pcrpkey`) is also signed for the paths that contain
  `var-decided`, so `systemd-creds` works in the booted system, for credentials
  sealed under an earlier release too.
- "This install is encrypted" is recorded in a firmware variable
  (`AppMageEncryptedInstall-<partition of the UKI>-<our GUID>`; the value is the prompt
  language). `appmage-disk-protection boot` writes it at each start of a
  protected install when it is missing, so earlier installs get it at their
  first start after the update. The installer removes it when it puts an
  unprotected install on that disk. A live stick or portable drive has another
  boot partition and starts as before.
- The record gives the clear stop. It isn't a barrier against someone who
  can change the partition table or the firmware's variables: the extension is
  what keeps the key closed in that case.
- A computer without a TPM, with an unmeasured boot, or with a TPM that doesn't
  answer within 20 s starts as before; the last case is logged.
- `tests/test_initrd_phase_order.py` (`scripts/test-all.sh`) fails when a step
  of the initrd uses `var` before the decision.

**The live initrd must never unlock another disk.** The initrd unlock (§5.4)
only considers the `var` partition on the **boot disk**: the disk of the
partition the UKI was loaded from (EFI variable `StubDevicePartUUID`, else the
boot loader's `LoaderDevicePartUUID`; image-size-and-partition-layout.md §5.5,
which restricts root to the same disk). This also settles the duplicate
`partlabel=var` case when a live stick and an installed disk are both
present.

**Known limitation, accepted for 0.3 (D8).** The unlock isn't bound to Secure
Boot. The encryption protects a drive that is taken out of its computer. It
doesn't promise the same against someone who has the whole computer and starts
other software on it. Turning Secure Boot on with AppMageOS's key makes that
harder, but is not required.

**PCR 12 is bound at install and again at the first installed boot when needed.**
- At install, the TPM slot is sealed to the signed PCR 11 policy and to PCR 12
  as measured during the live boot. Booting from a USB stick and from the
  internal disk normally gives the same PCR 12 (only the `os-separator`
  event, verified on systemd 262: the booted value equals the value at the
  initrd unlock, since `systemd-pcrosseparator.service` runs before
  `cryptsetup-pre.target`).
- `appmage-disk-protection-firstboot.service` (after `local-fs.target`)
  re-seals when the initrd needed the recovery key (§14: the initrd's own
  result decides) and sets `firstBootResealDone: true`.
- If the very first boot *does* prompt, the person types the recovery key they
  were just shown, and the same service re-seals. §6 covers this.

### 5.4 Early boot (initrd)

**The initrd isn't finished before the unlock is.** `appmage-initrd-var-unlock.service` and
`appmage-initrd-etc-setup.service` are ordered `Before=initrd-root-fs.target`. A target doesn't wait
for a unit with `DefaultDependencies=no` by itself, even one it requires. Without that line
`initrd-cleanup.service` starts during the unlock and stops `systemd-pcrphase-initrd.service`, which
measures `leave-initrd` into PCR 11. The TPM2 slot is signed for `enter-initrd` only, so it no longer
opens, and the computer asks for the recovery key. A slow TPM loses that race on most starts (0.3.0).

Current order (initrd, `appmage-initrd-etc-setup.service`, `RequiredBy=initrd-root-fs.target`):

1. mount `/dev/disk/by-partlabel/var` (btrfs) at `/run/appmage/live-var-backing`
2. `installed.json` decides persistent (bind mount) or live (tmpfs copy)
3. make `/var/lib/appmage` a subvolume
4. bind `/etc`
5. `appmage-etc-sync --seed`
6. boot marks `start … var-backing-mounted … var-mounted … etc-sync-done … end`

**New unit, `appmage-initrd-var-unlock.service`** (initrd extra tree):

- `DefaultDependencies=no`
- `After=` the var partition device, `tpm2.target`,
  `systemd-pcrphase-initrd.service` (PCR 11 `enter-initrd`, which the
  enter-initrd-only policy needs), `cryptsetup-pre.target` and
  `systemd-ask-password-plymouth.path`; `Wants=tpm2.target` (§14: a TPM that
  appears late)
- `Before=appmage-initrd-etc-setup.service`
- `RequiredBy=appmage-initrd-etc-setup.service`

What it does:

1. Resolve the var partition **on the boot disk**: `StubDevicePartUUID`
   (else `LoaderDevicePartUUID`), then the parent disk, then the child partition with `PARTLABEL=var`. Fall
   back to the only `var` partition only when the boot partition is unknown or
   never appears; a known boot disk without a var never takes another disk's.
2. `blkid -p -s TYPE`. If it isn't `crypto_LUKS`, extend PCR 11 (§5.3) and
   exit 0 (live, unprotected, portable and 0.2 machines), unless this install is
   recorded as encrypted: then stop with a translated message.
3. `systemd-cryptsetup attach var <dev> - tpm2-device=auto,headless=no,discard,tries=0`
   with `tpm2-signature=` at its default path from the stub. Mark
   `var-unlocked` with `appmage-boot-mark`, plus `var-unlock-tpm` or
   `var-unlock-recovery`, depending on whether the TPM token succeeded first
   (from `systemd-cryptsetup`'s exit and journal).
   The TPM attempt has a deadline (120 s, `timeout` around
   `systemd-cryptsetup attach`): a TPM that stops answering ends in the
   recovery prompt, never in a spinner with no prompt (a kept install sat 12
   minutes on "A start job is running for Unlock the AppMageOS var
   partition", 2026-12-17). It was 45 s until 2026-12-18, when a firmware
   TPM (an AMD laptop) needed longer than that on the first boot after install and
   4 s on the next: the person saw a spinner and then the recovery prompt. The unit also wants
   `systemd-ask-password-console.path`, so the prompt has an agent when
   Plymouth isn't running.
4. If the TPM fails, `systemd-cryptsetup` falls through to `ask-password`,
   which Plymouth shows (the two-step theme already has
   `entry.png`/`bullet.png`). `tries=0` keeps asking, never times out into
   emergency mode, and the prompt text is ours (§8). A wrong key just asks
   again.
5. Write `/run/appmage/var-unlock.json` (`{method: "tpm2" | "recovery"}`) for
   the first-boot/reseal service. The initrd's `/run` survives the switch to
   the installed system.

**`appmage-initrd-etc-setup`** changes one line: `source_device` is
`/dev/mapper/var` when that exists, otherwise the partition as today.
Everything after that, including all boot marks, is unchanged.

**What must wait for the unlock.** Everything that needs `/var`:
- the persistent bind
- `/etc` (it is bind-mounted from `/var/lib/appmage/etc`)
- `etc-sync`, and so everything after `initrd-root-fs.target`

That is already the ordering, because the new unit is `RequiredBy` the
etc-setup unit. Nothing in the initrd reads `/var` earlier.

**Why not crypttab or gpt-auto:**
- **crypttab in the initrd:** one UKI boots live media, unprotected installs
  and protected installs. A static `/etc/crypttab` in the initrd would either
  wait for a LUKS device that isn't there or need per-machine data. A cmdline
  `rd.luks.*` would change the signed `.cmdline`, and so PCR 11.
- **gpt-auto:** `systemd-gpt-auto-generator` only handles `/var` after
  switch-root, and only when the partition UUID is the machine-id-keyed hash.
  Our var keeps the medium's PARTUUID, and our `/var` and `/etc` must exist
  *before* switch-root. Probing and attaching with our own unit needs no
  per-machine configuration, because the LUKS header's tokens carry
  everything.

**What the initrd needs** (checked against mkosi's default initrd for Arch,
`mkosi/resources/mkosi-initrd/mkosi.conf.d/arch.conf`, and our `mkosi.conf`):

| Piece | Source | Status |
|---|---|---|
| `systemd-cryptsetup`, `libcryptsetup-token-systemd-tpm2.so` | `systemd` (+ `cryptsetup`, an Arch dependency of systemd) | default initrd |
| `tpm2-tss` (libtss2-esys, rc, mu, tcti-device) | mkosi arch.conf | default initrd |
| `dm-crypt`, `crypto/` | mkosi default `KernelModules=` | must pass our `KernelModulesInitrdInclude=` regex: `drivers/md` covers dm-crypt. **Add `crypto/` and `arch/x86/crypto` (aesni, xts)** unless they are builtin. |
| TPM driver (`tpm_tis`, `tpm_crb`) | `drivers/char/tpm` | **not in our regex today**. Check `modules.builtin` for the 7.3.x build. If these are modules, add `drivers/char/tpm`. This may also explain the initrd `dev-tpm0` stall that the 5 s `JobTimeoutSec` drop-in now hides (UNVERIFIED). |
| Plymouth ask-password agent | `plymouth` (InitrdPackages) | present |
| `blkid` | util-linux (mkosi arch.conf) | present |

- **The 5 s TPM timeout** (`mkosi.initrd.include/…/dev-tpm0.device.d/timeout.conf`)
  stays for unprotected machines. The unlock unit itself waits on
  `tpm2.target` with its own 20 s deadline, and only when the var is LUKS.
  If the TPM isn't there by then, the recovery prompt appears; it never hangs.
- **UKI size:** stub measurement cost grows with UKI size (mkosi.conf
  comment). Record the size difference in the task.

### 5.5 Homes: subvolume, shared space

- `users.py`:
  - `HOME_STORAGES = {"directory", "subvolume"}` and
    `DEFAULT_HOME_STORAGE = "subvolume"`.
  - `create` writes the record from §4 and never a size. `home_storage`,
    `auto_disk_size`, `first_home_disk_size`, `reserve_bytes` and `home_space`
    are removed (§10).
  - homed creates the subvolume under `/home` (= `/var/home`, a btrfs
    subvolume, so nesting works). This is the same on the installer's target
    homed (`SYSTEMD_HOME_DEBUG_SUFFIX=appmageinstall`,
    `APPMAGE_HOME_TARGET_VAR`), which stays as it is.
- **Installer first person** (`create_first_home_on_target`):
  - Keep the checkpointed, verified, resumable creation and the
    signing-key-pair work.
  - Drop: the `"storage": "luks"` payload, `recoveryKey`, `USERCTL_NO_SPACE`
    → `HOME_SPACE_TOO_SMALL`, and `require_first_home_room` /
    `first_home_room_problem` / `carry_room_problem` at plan time.
  - Carried files are still bounded: the existing 8 GB "Your files" switch
    rule and the target's real free space stay.
- **No skeleton secrets.** The carried AppMage Account file and carried
  files/settings still go through the homed skeleton (`carry_over_skeleton`).
  The **recovery key never enters a home** again, so the `recovery=`
  parameter and `RECOVERY_KEY_RELATIVE` are removed.
- **First login** is faster: there is no loop device, LUKS or fallocate.
  "Signing in, setting up your account" stays (First-Run §1).
- **Forgotten passwords:**
  - An administrator resets another person's password. For a non-LUKS home
    this is a record update, which `update_password` already does for
    non-encrypted homes.
  - The greeter's per-home "Forgot password?" (recovery-key reset) is removed.
  - See open question Q5 for the last administrator who forgets their
    password.

### 5.6 Report lost

`machine_agent.lost_lock` (Root1 `MachineLostLock`, polkit
`org.appmage.machine-lost.lock`) becomes, in order, each step running even if
an earlier one fails:

1. Lock the screen of everybody who is signed in (`lock_screens()`,
   [lock-screen-app.md](../design/subsystems/web-runtime/apps/lock-screen-app.md)).
   It counts as done only when every screen shows the lock.
2. **Protected install only:** `systemd-cryptenroll --wipe-slot=tpm2 <var partition>`.
   Then write `/var/lib/appmage/security/disk/state.json`
   `lost: {at, by: "portal"}`. After this, the next boot needs the recovery
   key.
3. **Protected install only:** power off after a 60 s notice on every session
   ("This computer was reported lost. It will turn off in one minute."). This
   is the only way the volume key leaves memory, since there are no LUKS homes
   to `lock-all` any more. See Q6.
4. `homectl lock-all` is removed. It is a no-op for subvolume homes.

The result is `{ok, sessions, tpm: "wiped" | "not-encrypted" | "failed", poweroff: "scheduled" | "skipped"}`.
The agent's success rule is updated to match.

- **Unprotected installs** get only the session lock, plus a portal-visible
  `atRestProtection: false`, so the account page can say "This computer's
  drive is not encrypted."
- **After a lost boot:** the person types the recovery key. The re-seal
  service (§5.8) sees `lost` and does **not** re-enroll TPM2 by itself. An
  administrator who signs in sees "Automatic unlock is off because this
  computer was reported lost" with **Turn automatic unlock back on** (polkit
  admin). That button re-seals and clears `lost`. The portal's *Found* stays
  separate.

### 5.7 Home folder limits (admin, off by default)

- **Enable:** at install, and on first use on an upgraded machine, Root1 runs
  `btrfs quota enable --simple /var` (squota). Kernel 7.3 has squota (since
  6.7) and btrfs-progs 7.3 has `--simple`.
- **Why squota:** homed v262 (`homework-quota.c`) applies a subvolume home's
  `diskSize` as a btrfs qgroup limit, and it turns quotas on in *full* qgroup
  mode only when quotas are off. The kernel's quota enable is a no-op when
  quotas are already on, so squota set first keeps homed on simple quotas.
  Full qgroups across all of `/var` (Boxes, incus, podman) carry the known
  qgroup costs (commit-time backref walks, slow snapshot delete and balance).
  Squota does not.
- **Mode check:** before setting any limit, Root1 reads
  `/sys/fs/btrfs/<fsid>/qgroups/mode`. If it is `qgroup` (full), the request
  is refused with `HOME_LIMITS_UNAVAILABLE`. Root1 never turns on full
  qgroups by itself. A mode that can't be read is `unknown`, never `off`: a new
  limit is refused then, and taking one away succeeds only when btrfs did it.
- **Accuracy:** squota counts only extents written after it was enabled. That
  is why it is enabled at install. On an upgraded machine, Settings says
  "Limits count files saved from now on" the first time.
- **Set a limit:** Root1 `UsersSetHomeLimit(username, bytes | null)`, polkit
  `org.appmage.users.home-limit` (`auth_admin`). It runs
  `btrfs qgroup limit <bytes|none> /home/<user>.homedir` and writes the
  same size as `diskSize` into the account's record. The limit counts at
  once, whether the person is signed in or not. `homectl update --disk-size`
  can't be used: homed changes a size only with the person's own password.
  A limit below what the person uses is refused. When homed doesn't say how
  much that is, the limit is set without this check. Taking a limit away on a
  file system without quotas changes only the record. When a step fails, the
  earlier limit is set again.
- **Shared extents:** squota counts a shared (reflinked) extent against its
  first owner, so limits are approximate for reflinked files. This is stated
  in the developer docs, not the UI.
- **What happens at the limit:** the person gets ENOSPC (EDQUOT) on writes,
  never a refused login. Their session shows "Your home folder reached its
  limit of N GB. Delete files or ask an administrator."
- **UI:** Settings › Users › person › **Home folder limit**, off by default.
  When it is on, there is a size field in GB with the current use shown
  next to it. It replaces "Grow home" (§7).
- **Cost to verify:** `btrfs quota enable --simple` on a fresh var (seconds),
  then a write benchmark with squota on and off (`just bench-slow-storage`,
  a laptop NVMe and a USB stick). Record the result.
- See open question Q7 for whether incus's own btrfs quota use conflicts.

### 5.8 Stored recovery key and re-seal service

- **Path:** `/var/lib/appmage/security/disk/recovery-key`
  - root:root, 0600; the directory is 0700.
  - `lib/appmage/security` is already a subvolume in `VAR_SUBVOLUME_PATHS`.
  - Exact key bytes, no newline.
  - It exists only on protected installs, and so always inside the encrypted
    volume.
  - It is excluded from every backup, sync and the storage server (add it to
    the exclude lists; a test asserts this).
- **Who reads it:** only Root1 `disk_protection.py`. Methods return the key
  only to the session server, which puts it in `recovery-key-vault.js` and
  hands the page a `revealId`, as today. Root1's own audit log records the
  action, the caller's uid and the result, never the key. `Logger.js` already
  redacts modhex keys anywhere.
- **`appmage-disk-protection-firstboot.service`** (runs every boot, from
  `multi-user.target`):
  - If `var-unlock.json` says `recovery`, or `firstBootResealDone` is false,
    and `lost` is not set, it makes sure that the drive has a TPM2 slot this
    computer's TPM can open, with the stored key as the unlock key and the same
    binding as §5.3.
  - **New before old.** A re-seal never leaves fewer ways to open the drive
    than there were, whatever fails and whenever the power goes:
    1. `systemd-cryptenroll --unlock-key-file=<path> --tpm2-device=auto …`,
       which only ever adds a slot.
    2. The new slot is checked: the TPM must accept its sealed object
       (`tpm2_load` against the storage key). That opens nothing; the policy
       stays closed on a running system.
    3. Only then are the older TPM2 slots wiped, by number.
  - **A slot with the same policy is there already:** cryptenroll then adds
    nothing ("This PCR set is already enrolled, executing no operation"). The
    TPM is asked whether that slot is its own. Yes: it is as good as a new one
    and stays. No (`TPM_RC_INTEGRITY` or `TPM_RC_SIZE`: the TPM was cleared or
    replaced, its storage key is gone while the PCR values are the same): the
    slot can't open anything any more, so it is wiped and the new one is made.
    Any other answer: nothing is changed.
  - **The TPM doesn't work in this start** (no device, or it answers with
    errors): nothing is changed, `resealNotice` is `chip`, and Settings says
    that the chip didn't answer and that the drive unlocks automatically again
    as soon as it does. The next start that opens by itself clears the notice.
  - **Until 0.3.1** the re-seal wiped first and enrolled afterwards. One start
    with a TPM that didn't answer then cost the drive its automatic unlock, and
    the next start, with a working TPM, asked for the key again. A drive in that
    state gets its slot back in the first start of a newer version that was
    opened with the key.
  - **Interrupted:** `reseal-started.json` next to the key lists the slots from
    before. The next start (`finish_reseal`) removes what is left over: older
    TPM2 slots once a newer one is good, and newer slots without a token
    (cryptenroll writes the slot first). The recovery key's slot is never
    touched.
  - The installer's kept-drive re-enroll and Root1 `DiskTpmReseal` use the same
    code (`run_reseal_commands`). The e2e test checks that the slot is sealed
    under the TPM's current storage key (`TOKENTPM=current`), and the silent
    boot after it is the final proof.
  - It records `lastRecoveryBootAt`.
  - Administrators get one notice: "This computer asked for its recovery key
    at startup on <date>. Automatic unlock has been set up again."
  - The deadline is 60 s. On failure the notice says "Automatic unlock could
    not be set up again; the recovery key will be needed at the next
    startup", with Retry in Settings.
- **Settings › Security › This computer's encryption** (admins see actions;
  others see only the status line):
  - Status: "This computer's drive is encrypted. It unlocks automatically
    when it starts." / "…is not encrypted (this computer has no security
    chip)." / "…is not encrypted (encryption was turned off when it was
    installed)."
  - **Show recovery key**: calls Root1 `DiskRecoveryKeyShow`, polkit
    `org.appmage.disk.recovery-key.show` (`auth_admin`, never `_keep`). The
    reveal uses the existing `OsRecoveryKeyReveal` (print, save to file, save
    to USB, Hide; no Copy).
  - **Make a new recovery key**: Root1 `DiskRecoveryKeyRotate`, polkit
    `org.appmage.disk.recovery-key.rotate`. It:
    1. generates a key
    2. adds a slot for it, using the stored key to unlock
    3. imports a `systemd-recovery` token for it
    4. writes the stored copy atomically (temp file in the same directory,
       fsync, rename, fsync dir)
    5. wipes the old recovery slot

    A failure can come after step 4. So Settings says that nothing changed only
    for the reasons Root1 gives before it changes anything (NotEncrypted, Busy,
    RateLimited, NotAuthorized, RecoveryKeyMissing). After any other failure,
    or no answer, it says that the key may have changed and to look at it with
    Show recovery key (`RecoveryKeyMayHaveChanged`).

    This order means there is never a moment without a working key. The UI
    reveals the new key and says the old one stops working.
  - **Turn automatic unlock back on**: shown only after a lost boot or a
    failed re-seal. Root1 `DiskTpmReseal`, polkit
    `org.appmage.disk.tpm.reseal`.

### 5.9 Implementation rules learned from the 0.3 installer (2026-12-17)

1. **Sandbox.** `appmage-installerd.service` runs with
   `ProtectSystem=strict` and `ReadWritePaths=/etc /var /run/appmage`. Every
   root helper it spawns (`appmage-userctl`, repart, cryptsetup,
   cryptenroll) inherits that sandbox. All scratch files must live under
   `/run/appmage` (key files, repart definitions, mounts). A 2026-12-17 USB
   install failed because `users.py` used `mkdtemp(dir="/run")`: that is
   read-only there, and the helper exited 1 with a bare "internal-error".
   Tests assert that no installer or userctl path writes outside the three
   writable roots.
2. **Errors are never swallowed.** When a helper fails, the journal must get
   at least the exception class and errno (or the tool's exit code and the
   step name), never the payload or a secret. The `appmage-userctl` CLI
   wrapper and the daemon both log this before mapping to a user-facing code.
   repart, cryptsetup and cryptenroll stderr is logged only after redaction
   (the key goes through a file or stdin, never argv, so stderr can't echo
   it; the redaction is defence in depth).
3. Secrets go through stdin, an inherited pipe fd, or a 0600 file under
   `/run/appmage`, never argv or the environment of a long-lived process.
   This extends `tests/test_secrets_not_in_argv.py` and
   `no-secret-in-argv.test.js`.

## 6. Failure modes (never a brick)

| Event | What happens | Recovery |
|---|---|---|
| Firmware update changes PCR 7 (db/dbx) | Nothing: PCR 7 is not bound (D8) | — |
| Secure Boot turned off or on, keys enrolled | Nothing: PCR 7 is not bound (D8) | — |
| Boot-loader cmdline override or ESP credential (SB off) | PCR 12 differs, prompt | Type the key. The re-seal service binds the new value automatically (D9), and admins get a notice. The person sees a prompt they didn't expect, and that is the point. |
| TPM cleared or replaced, motherboard replaced | TPM slot unusable, prompt | Type the key, then re-seal (the old slot is wiped first). |
| Disk moved to another machine | Prompt (different TPM) | Recovery key. Re-seal binds it to the new machine. |
| Our signing key rotated (dev `mkosi.key` regenerated, dev↔release switch) | PCR 11 signature not trusted, prompt | Recovery key, then re-seal. Release key rotation needs a planned re-enroll step in the update before the switch (open question Q3). |
| TPM slow or absent at boot (fTPM stall) | Unlock unit waits ≤20 s for `tpm2.target`, then the prompt appears | Recovery key. Never emergency mode. |
| Wrong recovery key typed | Prompt again (`tries=0`) with "That key didn't work. Check it and try again." | — |
| Recovery key lost **and** TPM fails | Data cannot be recovered | This is stated at install and in Settings. That is the security property. |
| Unlock unit fails for another reason (device missing) | `appmage-initrd-etc-setup` fails as today (`OnFailure=emergency.target`) | Same as an unencrypted var that is missing. A dedicated `vm-debug-boot` check covers it. |
| Repart or enrollment fails during install | Install fails with `ENCRYPTION_SETUP_FAILED`, the disk is left as erased, nothing half-protected boots | Retry, or turn encryption off. |
| Stored key missing or corrupt on a booted system | Settings shows "The recovery key copy on this computer is missing. Make a new recovery key" | Rotation needs an unlock key, so Root1 uses the volume key (`cryptsetup luksAddKey --volume-key-file` from `dmsetup table --showkeys`, through a pipe) to add the new slot, then wipes the recovery-token slot. Needs verification; see Q8. |
| 0.2 machine upgraded | No LUKS on var: unlock unit exits 0, homes stay `directory` | Nothing to do. `scripts/test-upgrade-e2e.sh` must pass. |

## 7. Settings and RPC surface

**Root1 (`appmage-dbus-server.py`, new module `appmage_dbus_server/disk_protection.py`):**

| Method | polkit action | Returns |
|---|---|---|
| `DiskProtectionStatus()` | none (status only) | `{encrypted, reason?, tpmBound, lost?, lastRecoveryBootAt?, keyStored, homeLimitsMode: "off" \| "squota" \| "qgroup" \| "unknown"}` |
| `DiskRecoveryKeyShow()` | `org.appmage.disk.recovery-key.show` (auth_admin) | key, to the session server only |
| `DiskRecoveryKeyRotate()` | `org.appmage.disk.recovery-key.rotate` (auth_admin) | new key |
| `DiskTpmReseal()` | `org.appmage.disk.tpm.reseal` (auth_admin; the boot service calls the implementation directly as root) | `{ok}` |
| `UsersSetHomeLimit(user, bytes\|null)` | `org.appmage.users.home-limit` (auth_admin) | `{diskSize}` |
| `MachineLostLock()` | unchanged action | §5.6 result |

Every new method follows the
[privilege elevation spec](privilege-elevation-and-root-execution.md)
checklist: `appmage-rootctl` verb, D-Bus policy, polkit action XML, an
`authorize()` call in the method, and Root1 tests.

**Session server (system-ui-server):**

- A new `DiskProtectionRpc`:
  - `getStatus` (`agent: true`, risk `read`): the Assistant may say whether
    the drive is encrypted.
  - `showRecoveryKey`, `makeNewRecoveryKey`, `turnAutomaticUnlockBackOn`:
    `agent: false`, `sensitive: true`, human-only, `humanOnlyError` like
    `RecoveryKeyRpc.showMine` today. Each returns a `revealId`, never the key.
- `RecoveryKeyRpc` keeps `take` and `discard`, and keeps `prepare` for the
  `backup` purpose only. Backup recovery passphrases are a separate feature
  and stay. `mine` and `showMine` and the `home-password` purpose are removed.
- `UsersRpc` or `SystemRpc` gains `setHomeLimit`: `agent: false` for 0.3
  (see Q9).
- **os-cfg parity:** `os-cfg disk status` and `os disk status` come from one
  `CliGroup` spec. The recovery-key commands exist on **neither** side. The
  spec says so with the reason "machine secret, human-only (D3)". Run
  `just agent-catalogue` after the change.
- **Settings:**
  - Security panel: the §5.8 card.
  - Users panel: the encrypt-home checkbox, size field, per-account key
    reveal and "Encrypted home"/"No recovery key"/"almost full" badges are
    removed. **Home folder limit** is added (admin only).
  - My Account: the Recovery key card, Grow home, and the recovery-key field
    on password change are removed.
- **Installer:**
  - The Review recovery-key row stays when `encryption.enabled`. Its text
    changes to the machine key (§8), and it now points to Settings ›
    Security.
  - The row is hidden when encryption is off or unavailable. The plan says
    why (§8).

## 8. User-facing wording (English source; every string goes through the i18n dictionaries for all shipped languages)

**Installer, step 1 or Review (protected-capable machine):**
- Switch: **Encrypt this computer** (off by default since 2026-12-19 and not labelled recommended, because encryption is not fully working yet; on-by-default and the label come back later)
- Help: "Everything you keep on this computer is locked to its security chip.
  It opens by itself when the computer starts. If the chip ever can't open
  it, you'll need the recovery key."
- Off: "Your files won't be encrypted. Anyone who takes the drive out of this
  computer can read them."

**Installer, no TPM2 (no question asked):**
- "This computer has no security chip, so AppMageOS won't encrypt its drive.
  Your files are protected by your password while AppMageOS is running."
- tpm-not-working: "This computer's security chip isn't working, so AppMageOS
  won't encrypt its drive."

**Review, recovery key row:**
- "**Recovery key.** If this computer can't unlock its drive at startup (for
  example after a repair), type this key. Keep it somewhere other than this
  computer. Administrators can see it again in Settings › Security."
- Button: **Show recovery key**
- The person has always seen exactly the key that opens the drive. Trying again after a failed installation on the
  same drive for the same user name keeps the key. When the key differs from the one last shown, Install now
  shows the new one before anything is written, and Review says that the earlier one won't work. (A window opened again
  can't say it when the installer's service was restarted too; the new key is still shown.) When a key can't be read,
  nothing is installed: the person is told, and "Check again" makes a new plan.
- Erase/reset over an encrypted disk: "The old recovery key for this drive
  stops working."

**Install progress:** "Protecting your data"
**Error `ENCRYPTION_SETUP_FAILED`:** "Encryption could not be set up on this
drive. Nothing was installed. Try again, or go back and turn off encryption."

**Reinstall-keep over an encrypted drive:** "This drive is encrypted. Enter
its recovery key to keep your files." Errors: "That isn't a recovery key." /
"That recovery key doesn't open this drive."

**Startup prompt (Plymouth):**
- Title: "Enter this computer's recovery key"
- Help: "The drive didn't unlock by itself. This can happen after a firmware
  update or a repair. The key is 64 letters and numbers in 8 groups. The
  keyboard here is always English (US)."
- Help when the security chip didn't answer within 120 seconds, or the kernel
  found none although the firmware names one: "This
  computer's security chip didn't answer in time. Restarting the computer may
  help." and the same two sentences about the key and the keyboard.
- Wrong: "That key didn't work. Check it and try again."
- **Language:** the initrd has no locale (`Locale=C.UTF-8`, locales removed),
  and the person's settings are on the encrypted volume. The installer
  writes a non-secret language tag to the ESP (`/loader/appmage-lang`, not a
  credential, so it isn't measured into PCR 12). The Plymouth theme carries
  this prompt's strings for every shipped language (built from the same
  dictionaries) and picks one by that tag. The fallback is English.

**Layout (Plymouth two-step):** the help and "wrong key" lines are
`plymouth display-message` text, which two-step draws 10 px under the
animation (`MessageBelowAnimation=true`, animation at `.7`). The password
dialog is therefore at `DialogVerticalAlignment=.5`, with the prompt and the
keyboard indicator under it, and `DialogClearsFirmwareBackground=true`
because the firmware logo sits mid-screen. A dialog at `.7` drew the title
on top of the help line (2026-12-17). Plymouth refuses a message of more than
255 bytes and draws nothing of a line wider than the screen. So
`scripts/generate-initrd-unlock-strings.py` breaks each text into messages of
at most two lines of 80 characters, and the unlock script shows them in turn,
8 seconds each, until the key is entered. `tests/test_disk_protection.py`
(`PlymouthPromptLayout`) checks the geometry for 600 to 2160 px screens.
`scripts/check-start-texts.py` (build and `just sync`) measures every text in every
language with the letter widths of the boot image's fonts: at most 255 bytes, and no
line wider than a screen of 1024 or 1280 px. It also refuses a program that gives
Plymouth a text of its own.

**Letters:** Adwaita Sans, the theme's font, has no Arabic, Devanagari or Tamil. The
boot image therefore carries the three Noto Sans files for them (about 550 KB,
`mkosi.initrd.conf` and `scripts/keep-boot-fonts.sh`). Without them the prompt was
empty boxes in those languages. A new language needs its font there, and the check
fails until it is.

**Keyboard indicator:** the prompt shows the initrd's keymap (`us`, from the
image's `Keymap=us`). Plymouth reads `/etc/vconsole.conf` or
`rd.vconsole.keymap=` once, when plymouthd starts. The installed keymap is on
the encrypted var, the initrd is shared by every install, and a cmdline or
credential change would alter PCR 11 or 12, so the indicator cannot follow the
installed keymap today. The recovery key's modhex alphabet
(`cbdefghijklnrtuv`) types the same on QWERTY, QWERTZ and AZERTY, so the key
is typeable. Following the installed layout needs the keymap in the
non-secret `appmage-locale` LUKS token and a plymouthd restart in the initrd
(open item; untestable without an image build).

**Settings:** the status lines and buttons in §5.8. Also: "Only
administrators can see the recovery key." The lost-mode line is in §5.6.
Limits: "Home folder limit", "Off — {name} can use any free space on this
computer.", "Limit to {n} GB", "Using {used} of {n} GB".

None of these strings mention LUKS, TPM2, PCR, slot, btrfs or GiB (First-Run
§4).

## 9. First-Run review checklist (§7 of the First-Run spec)

1. **Live session, offline, captive portal, signed out:** the live session is
   unchanged. The installer's encryption choice and the TPM check work fully
   offline, with no network involved. The recovery key reveal keeps the
   live-session safety rules: no "save to file" into RAM; QR, print and USB drive
   are offered.
2. **Connectivity, readiness and availability signals:** there is no network
   use. The TPM check is a local hardware check, so it is not an availability
   probe. It is done once by the installer daemon and given to the UI in the
   plan, never probed by the UI.
3. **Deadlines:**
   - TPM check: 15 s
   - unlock unit's TPM wait: 20 s, then the prompt
   - prompt: waits for the person, as a login screen does
   - re-seal service: 60 s
   - repart: an install-step deadline of 30 min with progress
   - lost power-off: 60 s
4. **Messages:** all translated (§8), none raw. Helper errors go to the
   journal with class and errno only (§5.9).
5. **Live boot of the dev image:** every installer path in §11 is run from a
   live boot of the dev image in a VM with swtpm and without it, then on a
   test laptop.

## 10. Removal inventory

Found with
`git ls-files | xargs grep -lE 'LUKS_RECORD_DEFAULTS|home_sizing|first_home_size|first_home_min_var|CRYPT-03|own-recovery-key|RecoveryKeyRpc|showMine|MyRecoveryKeyCard|local/share/appmage/recovery-key|grow_home|growHome|Grow home|auto_disk_size|home_storage|HOME_SPACE_TOO_SMALL|first_home_room|require_first_home_room|carry_room_problem|PORTABLE_DRIVE_TOO_SMALL|luksOfflineDiscard|rebalanceWeight|autoResizeMode|storage.*luks|overcommit'`
(76 files), a second pass for
`encryptHome|homeEncrypted|hasRecoveryKey|getHomeSpace|growMyHome|homeSizeGiB|EncryptedHome|BadRecoveryKey|newRecoveryKey|login-forgot` (+9),
and a doc pass for "encrypted home / recovery key / Grow home / LUKS".
False positives were dropped: `MachinesEnvironmentPolicyDialog.js`
(container memory overcommit), and backup-passphrase uses of `CRYPT-03` in
comments (kept code). **Totals: 105 files. 10 are deleted, 79 are rewritten,
and 16 are kept with at most a comment change (K).**

Keys: **D** = delete the file. **R** = rewrite or remove the named parts.
**K** = keep the code; only the comment or tag changes.

### 10.1 Root and installer code

| File | Action | Evidence |
|---|---|---|
| `mkosi.extra/usr/lib/appmage/appmage_dbus_server/home_sizing.py` | D | whole module (`first_home_size`, `first_home_min_var_bytes`) |
| `mkosi.extra/usr/lib/appmage/appmage_dbus_server/users.py` | R | `LUKS_RECORD_DEFAULTS` (L84), LUKS bounds/AUTO_*/RESERVE_* (L60-73), `DEFAULT_HOME_STORAGE="luks"` (L58), `RECOVERY_KEY_RELATIVE` (L124), `carry_over_skeleton(recovery=)` (L192-242), `create` LUKS branch (L446-460), `recovery_key_for`, `image_path` luks, `home_storage`, `reserve_bytes`, `auto_disk_size`, `first_home_disk_size`, `home_space` (L544-640), `change_homed_password` key handling (L1034-), `grow_home` (L1117), `recover`/`recover_allowed_callers` (L1165-1212), the EncryptedHome refusal in `update_password` (L974-990); `mkdtemp(dir="/run")` → `/run/appmage` (§5.9) |
| `mkosi.extra/usr/lib/appmage/appmage-installerd.py` | R | `home_sizing` import (L30), `first_home_room_problem`/`carry_room_problem`/`require_first_home_room` (L2839-2880), the LUKS payload and `recoveryKey` in `create_first_home_on_target` (L2703-2830), `HOME_SPACE_TOO_SMALL` and `USERCTL_NO_SPACE`, `mapper_path`/`HOME_ALREADY_OPEN` LUKS checks, `target_home_accepts_password` (LUKS image), `require_portable_home_room` (L3104), `PORTABLE_DRIVE_TOO_SMALL` first-home 60% rule, CRYPT-03 comments (L131); add §5.1-5.2 |
| `mkosi.extra/usr/lib/appmage/appmage-firstboot` | R | `"storage": "luks", "imagePath": …/.home` (L102) |
| `mkosi.extra/usr/lib/appmage/appmage-userctl` | R | luks docstring (L17); error logging (§5.9) |
| `mkosi.extra/usr/lib/appmage/appmage_user_dirs.py` | R | `home_storage()` luks branch (L152) |
| `mkosi.extra/usr/lib/appmage/appmage_cache_policy.py` | R | `home_storage` LUKS cache caps (L274) |
| `mkosi.extra/usr/lib/appmage/appmage_storage_server/account_identity.py` | R | `storage in ("directory","luks")` (L61-63) → add subvolume |
| `mkosi.extra/usr/lib/appmage/appmage_storage_server/restore_staging.py` | R | luks restore branch (L27-40) |
| `mkosi.extra/usr/lib/appmage/appmage_dbus_server/machine_agent.py` | R | `lost_lock` `homectl lock-all` (L196) → §5.6 |
| `scripts/sync-all.sh` | R | `home_sizing.py` sync entry (L811); add `disk_protection.py` |

### 10.2 Session server and app code

| File | Action | Evidence |
|---|---|---|
| `subsystems/web-runtime/apps/system-ui-server/src/server/helpers/own-recovery-key.js` | D | whole helper (`OWN_RECOVERY_KEY_RELATIVE`) |
| `subsystems/web-runtime/apps/system-ui-server/src/server/helpers/home-space.js` | D | auto_disk_size mirror (L1-2) |
| `subsystems/web-runtime/apps/settings/src/client/components/panels/MyRecoveryKeyCard.js` | D | whole card |
| `subsystems/web-runtime/apps/system-ui-server/src/server/rpc/RecoveryKeyRpc.js` | R | `mine`, `showMine`, `ownHome`, `home-password` purpose |
| `subsystems/web-runtime/apps/system-ui-server/src/server/helpers/recovery-key-vault.js` | R | home-password consume path; keep backup |
| `subsystems/web-runtime/apps/system-ui-server/src/server/rpc/SystemRpc.js` | R | `growMyHome` (L530), own-recovery-key import (L18), `getHomeSpace`, `createUser` `encryptHome`/`homeSizeGiB`, `changeMyPassword` key fields (L337-371, L506) |
| `subsystems/web-runtime/apps/system-ui-server/src/server/services/HomedUserService.js` | R | `hasRecoveryKey`, fullness, `growHome` (L35, L97) |
| `subsystems/web-runtime/apps/system-ui-server/src/server/services/OSConfigurationService.js` | R | `homeEncrypted`/`hasRecoveryKey` (L240, L260) → replaced by disk status |
| `subsystems/web-runtime/apps/system-ui-server/src/server/rpc/OSConfigurationRpc.js` | R | `homeEncrypted` description (L222) |
| `subsystems/web-runtime/apps/system-ui-server/src/server/rpc/StorageRpc.js` | K | backup passphrase (L224): keep, retag comment |
| `subsystems/web-runtime/apps/system-ui-server/src/server/services/StorageAccountService.js` | K | backup recovery key (L94): comment only |
| `subsystems/web-runtime/apps/system-ui-server/src/bin/os-cfg.js` | R | CRYPT-03 storage text (L1842-1846) |
| `subsystems/web-runtime/apps/system-ui-server/src/client/components/OsRecoveryKeyReveal.js` | K | reused for the machine key; header comment |
| `subsystems/web-runtime/apps/system-ui-server/src/client/i18n/{en,ar,es,hi,ta}.json` | R | "Grow home" and every per-home key/encrypt string (L6666 and related); add §8 strings |
| `subsystems/web-runtime/apps/settings/src/client/components/panels/MyAccountPanel.js` | R | `MyRecoveryKeyCard` (L2, L35), Grow home (L97-148), recovery-key field on password change (L379-540) |
| `subsystems/web-runtime/apps/settings/src/client/components/panels/UsersPanel.js` | R | encrypt checkbox and size (L225-314), key reveal (L139-150), badges (L32-42), `getHomeSpace` (L156) |
| `subsystems/web-runtime/apps/settings/src/client/components/panels/SecurityPanel.js` | R | per-home encryption rows (L38-43) → §5.8 card |
| `subsystems/web-runtime/apps/settings/src/client/components/panels/BackupPanel.js` | K | backup passphrase (L95-99) |
| `subsystems/web-runtime/apps/desktop-shell/src/client/components/login/OsLoginShell.js` | R | "Forgot password" via recovery key (L350) |
| `subsystems/web-runtime/apps/installer/src/client/components/OsInstallerApp.js` | R | key row text, `RecoveryKeyRpc` use (L15, L583); add encryption switch/notice |
| `subsystems/web-runtime/apps/installer/src/client/components/installerErrors.js` | R | `HOME_SPACE_TOO_SMALL` (L27), `PORTABLE_DRIVE_TOO_SMALL` first-home wording (L55); add `ENCRYPTION_SETUP_FAILED`, reinstall key errors |
| `subsystems/web-runtime/apps/installer/src/server/services/InstallerService.js` | R | CRYPT-03 key plumbing (L257) |
| `subsystems/web-runtime/apps/user-session-server/src/session/services.js` | R | `RecoveryKeyRpc` registration (L49); add `DiskProtectionRpc` |
| `subsystems/web-runtime/apps/user-session-server/src/runtime-kit/Logger.js` | K | modhex redaction (L17) stays |
| `subsystems/web-runtime/apps/user-session-server/src/runtime-kit/password-helper.js` | K | comment tag (L2) |
| `subsystems/web-runtime/packages/app-sdk/src/server/index.js` | K | comment tag (L11) |
| `subsystems/web-runtime/session-agent/src/main.rs` | K | backup passphrase (L581) |

### 10.3 Tests

| File | Action |
|---|---|
| `tests/test_first_home_sizing.py` | D |
| `tests/root1/test_home_size_fixed.py` | D |
| `tests/test_home_recovery_key_file.py` | D |
| `subsystems/web-runtime/apps/system-ui-server/tests/own-recovery-key.test.js` | D |
| `subsystems/web-runtime/apps/settings/tests/my-recovery-key-card.test.js` | D |
| `subsystems/web-runtime/apps/system-ui-server/tests/crypt-03-recovery-keys.test.js` | D (replace with disk-recovery-key tests) |
| `tests/root1/test_recovery_key.py` | R (keep format/normalize; drop per-home record parts) |
| `tests/root1/test_domains.py` | R (L566-647 sizing/storage cases) |
| `tests/root1/test_encrypted_home_restore.py` | R (luks → subvolume) |
| `tests/root1/test_machine_lost.py` | R (§5.6 steps) |
| `tests/storage/test_account_identity.py` | R |
| `tests/test_account_carry_over.py` | R (`carry_room_problem`, `home_storage`) |
| `tests/test_cache_policy.py` | R (luks caps) |
| `tests/test_install_time_home.py` | R (luks payload, L36, L284, L928) |
| `tests/test_installer_portable_first_home.py` | R (first-home size) |
| `tests/test_installer_slot_layout.py` | R (L72, L404-413) |
| `tests/installer_test_support.py` | R (L43) |
| `tests/test_secrets_not_in_argv.py` | R (extend to repart/cryptenroll) |
| `subsystems/web-runtime/apps/system-ui-server/tests/b6-encrypted-home-and-update-preview.test.js` | R |
| `subsystems/web-runtime/apps/settings/tests/b6-encrypted-home-and-update-preview.test.js` | R |
| `subsystems/web-runtime/apps/system-ui-server/tests/human-only-controls.test.js` | R (`showMine` → DiskProtectionRpc) |
| `subsystems/web-runtime/apps/system-ui-server/tests/no-secret-in-argv.test.js` | R |
| `subsystems/web-runtime/apps/system-ui-server/tests/cli-group-commander.test.js` | R (L179) |
| `subsystems/web-runtime/apps/installer/tests/installer-recovery-key.test.js` | R |
| `subsystems/web-runtime/apps/system-ui-server/tests/machine-lost-lock.test.js` | R |

### 10.4 Docs

| File | Action |
|---|---|
| `project/docs/architecture/design/subsystems/storage/user-home-persistence.md` | R: L23-32 (CRYPT-03 model, home_sizing, Grow home, own key), L113-177 → point here |
| The machine-groups design | R: §22.1 (research and LUKS record), §22.2 OS side (lock-all → §5.6), §22.4 checks 1-5 and 7, §22.5 LUKS parts |
| `project/docs/architecture/specs/appmage-account-sign-in.md` | R: L367 |
| `project/docs/architecture/specs/first-run-experience-and-connectivity.md` | R: §1 "encrypted home opens", L29-32, Step 2 "home is encrypted with it", Review key row (L468-500), `growMyHome` (L601) |
| `project/docs/architecture/specs/privilege-elevation-and-root-execution.md` | R: L110-121 (`showMine`, own key path) → new Root1 methods |
| `project/docs/architecture/specs/image-size-and-partition-layout.md` | R: L198-200 (`auto_disk_size`, CRYPT-03) |
| `project/docs/architecture/specs/persistent-storage-backup-sync-security-foundation.md` | R: L163-211 |
| `project/docs/architecture/specs/backup-restore-and-snapshot-browsing.md` | R: LUKS-home restore lines (L52-219); backup passphrase kept |
| `project/docs/architecture/specs/shared-application-storage.md` | R: encrypted-home references (rewritten 2026-12-17) |
| `project/docs/architecture/specs/linux-boxes.md` | R: L703-707, L1095 |
| `project/docs/architecture/specs/container-and-virtualization-support.md` | R: L123-126 |
| `project/docs/architecture/specs/user-home-sync.md` | R: L35 |
| `project/docs/architecture/specs/appmage-storage-server.md` | R: L64, L282 |
| `project/docs/architecture/design/subsystems/provisioning/installation-and-cloud-init.md` | R: L109 |
| `project/docs/user/apps/installer/usage.md` + `subsystems/web-runtime/apps/installer/docs/usage.md` | R: key and encryption sections (L82-184) |
| `project/docs/user/apps/installer/development.md` + `subsystems/web-runtime/apps/installer/docs/development.md` | R: L58-61 |
| `project/docs/user/apps/settings.md` + `subsystems/web-runtime/apps/settings/docs/index.md` | R: L75-90 |
| `project/docs/user/apps/settings/panels/users.md` + `subsystems/web-runtime/apps/settings/docs/panels/users.md` | R: Grow home and encryption (L27-40) |
| `project/docs/user/security-and-identity/user-accounts.md` | R: L3-40 |
| `project/docs/user/security-and-identity/index.md` | R: L17 |
| `project/docs/user/files-and-storage/user-home-and-persistence.md` | R: L20-22 |
| `project/docs/user/getting-started/manual-install.md` | R: L100-109 |
| `project/docs/user/getting-started/persistent-usb.md` | R: L29 (USB never encrypted) |
| `project/docs/user/getting-started/system-requirements.md` | R: L59 (TPM2 for encryption) |
| `mkosi.extra/usr/share/dbus-1/system.d/org.appmage.installer-homed.conf`, `scripts/check-subsystems.sh` | K: installer homed stays |

The user-facing docs are partly duplicated between `project/docs/user/` and
the apps' `docs/`. Under the app specification the app copy is canonical, so edit there
and keep the `project/docs` copy in step until ingestion lands.

## 11. Test plan

**Tooling first:**
- `scripts/run-vm.sh --tpm` and `just instance create … --tpm` (or
  `just instance tpm enable --name <n>`). The flag is stored in the instance
  registry. Done 2026-12-17; details in
  [Dev Instance Tooling](dev-instance-tooling.md), "A virtual TPM 2.0".
- It starts `swtpm socket --tpm2 --terminate` with state and control socket in
  `~/.local/state/appmage-vm-tpm/<instance>` (not `.runtime`: the host's swtpm
  AppArmor profile denies the dev-data disk), and passes QEMU
  `-chardev socket,id=chrtpm,path=… -tpmdev emulator,id=tpm0,chardev=chrtpm -device tpm-crb,tpmdev=tpm0`.
- `just instance tpm clear --name <n>` clears the state dir with the VM
  stopped, to force the recovery prompt.
- `scripts/remote-vm/appmage-remote-vm-run` gets `TPM=1` in
  `/etc/appmage-remote-vm/<name>.env` (`remote-vm configure --tpm` + `install`),
  with state in `/var/lib/swtpm/appmage-remote-vm-<name>`.
- The remote test host has swtpm installed. Its AMD fTPM is off in BIOS and is not used.
- Unit tests for both launchers' argv.

**Unit and Root1 tests (no VM):**
- the repart definitions generator
- key-file handling (0600, `/run/appmage`, removed in `finally`)
- the systemd-recovery token JSON
- `disk_protection.py`: polkit gating per method, rotate ordering with a
  crash at each step, never logging the key
- lost-lock steps
- the squota mode check refusing in full `qgroup` mode
- `UsersSetHomeLimit`
- the unlock script against fixtures: not LUKS → no-op; LUKS on another disk
  → ignored
- sandbox writable-root assertion (§5.9)
- error logging includes class and errno

**Live matrix** (dev image, live boot each time; VM `default` and a remote test VM):

| Path | swtpm | no TPM |
|---|---|---|
| Erase | encrypted; boots with no prompt; `cryptsetup luksDump` shows recovery + tpm2 tokens only; `homectl inspect` shows subvolume | unencrypted; notice shown; no question |
| Alongside (coexist) | as erase | as erase |
| Reinstall, keep | asks the recovery key; files and account kept; no prompt at boot | unchanged flow |
| Reinstall, reset | new container; old key refused | unchanged |
| Portable USB | never encrypted, no question | same |
| Opt-out on a TPM machine | unencrypted, Review says so | — |

Also:
- **Recovery prompt:** `just instance tpm clear`, boot → Plymouth prompt in the chosen
  language. A wrong key asks again. The right key boots; re-seal runs; the
  next boot has no prompt; admins see the notice.
- **Updates:** apply a delta update and a slot switch (A→B), then roll back.
  No prompt at any boot.
- **Live medium can't unlock:** boot the live stick next to an installed
  protected disk. `systemd-cryptsetup attach` with the TPM from the live
  session must fail (phase restriction), and the live initrd must not touch
  the internal var.
- **Changed command line:** start with one changed in the boot loader → prompt
  (PCR 12).
- **Key rotation:** Settings › Security › Make a new recovery key → the old
  key fails at the prompt and the new one works. Kill Root1 mid-rotation:
  there is still a working key.
- **Admin view:** an admin sees the key after polkit; a non-admin sees no
  button; the Assistant (`os` tool) can't reach it (catalogue shows
  `agent: false`); the journal contains no key.
- **Home limits:** off by default (no quota on homes; squota mode on). Turn
  one on at 2 GB, fill → EDQUOT and the message, while login still works.
  Turn it off → writes work. Run the squota write benchmark.
- **Report lost:** against the joined VM → sessions lock, tpm slot wiped,
  power-off after 60 s. Next boot prompts. After the key, no automatic
  re-seal until an admin turns it back on.
- **0.2 → 0.3 upgrade:** `scripts/test-upgrade-e2e.sh` with a real 0.2
  target. The directory homes still log in, the unlock unit is a no-op, and
  Settings says "not encrypted (installed before encryption)".
- **Real hardware (test laptop):** firmware TPM erase install. Measure boot time
  against the unencrypted baseline (boot marks `var-unlocked`). Check the
  fTPM stall behaviour, a firmware setting change (SB toggle) → prompt →
  re-seal, and a USB stick install.
- **First-Run §7** answers re-checked on the live boot.

## 12. Open questions

**Answers (2026-12-17):** Q1 plan time (shown on Review). Q4 the recovery key alone. Q5 yes: administrators only, this computer's recovery key on the login screen, rate-limited. Q6 lock and power off after 60 s. Q12 v0.3 (MS-002), not 0.4. An image rebuild is approved for this work. The rest (Q2, Q3, Q7, Q8, Q10, Q11) are settled through tests; Q9 human-only for 0.3.


- **Q1. Recovery key generation time.** We keep plan-time generation (shown
  on Review, before the install) and enroll it with a `systemd-recovery`
  token. This is functionally what `systemd-cryptenroll --recovery-key`
  produces. The alternative is literal `cryptenroll --recovery-key` at
  execute time, which would move the reveal to after the install step.
  Recommendation: plan time.
- **Q2. Phase-restricted PCR 11 signature.** Can our mkosi restrict
  `systemd-measure` phases, and should we add a separate initrd-unlock
  signing key? This is required for safety (the live medium is publicly
  signed). It is build work in `scripts/build-os.sh` and the keys directory.
- **Q3. Release signing-key rotation.** An update signed by a new key would
  prompt every protected machine. We need a pre-rotation update that enrolls
  the next public key as a second TPM2 slot.
- **Q4. Reinstall-keep on an encrypted drive.** Is the recovery key enough,
  or do we also check an account password after unlocking?
- **Q5. The last administrator forgets their password.** Proposal: the login
  screen's "Forgot password?" appears for administrators only and accepts
  **this computer's recovery key** (checked by Root1 with `cryptsetup open
  --test-passphrase` over stdin, rate-limited), then sets a new password.
  Otherwise the only path is a reinstall-keep.
- **Q6. Report lost power-off.** Should a protected machine power off (keys
  leave memory) or only lock? Recommendation: power off after 60 s.
- **Q7. Squota and incus.** Does incus's btrfs storage driver (pool under
  `lib/incus/disks`) enable or expect full qgroups on the same file system?
  Also: confirm homed v262 sets the limit on the subvolume's level-0 qgroup
  and that squota enforces `max_rfer` (UNVERIFIED; read `homework-quota.c`
  and test).
- **Q8. A protected machine whose stored key copy is missing.** Is rotation
  from the active volume key (`dmsetup table --showkeys` → `luksAddKey
  --volume-key-file`) acceptable, and is it reliable on cryptsetup 2.8.9?
- **Q9. Home limits through the Assistant.** Should they be agent-callable
  with an approval card, or human-only (this spec: human-only for 0.3)?
- **Q10. Initrd kernel modules.** Are `drivers/char/tpm` and `crypto/`/aesni
  builtin in the 7.3.x kernel? If they aren't, our
  `KernelModulesInitrdInclude=` regex drops them. Check `modules.builtin` of
  the dev build. Also record the UKI size change.
- **Q11. Plymouth language tag on the ESP.** Is an unmeasured file under
  `/loader/` acceptable, or should the prompt be English plus a universal
  icon only?
- **Q12. Milestone.** The audit estimated 45–70 agent hours and advised 0.4.
  The task is filed under v0.3 (MS-002) as instructed. A maintainer
  should confirm the slot against the 0.3 first-ten-minutes gate.

## 13. Implementation notes: storage, homes, Settings and removal (2026-12-17)

What the storage/homes/Settings half of this work built differently from, or
more precisely than, §5.5–§5.8 and §7, and why.

- **Q8, missing stored key: rotation is refused, not done from the volume
  key.** A LUKS2 volume key lives in the kernel keyring, so
  `dmsetup table --showkeys` does not show it, and reading it any other way
  means handling the master key in user space. `DiskRecoveryKeyRotate` and
  `DiskRecoveryKeyShow` answer `RecoveryKeyMissing` when
  `/var/lib/appmage/security/disk/recovery-key` is absent or unsafe (not
  root-owned 0600, a link, larger than 256 bytes). Settings says the key isn't
  stored on this computer. The person still has the copy they saved at
  install.
- **Rotation order (§5.8):** `luksAddKey --key-file=<stored> --new-keyfile=<new>`
  → find the new slot by diffing keyslots → import the `systemd-recovery` token
  for it → store the new copy atomically (W1's
  `appmage_disk_protection.store_recovery_key`) → `luksKillSlot` each old
  recovery slot using the new key → remove the old tokens. Key files are
  0600 under `/run/appmage/disk-protection` and removed afterwards. A crash at
  any step leaves a working stored key.
- **Admin methods go through the session agent.** The session server cannot
  answer a polkit prompt over the system bus, so `DiskRecoveryKeyShow`,
  `DiskRecoveryKeyRotate`, `DiskTpmReseal` and `UsersSetHomeLimit` are session
  agent verbs (`disk-recovery-key-show`, `disk-recovery-key-rotate`,
  `disk-tpm-reseal`, `user-home-limit`), never user-first. Rule 35 lists the
  four new actions. `user-home-limit` needs the administrator window (Root1's
  authorization table).
- **"Never `_keep`" in our chain: a one-time approval below the RPC.** The
  three key actions (show, make new, turn automatic unlock back on) never run
  on the administrator window, which the Assistant's `agent.run-privileged`
  also opens. Each needs its own approval, used once, at three levels:
  1. Settings asks for an elevation token for the scope `disk.recovery-key`
     (a new password prompt each time, 2-minute lifetime). That scope is
     one-time: Root1 checks the password and opens this one approval, which is
     separate from the administrator window.
  2. `DiskProtectionRpc` spends the token (`armOneTimeGrant`): it is deleted.
  3. The agent runs `disk-recovery-key-*` / `disk-tpm-reseal` only by taking
     (and so spending) its copy; the administrator window is not enough.
     Root1 takes its own copy for the caller's UID before
     the polkit check, whatever the outcome. Any other caller gets an
     ordinary interactive polkit check for the same action.
- **One lock for the slot and state.json.** The boot re-seal
  (`appmage-disk-protection boot`) and Root1 (Report lost, re-seal, rotation)
  flock `/run/appmage/disk-protection`. The boot re-seal re-reads
  `state.json` under the lock and never re-seals, or writes its stale copy,
  over a `lost` written meanwhile; Report lost waits for a re-seal in
  progress and then wipes the slot it made. Root1's key changes wait 20 s for
  the lock and then answer `Busy`; a failed re-seal answers `ResealFailed`.
- **Re-seal after a recovery-key startup (D9, accepted 2026-12-17).**
  It stays automatic and binds the PCR 12 measured on that boot. Accepted for
  usability: an attacker who tampers with the boot options and gets the
  machine's owner to type the recovery key once gets the tampered state re-sealed. The
  only exception is a machine reported lost.
- **Report lost and Reinstall, keep my files:** the installer does not
  re-enrol the kept drive's TPM2 slot when its `state.json` says `lost`
  (recovery key only, same as the boot re-seal and Settings).
- **Old encrypted homes keep their guard.** An administrator still cannot
  reset the password of a `luks`/`fscrypt` home made before this change
  (`EncryptedHome`): a new hash would lock its owner out of their files.
- **`UsersSetHomeLimit(username, payload)` takes JSON `{"bytes": n | null}`**
  (D-Bus signature `ss`), like the other Root1 user methods, not a nullable
  integer. Limits are rounded down to whole GB, 1 GB to 64 TB. Root1 enables
  squota on first use (`btrfs quota enable --simple /var`), refuses on full
  qgroups or a non-btrfs `/var` (`HomeLimitsUnavailable`), and refuses a home
  that is not a subvolume home. `SystemRpc.setHomeLimit` is `agent: false` (Q9).
- **Q5's Root1 method is `DiskRecoveryPasswordReset(username, payload)`.**
  The login screen's server calls it straight on the system bus (no session
  agent there). Root1 admits only the greeter's UID, refuses a non-administrator
  target and an unencrypted computer, and checks the key with
  `cryptsetup open --test-passphrase --key-file=-` (key on stdin). Wrong keys
  back off on one machine-wide counter (2^n seconds, up to 5 minutes). The
  login screen offers Forgot password only when the account's
  `canResetWithRecoveryKey` is true (administrator and encrypted computer).
- **Report lost (§5.6) powers off once per report.** The machine agent asks
  again every minute while the portal says lost, and after every boot. Root1
  records `lost` and schedules the power-off only when `lost` is not already
  set; later calls return `poweroff: "skipped"` and still lock sessions and
  wipe the TPM2 slot again if one came back.
- **Known gaps:**
  - The power-off notice is `shutdown --poweroff +1` with the §5.6 English
    text, shown by logind/wall. It is not yet a translated per-session notice.
  - The administrator notice after a recovery-key boot (§5.8) is shown in the
    Settings › Security card from `DiskProtectionStatus`
    (`lastRecoveryBootAt`, `resealNotice`), not yet as a desktop notification.
  - The portal-visible `atRestProtection: false` heartbeat field is not added
    (machine agent heartbeat is outside this half).
- **Restore staging:** every backup restore is now staged in `/var`
  (`restore_staging.py`); the in-home staging for LUKS homes is removed with
  them ([Backup, restore and snapshot browsing](backup-restore-and-snapshot-browsing.md)).
- **App data cache:** `appmage_user_dirs` no longer moves a LUKS account's
  cache into `~/.cache`; every account's cache is
  `/var/cache/appmage/users/<uid>`. A 0.2 development `/home/<name>.home`
  image home still counts as a person's home (`has_homed_home`).
- **Guard:** `system-ui-server/tests/no-per-home-encryption-model.test.js`
  fails if an identifier of the old model comes back in product code or docs.

## 14. Implementation notes: installer, early boot and build (2026-12-17)

What the installer/early-boot/build half of this work built differently from,
or more precisely than, §5.1–§5.4, §5.8, §8 and §12, and why.

- **Q2, phase restriction: a ukify wrapper and a separate disk-unlock key.**
  mkosi 27 (our build host) has no setting for the phases of its expected-PCR
  signature. `scripts/build-os.sh` runs `scripts/prepare-pcr-unlock-key.sh`,
  which puts `scripts/mkosi-tools/ukify` and the build's disk-unlock key pair
  in a private directory passed as `--extra-search-path`, so mkosi runs that
  wrapper as its `ukify`. For a signed `ukify build` the wrapper keeps mkosi's
  pair (the Secure Boot key, every phase, with and without `var-decided`, and still the `.pcrpkey`) and
  adds the disk-unlock pair with `--phases=enter-initrd`.
  - ukify accepts only the phases that systemd itself measures and has no option
    for another one. `var-decided` is ours (§5.3), so the wrapper runs the real
    ukify with that word added to its list. A ukify that keeps its list
    elsewhere stops the build with a message naming the wrapper.
  - `scripts/build-os.sh` asks this before the image is made
    (`ukify check-phases`, in mkosi's own tools). In a fresh checkout those
    tools don't exist yet; then a refusal shows only when the UKI is made.
  - The disk-unlock key is RSA 2048 (every TPM2 can verify that size).
    Release: the `pcr-signing` key on the hardware key; a release build
    without it is refused.
    Dev: `.runtime/keys/appmage-pcr-unlock-dev.*`, made on first use and kept.
  - Only the public half enters the image, at
    `/usr/lib/appmage/tpm2-pcr-unlock-public-key.pem`.
- **The var binds to the disk-unlock public key, not the stub's `.pcrpkey`.**
  §5.2 named "the live UKI pcrpkey" (`/.extra/…`, `/run/systemd/…`). That key
  is signed for every phase, so binding to it would let a booted live system
  unseal an installed disk. The installer, the re-seal service and the kept
  drive's re-enrolment use `/usr/lib/appmage/tpm2-pcr-unlock-public-key.pem`
  only. Keeping `.pcrpkey` on the all-phase key also keeps `systemd-creds`
  (the keyring's sealed key file) working after boot.
  - The release Secure Boot key is RSA 2048 since 0.3, so every TPM2 can check
    this policy too.
- **§5.3 re-seal check: the initrd's own result decides.** With an
  enter-initrd-only signature the booted system can't test-unseal the slot,
  so `appmage-disk-protection-firstboot.service` reseals when
  `/run/appmage/var-unlock.json` says `recovery`, or on the first boot when it
  doesn't say `tpm2`. A `tpm2` unlock on the first boot just sets
  `firstBootResealDone`. It records `lastRecoveryBootAt`, and `resealNotice`
  (`done` | `failed`) for Settings (§13).
- **Q11, prompt language: a LUKS2 header token, not an ESP file.** The
  installer imports `{"type":"appmage-locale","keyslots":[],"language":"ta"}`
  next to the `systemd-recovery` token. It is on the device being unlocked,
  needs no ESP mount in the initrd, and isn't measured. The prompt strings for
  all five languages are generated from the i18n dictionaries into
  `mkosi.initrd.include/…/usr/lib/appmage/var-unlock-strings.tsv` by
  `scripts/generate-initrd-unlock-strings.py` (`--check` runs in
  `just check-i18n`). Plymouth needs a font with the script for Tamil, Hindi
  and Arabic text to render: see "Letters" in the prompt's section.
- **§5.4 prompt: our own loop, not `systemd-cryptsetup` `tries=0`.**
  `appmage-initrd-var-unlock` tries the TPM headless first. The unit is
  ordered `After=tpm2.target systemd-pcrphase-initrd.service cryptsetup-pre.target`
  (`Wants=tpm2.target`); `tpm2.target` waits at most the 5 s `JobTimeoutSec`
  drop-in on `dev-tpm*.device`, so unprotected boots wait at most that long.
  The script then waits up to 20 s for `/dev/tpmrm0`, and only when the var is
  LUKS with a TPM2 token.
  - **A second look for a slow TPM.** The kernel looks for the TPM once, before the
    initrd starts. When the chip answers too slowly at that moment, the driver gives
    up and there is no device until the next start. `appmage-initrd-tpm-probe.service`
    asks the kernel to look again (`drivers_probe`), only when the firmware names a
    TPM2 and there is no device. No attempt starts later than 3 s, so a chip found then is
    inside the 5 s of `tpm2.target`, and systemd's units measure `enter-initrd` and
    unlock in their usual order. `tpm2.target` is ordered after it, so nothing is
    measured before the look is over. A chip it brought back must answer five plain
    reads of a PCR, spread over more than a second, within 0.3 s each, at the latest about 9 s
    after the look began;
    otherwise the driver lets go of it again and
    the start goes on as without a TPM, with the recovery key. The same holds when the look
    ends in any other way, also at its time limit: `ExecStopPost=` lets go of a chip that has
    no proof. There is one look in a start,
    and none after a start that was not completed: before the kernel is asked, the firmware variable
    `AppMageTpmLook-aed0f2fa-0339-41c9-9c0c-b3889f75f438` is written (the write returns when the firmware has stored it) and read back.
    When it can't be written, or is there already, there is no look and the drive asks for the key.
    So a chip that fails later costs one restart at most, never a second.
    `appmage-tpm-look-done.service` clears the variable after the last measurement that can restart
    the computer, and only in a start that got through with the chip or whose look ended without one.
    A start that was denied the look leaves it, so after such a failure the drive asks for the key
    until the kernel's own look finds the chip again. Whoever can change the variable gets the
    question for the key or one more look: it decides neither what is measured nor what is opened. If the driver doesn't let go (the chip hangs inside
    the kernel), the log says so and the start goes on as with any TPM that fails: systemd may
    restart the computer. (systemd restarts the
    computer when a TPM that is there fails at a measurement.) It measures and opens
    nothing itself.
  - **Late TPM and the enter-initrd measurement.** The slot's policy holds for
    PCR 11 after exactly one `enter-initrd` extension. When the TPM appears
    after `tpm2.target` gave up, `systemd-pcrphase-initrd.service`
    (`systemd-pcrextend --graceful enter-initrd`) found no TPM, measured
    nothing and still succeeded. Before unsealing, the script extends
    `enter-initrd` itself, only when the unit ran with its condition met
    (`ConditionResult=yes`, `ActiveState=active`; a measured UKI boot) and
    systemd's userspace measurement log `/run/log/systemd/tpm2-measure.log`
    has no `enter-initrd` record, and at most once (marker
    `/run/appmage/var-unlock-pcrextend`). A double extension would make the
    unseal fail, so any doubt means "don't extend": the worst case is the
    recovery prompt. Unit name, `ConditionSecurity=measured-os`, the
    `/usr/lib/systemd/systemd-pcrextend` path and the log path were checked
    in the systemd 262.2 initrd tree of the build cache; the log record's
    exact content on a real late-TPM boot is UNVERIFIED (to check on a test laptop).
  Otherwise it asks
  with `systemd-ask-password` (our translated title; the help text and "That
  key didn't work" go through `plymouth display-message`). It normalizes the
  key (case, spaces and dashes) and opens with
  `cryptsetup open --key-file=-` (stdin). A wrong key asks again, forever.
- **Var on the boot disk for every boot.** The only-var fallback is used
  only when the boot partition (`StubDevicePartUUID`, else
  `LoaderDevicePartUUID`) is unknown or never appears
  (10 s, sleeping between looks); a known boot disk without a var (a live
  stick next to an installed disk) never takes another disk's var.
- **Reinstall, reset** creates the encrypted var at the planned var size, as
  coexist does, never "the rest of the disk" (which could take another OS's
  free space on a shared disk).
- **Var on the boot disk (paths).** The unlock unit resolves var
  through `StubDevicePartUUID`, else `LoaderDevicePartUUID` (sysfs only), and writes
  `/run/appmage/var-device`. `appmage-initrd-etc-setup` mounts
  `/dev/mapper/var` when it exists, else that device, else
  `by-partlabel/var` as before. So a live stick never mounts an installed
  disk's var, even unprotected.
- **Q10, initrd modules:** `KernelModulesInitrdInclude=` replaces mkosi's
  default list, so it gains `^crypto/`, `^arch/x86/crypto/`, `^lib/crypto/`
  and `drivers/char/tpm/`. `tpm2-tss` and `cryptsetup` already come with
  mkosi's Arch initrd. Record the UKI size change at the next build.
- **`editor no`** is written into the installed ESP's `loader.conf` by every
  disk install (`ensure_loader_editor_off`); the live medium keeps its editor.
- **Plans.**
  - `encryption` = `{available, enabled, reason}`.
  - A recovery key is made only when the plan makes a new encrypted var
    (erase, coexist, reset with a working TPM and encryption on). Otherwise
    no key and no `recoveryKey` field; an earlier key is carried forward if
    encryption is turned back on.
  - Keep-my-files plans: `encryption.reason` is `kept`, `available` is false
    (nothing to choose) and `enabled` says whether the kept drive is
    encrypted. `keptDriveEncrypted` is set too.
  - Erase and reset over an encrypted AppMageOS set `replacesEncryptedDrive`.
- **Carried files:** the 8 GB "Your files" limit stays at plan time. At
  execute time `carry_that_fits` leaves the files out (settings still come)
  when they would leave less than 2 GiB free on the target var. That is the
  "target's real free space" rule of §5.5; it is never a failed install.
- **A failed protected erase** (`ENCRYPTION_SETUP_FAILED`) zaps the target's
  GPT, so nothing half-made boots (§6). Coexist and reset leave the var range
  unallocated for repart. Their failure leaves the other OS untouched and
  AppMageOS unbootable until the install is retried, the same as a failed
  unprotected copy.
- **Reinstall, keep my files, on an encrypted drive:** the plan opens the kept
  var read-only with the typed key (stdin) and checks the account without a
  password (Q4). Execution opens it again with that key and re-enrols TPM2
  only when the kept token's public key differs from this image's disk-unlock
  key. A partly set-up account found on the target, when its password check
  can't run, is now `KEPT_ACCOUNT_UNCHECKED`, not `ACCOUNT_PASSWORD_MISMATCH`.
- **Simple quotas** are enabled at install on every var, protected or not,
  best effort (§5.7).

