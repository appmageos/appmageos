#!/usr/bin/env bash
# Storage write policy, once per boot, before tmpfiles/journal flush/login.
# 0.3 design (see
# project/docs/architecture/specs/persistent-storage-backup-sync-security-foundation.md):
#
# 1. Cache persists on every persistent install. /var/cache is its own
#    Btrfs subvolume with No_COW (+C), so browser/WebKit, icon, thumbnail
#    and font caches survive a reboot. 0.2 mounted a 1.5G tmpfs over it on
#    every install mode, which wiped all of that every boot; a cache is meant to be
#    preserved.
#    The live session keeps the tmpfs: its whole /var is RAM anyway, and
#    the separate mount keeps the cache out of the portable-persist rsync
#    (--one-file-system) and caps it at a fixed size.
# 2. One-time migration of a 0.2 layout: a CoW cache subvolume whose
#    content was hidden under the tmpfs since 0.2 (stale by definition) is
#    recreated empty with +C. Self-describing: the +C flag itself is the
#    "migrated" state, so a fresh 0.3 install (created +C by the installer
#    or prepare-persistent-storage) is never touched.
# 3. Slow-device stall prevention, independent of the filesystem: when the
#    var disk is USB, MMC/SD or rotational (or the portable-USB marker
#    exists and the disk is not a virtual one), bound the system's dirty page cache (vm.dirty_bytes 64 MiB,
#    dirty_background_bytes 16 MiB, instead of 20%/10% of RAM: about 1.5 GB
#    on 8 GB, minutes of writeback on a stick) and switch the disk to BFQ.
#    No per-device strict_limit: the 0.3 first cut (strict_limit + 2 MiB
#    max_bytes on the btrfs-N and disk bdis) throttled EVERY writer on /var
#    as soon as ~1.4 MB was dirty -- journald, the shell, the Browser's
#    cookie/LocalStorage writes -- and forced hot mmap pages (the journal)
#    to be rewritten over and over. Link clicks froze the desktop on the
#    2026-12-17 portable install. Measured (`just bench-slow-storage`, 8 MB/s):
#    2 MiB strict cap: heartbeat max 12.0 s, UI write max 4.6 s, fsync max
#    24.7 s, storm 84 s; global 64/16 MiB: heartbeat max 69 ms, UI write max
#    1.3 s, fsync max 1.3 s, storm 39 s; kernel defaults: final sync 24.7 s.
#    io.max/IOWriteBandwidthMax is deliberately NOT used: throttled
#    writeback behind a shared filesystem commit is a documented priority
#    inversion. Fast internal disks are left untouched.
# 4. /var/tmp: nothing in it survives a restart, on any mode. On a USB stick or SD card and
#    in the live session it is 256 MB of memory, to spare the device. On an internal disk it
#    is a folder on the disk, emptied here: programs put there what is too large for memory
#    (podman unpacks every image layer there), and 256 MB failed with hundreds of GB free.
# 5. Core dumps stay disabled on every mode.
#
# Test hooks (tests/storage/test_write_policy.py): APPMAGE_POLICY_ROOT
# prefixes every filesystem path, APPMAGE_POLICY_SYSFS replaces /sys,
# APPMAGE_VAR_DEVICE names the var partition device.
set -euo pipefail

R="${APPMAGE_POLICY_ROOT:-}"
SYS="${APPMAGE_POLICY_SYSFS:-/sys}"
PROCSYS="${APPMAGE_POLICY_PROCSYS:-/proc/sys}"
VAR="$R/var"
PROVISIONING="$VAR/lib/appmage/provisioning"
STATE_FILE="$R/run/appmage/storage-class"
# System-wide dirty page limits on a slow var device (see 3. above). The
# background flush starts at 16 MiB (two seconds of an 8 MB/s stick) and a
# writer is throttled only past 64 MiB, so short interactive writes never
# wait; one bulk writer is slowed before minutes of writeback pile up.
# A provisioning/storage-class file with `dirty_bytes=N` overrides the limit
# (the background threshold is a quarter of it).
SLOW_DIRTY_BYTES_DEFAULT=$((64 * 1024 * 1024))
# Requests the disk's queue holds for BFQ to sort. The kernel gives twice the
# driver's queue depth, and usb-storage's depth is 1: with 2 slots a forced
# save waits for a free slot behind a download before BFQ ever sees it.
# Sticks plugged in later get the same from 61-appmage-slow-usb-queue.rules.
SLOW_QUEUE_SLOTS=64

log() { echo "appmage-write-policy: $*" >&2; }

fstype_of() { findmnt -n -o FSTYPE -T "$1" 2>/dev/null || true; }

is_persistent() {
  [[ -s "$PROVISIONING/installed.json" ]] && [[ "$(fstype_of "$VAR")" != "tmpfs" ]]
}

is_mountpoint() { findmnt -n "$1" >/dev/null 2>&1; }

has_nocow() {
  local attrs
  attrs="$(lsattr -d "$1" 2>/dev/null | awk '{print $1}')" || return 1
  [[ "$attrs" == *C* ]]
}

# --- 1/2: persistent No_COW cache ---------------------------------------
migrate_cache_layout() {
  local cache="$VAR/cache"
  [[ "$(fstype_of "$VAR")" == "btrfs" ]] || { install -d -m 0755 "$cache"; return 0; }
  if [[ -d "$cache" ]] && has_nocow "$cache"; then
    return 0
  fi
  log "cache: recreating $cache as an empty No_COW subvolume (0.2 layout or plain directory)"
  if [[ -e "$cache" ]]; then
    if btrfs subvolume show "$cache" >/dev/null 2>&1 && btrfs subvolume delete "$cache" >/dev/null 2>&1; then
      :
    else
      local aside="$VAR/cache.pre-nocow"
      rm -rf -- "$aside"
      mv -- "$cache" "$aside"
      if btrfs subvolume show "$aside" >/dev/null 2>&1; then
        btrfs subvolume delete "$aside" >/dev/null 2>&1 || rm -rf -- "$aside"
      else
        rm -rf -- "$aside"
      fi
    fi
  fi
  btrfs subvolume create "$cache" >/dev/null
  chmod 0755 "$cache"
  chattr +C "$cache"
}

# A directory made before its parent got +C (the installer sets +C on the cache subvolume
# after a promotion copies content in, and a carry-over copy does not keep the flag) stays CoW,
# and so does every file later created in it: on the 2026-12-17 portable install all of
# /var/cache/appmage/users/<uid> (WebKit's HTTP cache included) was CoW under a +C /var/cache.
# Self-describing like the migration above: once /var/cache/appmage has +C this is a no-op;
# otherwise every directory below /var/cache gets +C (files that already hold data cannot
# change; new ones are No_COW from their first write).
heal_cache_nocow() {
  local cache="$VAR/cache"
  [[ "$(fstype_of "$VAR")" == "btrfs" && -d "$cache/appmage" ]] || return 0
  has_nocow "$cache/appmage" && return 0
  log "cache: setting No_COW on directories made before $cache had it"
  find "$cache" -xdev -type d -print0 | xargs -0 -r -n 64 chattr +C 2>/dev/null || true
}

# journald creates system.journal at the journal flush, and systemd orders that flush BEFORE
# systemd-tmpfiles-setup, whose journal-nocow.conf sets +C on /var/log/journal. So the first
# system.journal of an install is CoW (journald logs "copy-on-write is enabled. This is likely
# to slow down journal access substantially"), and on compress=zstd Btrfs every rewrite of a
# journal page rewrote a compressed extent: 111 MB written in 90 s for 145 log lines on the
# 2026-12-17 portable install. This unit runs before the flush: it makes the directories
# No_COW and, while journald has not opened /var yet (no flushed marker), moves a CoW active
# file aside under journald's own set-aside name (journalctl still reads it, vacuum removes it)
# so journald starts a No_COW one.
heal_journal_nocow() {
  local journal="$VAR/log/journal" mid file base
  [[ "$(fstype_of "$VAR")" == "btrfs" ]] || return 0
  mid="$(cat "$R/etc/machine-id" 2>/dev/null || true)"
  [[ "$mid" =~ ^[0-9a-f]{32}$ ]] || return 0
  install -d -m 2755 "$journal" "$journal/$mid"
  has_nocow "$journal" || chattr +C "$journal" 2>/dev/null || true
  has_nocow "$journal/$mid" || chattr +C "$journal/$mid" 2>/dev/null || true
  [[ -e "$R/run/systemd/journal/flushed" ]] && return 0
  for file in "$journal/$mid"/system.journal "$journal/$mid"/user-*.journal; do
    [[ -f "$file" ]] || continue
    has_nocow "$file" && continue
    base="$(basename "$file" .journal)"
    log "journal: moving CoW $file aside; journald starts a No_COW one"
    # journald's own name for a file it set aside (<name>@<realtime usec>-<random>.journal~,
    # both 16 hex digits), so its vacuum counts and removes it like any other.
    mv -- "$file" "$journal/$mid/$(printf '%s@%016x-%016x.journal~' "$base" "$(( $(date +%s) * 1000000 ))" "$(( (RANDOM << 30) ^ (RANDOM << 15) ^ RANDOM ))")"
  done
}

# --- 3: slow-device classification and policy ---------------------------
var_partition_name() {
  local dev="${APPMAGE_VAR_DEVICE:-}"
  if [[ -z "$dev" ]]; then
    dev="$(findmnt -n -o SOURCE -T "$VAR" 2>/dev/null | sed 's/\[.*//' || true)"
  fi
  [[ -n "$dev" ]] || return 1
  dev="$(readlink -f "$R$dev" 2>/dev/null || echo "$dev")"
  basename "$dev"
}

disk_of_partition() {
  local part="$1" node
  node="$(readlink -f "$SYS/class/block/$part")"
  if [[ -e "$node/partition" ]]; then
    basename "$(dirname "$node")"
  else
    basename "$node"
  fi
}

# Prints "slow <reason>" or "fast". Read-only, sysfs only: a disk can move
# between an internal port and a USB enclosure, so this is decided every
# boot, not stored at install time.
classify_disk() {
  local disk="$1" node
  node="$(readlink -f "$SYS/class/block/$disk")"
  if [[ "$node" == */usb* ]]; then echo "slow usb"; return; fi
  if [[ "$disk" == mmcblk* || "$node" == */mmc_host/* ]]; then echo "slow mmc"; return; fi
  # A virtual disk is a file on some computer's drive. virtio-blk reports rotational=1 by default
  # whatever backs it (QEMU), and the portable marker says how the system was set up, not that
  # this is a stick: neither makes it slow.
  if [[ "$node" == */virtio* ]]; then echo "fast"; return; fi
  if [[ "$(cat "$node/queue/rotational" 2>/dev/null || echo 0)" == 1 ]]; then
    echo "slow rotational"; return
  fi
  if [[ -e "$PROVISIONING/portable-usb-mode" ]]; then echo "slow portable-marker"; return; fi
  echo "fast"
}

btrfs_bdi_for_partition() {
  local part="$1" devlink fsdir
  for devlink in "$SYS"/fs/btrfs/*/devices/"$part"; do
    [[ -e "$devlink" ]] || continue
    fsdir="$(dirname "$(dirname "$devlink")")"
    [[ -e "$fsdir/bdi" ]] && { readlink -f "$fsdir/bdi"; return 0; }
  done
  return 1
}

slow_dirty_bytes() {
  local override="$PROVISIONING/storage-class" value
  if [[ -s "$override" ]]; then
    value="$(sed -n 's/^dirty_bytes=\([0-9][0-9]*\)$/\1/p' "$override" | head -1)"
    if [[ "$value" =~ ^[0-9]+$ ]] && (( value >= 16777216 && value <= 1073741824 )); then
      echo "$value"; return
    fi
  fi
  echo "$SLOW_DIRTY_BYTES_DEFAULT"
}

# Undo a per-device cap (the 0.3 first cut set it; sysfs forgets it at reboot,
# but a live re-run of this script must not leave it behind).
uncap_bdi() {
  local bdi="$1"
  [[ -d "$bdi" ]] || return 0
  echo 0 > "$bdi/strict_limit" 2>/dev/null || true
  echo 100 > "$bdi/max_ratio" 2>/dev/null || true
}

apply_device_policy() {
  local part disk class reason bytes background slots bdi_fs="" bdi_disk=""
  install -d -m 0755 "$(dirname "$STATE_FILE")"
  if ! part="$(var_partition_name)"; then
    echo "class=unknown" > "$STATE_FILE"
    log "cannot resolve the var partition; no device policy applied"
    return 0
  fi
  disk="$(disk_of_partition "$part")"
  read -r class reason <<<"$(classify_disk "$disk")"
  if [[ "$class" != slow ]]; then
    printf 'class=fast\npartition=%s\ndisk=%s\n' "$part" "$disk" > "$STATE_FILE"
    return 0
  fi
  bytes="$(slow_dirty_bytes)"
  background=$(( bytes / 4 ))
  bdi_fs="$(btrfs_bdi_for_partition "$part" || true)"
  bdi_disk="$(readlink -f "$SYS/class/block/$disk/bdi" 2>/dev/null || true)"
  [[ -n "$bdi_fs" ]] && uncap_bdi "$bdi_fs"
  [[ -n "$bdi_disk" ]] && uncap_bdi "$bdi_disk"
  # The *_bytes knobs replace the *_ratio ones (writing one zeroes the other).
  echo "$bytes" > "$PROCSYS/vm/dirty_bytes" || log "cannot set vm.dirty_bytes"
  echo "$background" > "$PROCSYS/vm/dirty_background_bytes" || log "cannot set vm.dirty_background_bytes"
  if [[ -w "$SYS/class/block/$disk/queue/scheduler" ]]; then
    echo bfq > "$SYS/class/block/$disk/queue/scheduler" || log "cannot select bfq on $disk"
  fi
  slots="$(deepen_queue "$SYS/class/block/$disk/queue/nr_requests")"
  printf 'class=slow\nreason=%s\npartition=%s\ndisk=%s\ndirty_bytes=%s\ndirty_background_bytes=%s\nscheduler=bfq\nqueue_slots=%s\n' \
    "$reason" "$part" "$disk" "$bytes" "$background" "$slots" > "$STATE_FILE"
  log "slow var device ($reason): $disk, dirty limits ${bytes}/${background} bytes, bfq, ${slots} queue slots"
}

# Raises a queue below SLOW_QUEUE_SLOTS and prints what the kernel then reports.
# Only after the scheduler is chosen: switching it resets the number.
deepen_queue() {
  local file="$1" now
  now="$(cat "$file" 2>/dev/null || true)"
  if [[ "$now" =~ ^[0-9]+$ ]] && (( now < SLOW_QUEUE_SLOTS )); then
    echo "$SLOW_QUEUE_SLOTS" > "$file" || log "cannot set $SLOW_QUEUE_SLOTS queue slots"
    now="$(cat "$file" 2>/dev/null || true)"
  fi
  echo "${now:-unknown}"
}

# --- 4: /var/tmp ---------------------------------------------------------
# An internal hard disk is slow for the page cache, but writing to it does it no harm.
tmp_belongs_on_disk() {
  [[ -r "$STATE_FILE" ]] && grep -qxE 'class=fast|reason=rotational' "$STATE_FILE"
}

# Empty, in the time it takes to drop a subvolume, whatever was left in it.
renew_disk_tmp() {
  local tmp="$VAR/tmp"
  # Any account may have made subvolumes in it; build tools do.
  if ! btrfs subvolume delete --recursive "$tmp" >/dev/null 2>&1; then
    # A plain folder, or a read-only subvolume around another one. The top of every subvolume has inode 256.
    find "$tmp" -type d -inum 256 -exec btrfs property set -f -ts {} ro false \; >/dev/null 2>&1
    find "$tmp" -mindepth 1 -depth -type d -inum 256 -exec btrfs subvolume delete {} \; >/dev/null 2>&1
    btrfs subvolume delete "$tmp" >/dev/null 2>&1 || rm -rf --one-file-system -- "$tmp" || return 1
  fi
  [[ "$(fstype_of "$VAR")" == "btrfs" ]] && btrfs subvolume create "$tmp" >/dev/null 2>&1 || install -d "$tmp" || return 1
  chmod 1777 "$tmp" && mount -o bind,nosuid,nodev "$tmp" "$tmp"
}

# --- main ----------------------------------------------------------------
if is_persistent; then
  if is_mountpoint "$VAR/cache"; then
    log "cache: $VAR/cache is already a separate mount; leaving it"
  else
    migrate_cache_layout
    heal_cache_nocow
  fi
  heal_journal_nocow
  apply_device_policy
else
  # Live session only: /var is RAM already; this caps the cache and keeps
  # it out of the portable-persist rsync (--one-file-system).
  is_mountpoint "$VAR/cache" || mount -t tmpfs -o mode=0755,nosuid,nodev,size=1536M appmage-cache /var/cache
fi

# A var made by the installer has no /var/tmp directory (the live medium's /var/tmp is
# itself this tmpfs, so no copy brings one): create the mount point first, or the
# mount fails and so does this unit (coexist end-to-end test, 2026-12-17).
if is_mountpoint "$VAR/tmp"; then
  :
elif is_persistent && tmp_belongs_on_disk && renew_disk_tmp; then
  log "tmp: $VAR/tmp is on the disk, emptied"
else
  install -d -m 1777 "$VAR/tmp"
  mount -t tmpfs -o mode=1777,nosuid,nodev,size=256M appmage-vartmp /var/tmp
fi

install -d -m 0755 "$R/etc/systemd/coredump.conf.d"
cat > "$R/etc/systemd/coredump.conf.d/90-appmage-portable-no-coredump.conf" <<'EOF'
# Written by appmage-portable-write-policy.sh, every boot, on every
# install mode. Not committed as static config
# so it stays generated-and-idempotent like the rest of this script; /etc
# here is bind-mounted from the writable /var/lib/appmage/etc, so writing
# it fresh each boot is cheap and correct regardless of root being erofs.
[Coredump]
Storage=none
ProcessSizeMax=0
EOF
