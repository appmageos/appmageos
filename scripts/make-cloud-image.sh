#!/usr/bin/env bash
# make-cloud-image.sh IMAGE OUTDIR --cloud google|azure|raw --sha256 SUM [--size GB] [--ssh-key-from-metadata]
#
# Makes a cloud copy of a published AppMageOS image: the same signed root and start files, unchanged, in the
# file format the cloud takes. Only the copy's own /var differs from the published one:
#   - larger, and marked as installed, so the computer keeps what it writes and offers no installer;
#   - the account of the live system is locked at the first start, as after every installation, so no known
#     password works. No account, password or key is put in;
#   - SSH is off. Only with --ssh-key-from-metadata does the copy read the cloud's metadata at the start and let
#     root in with the key given there (cloud-try-compute-pool.md, 5.6), never with a password.
# The certificates of our Secure Boot keys are written beside the image; both clouds take them with it.
# Needs root (it mounts the copy's /var); meant for a build container or a build machine. The input is never changed.
set -euo pipefail
fail() { echo "make-cloud-image: $*" >&2; exit 1; }
IMAGE=${1:-}; OUT=${2:-}; [[ -n "$OUT" ]] || fail "usage: IMAGE OUTDIR --cloud google|azure|raw --sha256 SUM [--size GB] [--ssh-key-from-metadata]"; shift 2
CLOUD=; SUM=; SIZE=32; SSH=
while [[ $# -gt 0 ]]; do case "$1" in
  --cloud) CLOUD=$2; shift 2;; --sha256) SUM=$2; shift 2;; --size) SIZE=$2; shift 2;; --ssh-key-from-metadata) SSH=1; shift;; *) fail "unknown option $1";; esac; done
[[ "$CLOUD" == google || "$CLOUD" == azure || "$CLOUD" == raw ]] || fail "--cloud is google, azure or raw (a plain disk)"
[[ "$SIZE" =~ ^[0-9]+$ && "$SIZE" -ge 8 ]] || fail "--size is a number of GB, at least 8"
[[ -f "$IMAGE" ]] || fail "no such image: $IMAGE"
[[ "$SUM" =~ ^[0-9a-f]{64}$ ]] || fail "--sha256 is the published SHA-256 of the unpacked image"
[[ "$EUID" -eq 0 ]] || fail "run as root (it mounts the copy's /var)"
for tool in sfdisk losetup btrfs sha256sum python3 tar qemu-img; do command -v "$tool" >/dev/null || fail "$tool is missing"; done

install -d "$OUT"; [[ ! -L "$OUT" && -z "$(find "$OUT" -maxdepth 0 \( -perm /022 -o ! -uid 0 \))" ]] || fail "$OUT must belong to root, and nobody else may write to it"
WORK=$(mktemp -d "$OUT/.work-XXXXXX"); LOOP=
cleanup() {
  for m in var esp; do ! mountpoint -q "$WORK/$m" || umount "$WORK/$m"; done
  [[ -z "$LOOP" ]] || losetup -d "$LOOP"
  rm -rf --one-file-system "$WORK"
}
trap cleanup EXIT

DISK="$WORK/disk.raw"
cp --sparse=always --reflink=auto "$IMAGE" "$DISK"
chmod 0600 "$DISK"   # the published file may be read-only
echo "$SUM  $DISK" | sha256sum --check --quiet || fail "the image is not the published one"   # the copy, which nobody can exchange
truncate -s "${SIZE}G" "$DISK"
# The last partition (/var) takes the new space; its identity and all others stay as published.
last=$(sfdisk --json "$DISK" | python3 -I -c 'import json,sys; p=json.load(sys.stdin)["partitiontable"]["partitions"]; b=max(p,key=lambda x:x["start"]); print(p.index(b)+1, b.get("name",""))')
[[ "$last" =~ ^([0-9]+)\ var$ ]] || fail "the last partition is not var: $last"
number=${BASH_REMATCH[1]}
echo ", +" | sfdisk --quiet --no-reread -N "$number" "$DISK"
LOOP=$(losetup --find --show --partscan "$DISK")
install -d "$WORK/var" "$WORK/esp"
mount -t btrfs "${LOOP}p$number" "$WORK/var"
btrfs filesystem resize max "$WORK/var" >/dev/null

APPMAGE_INSTALL_SOURCE=cloud-image "$(dirname "$0")/../mkosi.extra/usr/lib/appmage/appmage-mark-installed" "$WORK/var"
echo disabled > "$WORK/var/lib/appmage/provisioning/live-account-disabled"

# The machine's own part of /etc. appmage-etc-sync keeps files it does not know and fills in the rest at the first start.
ETC="$WORK/var/lib/appmage/etc"
put() { install -D -m 0644 /dev/stdin "$ETC/$1"; }   # path under /etc, content on standard input

# Most cloud computers have no graphics device. The login screen would wait ten seconds for one, end, and start again for
# ever. A condition, not a masked unit: boot-complete.target requires greetd, and a start must still count as good.
put systemd/system/greetd.service.d/10-cloud-screen.conf <<'UNIT'
[Unit]
ConditionPathExistsGlob=/dev/dri/card*
UNIT

if [[ -n "$SSH" ]]; then
  put systemd/system/appmage-cloud-metadata.service <<'UNIT'
# systemd's own systemd-imds-import.service wants the network before sysinit.target. Here the network starts after
# that, so systemd would drop it because of the loop. This does the same import once the network is there.
[Unit]
Description=Read this computer's settings from the cloud's metadata
Wants=systemd-imdsd.socket network-online.target
After=systemd-imdsd.socket network-online.target
StartLimitIntervalSec=0

[Service]
Type=oneshot
RemainAfterExit=yes
# network-online.target does not wait here (its wait service is masked, so that a computer without a cable starts fast).
ExecStartPre=-/usr/lib/systemd/systemd-networkd-wait-online --any --timeout=120
TimeoutStartSec=5min
ExecStart=/usr/lib/systemd/systemd-imds --import
SuccessExitStatus=NOTCONFIGURED
ExecStartPost=/usr/bin/sh -c 'key=/run/credstore/ssh.authorized_keys.root; [ ! -s "$$key" ] || { install -D -m 0600 "$$key" /run/appmage-cloud/authorized_keys && systemctl start --no-block sshd.service; }'
Restart=on-failure
RestartSec=5s
UNIT
  # Enabled, because the firewall opens the port for an enabled SSH only; without a key it can't start.
  put systemd/system/sshd.service.d/10-cloud-key.conf <<'UNIT'
[Unit]
ConditionPathExists=/run/appmage-cloud/authorized_keys
UNIT
  put ssh/sshd_config.d/10-cloud-key.conf <<'CONF'
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
Match User root
    AuthorizedKeysFile /run/appmage-cloud/authorized_keys
CONF
  install -d -m 0755 "$ETC/systemd/system/multi-user.target.wants"
  ln -s ../appmage-cloud-metadata.service "$ETC/systemd/system/multi-user.target.wants/appmage-cloud-metadata.service"
  ln -s /usr/lib/systemd/system/sshd.service "$ETC/systemd/system/multi-user.target.wants/sshd.service"
fi

# The certificates inside our signed Secure Boot variables (loader/keys on the start partition), as DER files.
esp=$(sfdisk --json "$DISK" | python3 -I -c 'import json,sys; p=json.load(sys.stdin)["partitiontable"]["partitions"]; print([i+1 for i,x in enumerate(p) if x.get("name")=="esp"][0])')
mount -o ro "${LOOP}p$esp" "$WORK/esp"
install -d "$OUT/secure-boot"
python3 -I - "$WORK/esp/loader/keys/AppMageOS" "$OUT/secure-boot" <<'PY'
import pathlib, struct, sys
X509 = bytes.fromhex("a159c0a5e494a74a87b5ab155c2bf072")
source, target = map(pathlib.Path, sys.argv[1:])
for name in ("PK", "KEK", "db"):
    data = (source / f"{name}.auth").read_bytes()
    at = 16 + struct.unpack_from("<I", data, 16)[0]   # time stamp, then the signature that authorises the change
    found = 0
    while at < len(data):
        size, header, entry = struct.unpack_from("<III", data, at + 16)
        if size < 28 or entry < 16 or at + size > len(data):
            sys.exit(f"{name}.auth is damaged")
        if data[at:at + 16] == X509:
            for start in range(at + 28 + header, at + size, entry):
                found += 1
                (target / f"{name}{'' if found == 1 else '-' + str(found)}.der").write_bytes(data[start + 16:start + entry])
        at += size
    if not found:
        sys.exit(f"{name}.auth holds no certificate")
PY
umount "$WORK/esp"; sync -f "$WORK/var"; umount "$WORK/var"; losetup -d "$LOOP"; LOOP=
sfdisk --verify --quiet "$DISK" || fail "the partition table of the copy is not valid"

case "$CLOUD" in
  google) RESULT="$OUT/appmageos-google.tar.gz"; tar --format=oldgnu -C "$WORK" -Sczf "$RESULT" disk.raw;;   # the name disk.raw and this tar format are the cloud's rule
  azure) RESULT="$OUT/appmageos-azure.vhd"; qemu-img convert -f raw -O vpc -o subformat=fixed,force_size=on "$DISK" "$RESULT";;
  raw) RESULT="$OUT/appmageos-cloud.raw"; mv "$DISK" "$RESULT";;
esac
(cd "$OUT" && sha256sum "$(basename "$RESULT")" secure-boot/*.der > SHA256SUMS)
echo "make-cloud-image: $RESULT (${SIZE} GB disk, $(du -h "$RESULT" | cut -f1) on this one)"
