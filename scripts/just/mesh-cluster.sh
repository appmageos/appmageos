#!/usr/bin/env bash
# TASK-832 P2-AC8: a local staging control plane for the §13.5 failure checks — a
# 3-member MongoDB replica set and a 3-node NATS JetStream cluster. Throwaway containers,
# data in host tmpfs (/dev/shm/meshp2, bind-mounted: no Docker volumes, and a killed node
# restarts with its data like a real crash), loopback-only ports on the host network, so a
# test can kill or pause one node like a real failure. Nothing listens beyond 127.0.0.1.
# Usage: just mesh-cluster up|down|status|kill <name>|start <name>|pause <name>|unpause <name>
#   Mongo: 127.0.0.1:27101-27103 (replica set rs0); NATS clients 127.0.0.1:14231-14233.
#   Names: meshp2-mongo-1..3, meshp2-nats-1..3.
# The URLs to give tests: see `just mesh-cluster status`.
set -euo pipefail
MONGO_IMAGE="${MESH_TEST_MONGO_IMAGE:-docker.io/library/mongo:8.0}"
NATS_IMAGE="${MESH_TEST_NATS_IMAGE:-docker.io/library/nats:2.15.2-alpine}"
DATA=/dev/shm/meshp2
MONGO_URL="mongodb://127.0.0.1:27101,127.0.0.1:27102,127.0.0.1:27103/?replicaSet=rs0"
NATS_URL="nats://127.0.0.1:14231,nats://127.0.0.1:14232,nats://127.0.0.1:14233"

mongo_run() { # n
  local n="$1"
  # Not --rm: a crashed member keeps its log for `docker logs` (down and start remove it).
  # GLIBC_TUNABLES: mongod 8's tcmalloc and glibc both want rseq; on this kernel the members
  # segfaulted (exit 139) within minutes until glibc gave rseq up.
  docker rm -f "meshp2-mongo-$n" >/dev/null 2>&1 || true
  mkdir -p "$DATA/mongo-$n"
  docker run -d --name "meshp2-mongo-$n" --network host -u "$(id -u):$(id -g)" -e GLIBC_TUNABLES=glibc.pthread.rseq=0 \
    -v "$DATA/mongo-$n:/data/db" --tmpfs /data/configdb:size=16m \
    "$MONGO_IMAGE" mongod --replSet rs0 --bind_ip 127.0.0.1 --port "2710$n" --quiet --wiredTigerCacheSizeGB 0.25 >/dev/null
}
nats_run() { # n
  local n="$1" routes=()
  for m in 1 2 3; do [[ "$m" == "$n" ]] || routes+=("nats://127.0.0.1:1624$m"); done
  docker rm -f "meshp2-nats-$n" >/dev/null 2>&1 || true
  mkdir -p "$DATA/nats-$n"
  docker run -d --name "meshp2-nats-$n" --network host -u "$(id -u):$(id -g)" -v "$DATA/nats-$n:/data" \
    "$NATS_IMAGE" -js -sd /data -n "nats-$n" -a 127.0.0.1 -p "1423$n" -m "1822$n" \
    --cluster_name meshp2 --cluster "nats://127.0.0.1:1624$n" --routes "$(IFS=,; echo "${routes[*]}")" >/dev/null
}
# NATS /healthz answers 200 once JetStream is current on that node (meta and streams).
nats_healthy() { for _ in $(seq 1 300); do curl -fs -o /dev/null "http://127.0.0.1:1822$1/healthz" && return 0; sleep 0.2; done; echo "mesh-cluster: nats-$1 not healthy" >&2; return 1; }
wait_port() { for _ in $(seq 1 150); do (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0; sleep 0.2; done; echo "mesh-cluster: port $1 never opened" >&2; return 1; }

case "${1:-}" in
  up)
    for n in 1 2 3; do docker rm -f "meshp2-mongo-$n" "meshp2-nats-$n" >/dev/null 2>&1 || true; done
    rm -rf "$DATA"
    for n in 1 2 3; do mongo_run "$n"; nats_run "$n"; done
    for n in 1 2 3; do wait_port "2710$n"; wait_port "1423$n"; done
    docker exec meshp2-mongo-1 mongosh --quiet --port 27101 --eval '
      rs.initiate({ _id: "rs0", members: [1, 2, 3].map(i => ({ _id: i, host: "127.0.0.1:2710" + i })) });
      for (let i = 0; i < 120 && !db.hello().isWritablePrimary; i++) sleep(250);
      print("primary: " + db.hello().primary);'
    for n in 1 2 3; do nats_healthy "$n"; done
    echo "MESH_TEST_CLUSTER_MONGO_URL='$MONGO_URL'"
    echo "MESH_TEST_CLUSTER_NATS_URL='$NATS_URL'"
    ;;
  down) for n in 1 2 3; do docker rm -f "meshp2-mongo-$n" "meshp2-nats-$n" >/dev/null 2>&1 || true; done; rm -rf "$DATA" ;;
  status)
    docker ps --format '{{.Names}} {{.Status}}' | grep -E '^meshp2-(mongo|nats)-' || echo "mesh-cluster: down"
    echo "MESH_TEST_CLUSTER_MONGO_URL='$MONGO_URL'"
    echo "MESH_TEST_CLUSTER_NATS_URL='$NATS_URL'"
    ;;
  kill) docker kill "$2" >/dev/null ;;
  start) # a killed node comes back with its data (docker start), like a crashed process restarting
    n="${2##*-}"
    case "$2" in meshp2-mongo-*) p="2710$n" ;; meshp2-nats-*) p="1423$n" ;; *) exit 2 ;; esac
    if docker inspect "$2" >/dev/null 2>&1; then docker start "$2" >/dev/null
    elif [[ "$2" == meshp2-mongo-* ]]; then mongo_run "$n"; else nats_run "$n"; fi
    wait_port "$p"
    if [[ "$2" == meshp2-nats-* ]]; then nats_healthy "$n"; fi ;;
  pause) docker pause "$2" >/dev/null ;;
  unpause) docker unpause "$2" >/dev/null ;;
  *) sed -n 2,9p "$0" >&2; exit 2 ;;
esac
