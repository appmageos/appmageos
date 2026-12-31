#!/usr/bin/env bash
# Runs only on the labelled builder. Never echo credentials or metadata.
set -euo pipefail
umask 077
meta=http://metadata.google.internal/computeMetadata/v1/instance
header='Metadata-Flavor: Google'
report() {
  curl -fsS --max-time 10 -X PUT -H "$header" --data "$job:$1" "$meta/guest-attributes/appmage/state" >/dev/null
}
upload() {
  curl -fsS -H "$header" "$meta/attributes/${2:-upload}" |
    python3 -c 'import sys,json,re; u=sys.stdin.read().strip(); assert re.match(r"https://([a-z0-9][a-z0-9._-]*\.)?storage\.googleapis\.com/", u);sys.stdout.write("url = "+json.dumps(u)+"\n")' |
    curl -fsS --max-time 1800 --config - --upload-file "$1" --output /dev/null
}
# Reads an object through the signed address in the given metadata entry.
fetch() {
  curl -fsS -H "$header" "$meta/attributes/$1" |
    python3 -c 'import sys,json,re; u=sys.stdin.read().strip(); assert re.match(r"https://([a-z0-9][a-z0-9._-]*\.)?storage\.googleapis\.com/", u);sys.stdout.write("url = "+json.dumps(u)+"\n")' |
    curl -fsS --config -
}
logfile=/run/webkit-$job.log
exec >>"$logfile" 2>&1
finish() {
  rc=$?
  trap - EXIT
  set +e
  if [[ -n ${heartbeat:-} ]]; then kill "$heartbeat"; fi
  if [[ -n ${build_network:-} ]]; then docker network rm "$build_network" || rc=1; fi
  sed -E 's@https?://[^[:space:]]+@[URL]@g; /[Aa]uthorization:|upload_id=|[Bb]earer /d' "$logfile" > "$logfile.safe"
  upload "$logfile.safe" log-upload || rc=1
  if ((rc)); then report "failed-$stage"; else report "$outcome"; fi
  sync
  systemctl poweroff
}
stage=setup
trap finish EXIT
report setup
parent=$$
(
  while kill -0 "$parent" 2>/dev/null; do
    curl -fsS --max-time 10 -X PUT -H "$header" --data "$job:$(date +%s)" "$meta/guest-attributes/appmage/heartbeat" >/dev/null || true
    sleep 45
  done
) &
heartbeat=$!
if [[ $mode == inspect-root ]]; then
  stage=inspection
  df -BM / /var/lib/docker
  du -x -BM --max-depth=1 / | sort -nr || echo "Root inventory incomplete"
  du -x -BM --max-depth=1 /var /var/lib /var/lib/docker | sort -nr | head -40 || true
  docker system df
  docker image ls --all --no-trunc --format '{{.ID}} {{.Repository}}:{{.Tag}} {{.Size}}'
  docker ps -a --no-trunc --format '{{.ID}} {{.Image}} {{.Status}}'
  outcome=done-inspection
  exit 0
fi
if [[ $mode == clean-root ]]; then
  stage=cleanup
  test -b /dev/disk/by-id/google-webkit-data
  mounts=$(lsblk -nro MOUNTPOINTS /dev/disk/by-id/google-webkit-data | tr -d '[:space:]')
  test -z "$mounts"
  # CLEANUP_PAYLOAD
  docker system df
  df -BM /
  outcome=done-cleanup
  exit 0
fi
export DEBIAN_FRONTEND=noninteractive
apt-get -q -o Acquire::Retries=3 update
apt-get -qy install docker.io curl zstd python3
device=/dev/disk/by-id/google-webkit-data
test -b "$device"
if ! blkid "$device"; then
  test "$fresh" = yes
  mkfs.ext4 -m 0 "$device"
fi
mkdir -p /mnt/webkit
e2fsck -p "$device" || (( $? == 1 ))
mount "$device" /mnt/webkit
# A data disk enlarged between runs keeps its cache; grow the filesystem to it.
resize2fs "$device"
cd /mnt/webkit
if [[ $mode == wind-up ]]; then
  stage=archive
  report archive
  # Only the complete result of the build that the controller has checked is worth keeping.
  test -d build && test ! -L build && test -f tree-ready || exit 1
  [[ $(cat tree-built) == "$build" ]]
  # Left by a run that was cut off.
  rm -f cache.tar.zst
  tree=$(du -sb build | cut -f1)
  available=$(df -B1 --output=avail . | tail -1 | tr -d ' ')
  required=$((tree + tree/20 + 1073741824))
  echo "archive tree=$tree available=$available required=$required"
  (( tree > 0 && available >= required ))
  tar -I 'zstd -T0 -3' -cf cache.tar.zst build
  zstd -t cache.tar.zst
  digest=$(sha256sum cache.tar.zst | cut -d' ' -f1)
  upload cache.tar.zst
  # The disks are deleted on the strength of this: read the uploaded cache back and compare it.
  stage=readback
  report readback
  saved=$(fetch verify | sha256sum | cut -d' ' -f1)
  [[ $saved == "$digest" ]]
  outcome="archived-$digest-$(md5sum cache.tar.zst | cut -d' ' -f1)"
  exit 0
fi
# From here on the disk holds no finished build until this one is done.
rm -f tree-built
if [[ ! -f tree-ready ]]; then
  # A new disk, or a restore that was cut off.
  stage=restore
  report restore
  entry=restore
  restored=
  for sha in $restore_shas; do
    rm -rf build cache.tar.zst
    if fetch "$entry" > cache.tar.zst && echo "$sha  cache.tar.zst" | sha256sum -c - && tar --zstd -xf cache.tar.zst; then
      restored=$sha
      break
    fi
    echo "Cache $sha could not be restored"
    entry=restore-previous
  done
  [[ -n $restored && -d build ]]
  rm cache.tar.zst
  sync
  echo "$restored" > tree-ready
fi
stage=space
require_space() {
  local available
  available=$(df -BM --output=avail "$1" | tail -1 | tr -d ' M')
  if [[ ! $available =~ ^[0-9]+$ ]] || ((available < $2)); then
    echo "Insufficient space on $1 (available: $available MiB, need $2 MiB)" >&2
    return 1
  fi
}
require_space / 512
require_space /mnt/webkit 65536
# Debian 12 Docker 20.10 stores build layers (including pacman) under its root.
systemctl stop docker.service docker.socket
install -d -m 0700 /mnt/webkit/docker
mount --bind /mnt/webkit/docker /var/lib/docker
systemctl start docker
# The containers get names resolved, but not the metadata, which holds the upload addresses.
iptables -I DOCKER-USER -d 169.254.169.254 -p tcp ! --dport 53 -j DROP
test "$(docker info --format '{{.DockerRootDir}}')" = /var/lib/docker
test "$(stat -c %d /var/lib/docker)" = "$(stat -c %d /mnt/webkit)"
stage=image
report image
mkdir -p /var/tmp/recipe
cd /var/tmp/recipe
printf '%s' "$recipe" | base64 -d | tar -xzf -
chmod 644 00[0-9][0-9]-*.patch librice.PKGBUILD libsoup3.PKGBUILD PKGBUILD webkit-container.sh Dockerfile
# Same digest on Google's mirror only when the base pull fails.
base=$(awk 'NR==1{print $2}' Dockerfile)
if ! docker image inspect "$base" >/dev/null && ! docker pull "$base"; then
  base=${base/docker.io/mirror.gcr.io}
  docker pull "$base" || { sleep 10; docker pull "$base"; }
  sed -i 's|^FROM docker.io/library/archlinux@|FROM mirror.gcr.io/library/archlinux@|' Dockerfile
fi
build_network=$(docker network create --driver bridge --ipv6 --subnet fd16:746:1::/64 "webkit-$job")
docker run --rm --network "$build_network" "$base" timeout 5 bash -ec '
  systemd-socket-activate -l "[::1]:18081" /usr/bin/true &
  listener=$!
  for attempt in {1..30}; do
    kill -0 "$listener" || exit 1
    if : 2>/dev/null >/dev/tcp/::1/18081; then wait "$listener"; exit 0; fi
    sleep 0.1
  done
  exit 1'
docker build --target dependencies --network "$build_network" -t webkit-builder .
docker network rm "$build_network"
unset build_network
cp PKGBUILD /mnt/webkit/build/
chown 1000:1000 /mnt/webkit/build /mnt/webkit/build/PKGBUILD
cd /mnt/webkit
stage=check
# The last run was cut off: nothing it wrote in its last two minutes, and no empty file, counts as finished. Ninja makes them again.
tree=build/candidate-2.54.5/src/build
if [[ -d $tree ]]; then
  made=( -type f '(' -name '*.o' -o -name '*.pch' -o -name '*.a' -o -name '*.so*' ')' )
  newest=$(find "$tree" "${made[@]}" -printf '%T@\n' | sort -n | tail -1 | cut -d. -f1)
  echo "build folder: newest result $(date -d "@$newest"), $(find "$tree" "${made[@]}" | wc -l) results"
  echo "removed as possibly cut off: $(find "$tree" "${made[@]}" -newermt "@$((newest - 120))" -print -delete | wc -l)"
  echo "removed as empty: $(find "$tree" "${made[@]}" -size 0 -print -delete | wc -l)"
  echo "empty dependency files: $(find "$tree" -name '*.d' -size 0 -print -delete | wc -l)"
  head -1 "$tree/.ninja_log"; tail -1 "$tree/.ninja_log" | cut -c1-200
fi
stage=compile
report compile
(
  peak=0
  while true; do
    used=$(df -B1 --output=used . | tail -1)
    if ((used > peak)); then peak=$used; echo "$peak" > peak; fi
    sleep 20
  done
) &
sampler=$!
docker run --rm --name webkit-compile -v "$PWD/build:/build" webkit-builder
kill "$sampler" || true
stage=upload
report upload
tar -C build -cf result.tar libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst appmage-librice-0.4.3-3-x86_64.pkg.tar.zst webkitgtk-6.0-2.54.5-1.4-x86_64.pkg.tar.zst CMakeCache.txt PKGBUILD SHA256SUMS
digest=$(sha256sum result.tar | cut -d' ' -f1)
upload result.tar
sync
echo "$job" > tree-built
outcome="done-$digest-$(cat peak)"
