#!/usr/bin/env bash
set -euo pipefail

if [[ "$(id -u)" != 0 ]]; then
  echo "Run this test as root inside the AppMageOS development VM." >&2
  exit 1
fi

grep -qw 'appmage.mode=development' /proc/cmdline || {
  echo "Refusing to alter /var outside a development image." >&2
  exit 1
}

original_fstype="$(findmnt -n -o FSTYPE /var)"
[[ "$original_fstype" != tmpfs ]] || {
  echo "A tmpfs /var test is already active; reboot the disposable VM first." >&2
  exit 1
}

test_root=/run/appmage/live-var-dev-test
backing="$test_root/backing"
report="$test_root/report.txt"
installer_was_active=false
systemctl is-active --quiet appmage-installerd.service && installer_was_active=true
mkdir -p "$backing"
mount --bind /var "$backing"

restore() {
  set +e
  systemctl stop appmage-installerd.service >/dev/null 2>&1
  umount /var >/dev/null 2>&1
  umount "$backing" >/dev/null 2>&1
  if [[ "$installer_was_active" == true ]]; then
    systemctl start appmage-installerd.service >/dev/null 2>&1
  fi
}
trap restore EXIT

# Start with a genuinely empty tmpfs. Copying the mature development /var would
# hide missing tmpfiles and boot-preparation contracts in the live image.
memory_kib="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)"
test_bytes=$((memory_kib * 1024 / 4))
(( test_bytes >= 384 * 1024 * 1024 )) || test_bytes=$((384 * 1024 * 1024))
mount -t tmpfs -o "mode=0755,size=${test_bytes},nosuid,nodev" appmage-live-var-test /var
systemd-tmpfiles --create --remove --boot
/usr/lib/appmage/prepare-persistent-storage
systemctl restart dbus.service
systemctl reset-failed appmage-installerd.service

set +e
systemctl start appmage-installerd.service
service_result=$?
set -e
{
  echo "original-var-fstype=$original_fstype"
  echo "test-var-fstype=$(findmnt -n -o FSTYPE -T /var | tail -n1)"
  echo "installer-start-result=$service_result"
  systemctl status appmage-installerd.service --no-pager -l || true
  journalctl -u appmage-installerd.service -b --no-pager -n 100 || true
} | tee "$report"

[[ "$service_result" == 0 ]] && systemctl is-active --quiet appmage-installerd.service
