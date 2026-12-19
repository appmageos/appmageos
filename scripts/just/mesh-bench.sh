#!/usr/bin/env bash
# mesh-bench.sh -- `just mesh-bench`: the mesh performance contract
# (appmage-mesh-network.md §10) measured between named dev instances.
#
# Usage: just mesh-bench [--pairs a:b,c:d] [--backend baseline|appmage] [--runs N]
#                        [--seconds S] [--ping-count N] [--idle-seconds S]
#                        [--quick] [--force-relay] [--out DIR]
#
#   --pairs        instance pairs, default default:remote,laptop:remote,laptop:default
#   --backend      mesh under test: baseline (the old VPN, the Phase 0
#                  baseline) or appmage (appmage-meshd; its status socket read
#                  through the guest agent's meshd-status, same fields).
#                  --force-relay is baseline-only for now. The baseline VPN's
#                  command and force-relay variable come from the git-ignored
#                  .runtime/mesh-bench/baseline.env (MESH_BASELINE_DAEMON,
#                  MESH_BASELINE_FORCE_ENV); its name is never written here
#   --runs         PF3 repetitions per stream count (median), default 5
#   --seconds      PF3 seconds per run, default 30
#   --ping-count   PF4 samples, default 200 (0.2 s apart)
#   --idle-seconds PF9-style idle sample of the mesh daemon, default 30
#   --quick        1 run x 5 s, 50 pings, 10 s idle (smoke test; keeps a hardware instance light)
#   --force-relay  PF5/PF6: the baseline VPN's forced relay on every instance in --pairs
#                  (runtime drop-in setting its force-relay variable + restart), the
#                  same measurements over the relayed path, then the drop-in is
#                  removed and the daemon restarted and checked, on every exit path.
#                  Needs a service-restart reservation on each instance.
#   --out          results directory, default .runtime/mesh-bench/
#
# What it measures per pair (A -> B), non-disruptively:
#   PF2  path type for the pair (direct/relayed, ICE candidate types)
#   PF3  TCP throughput -P1 and -P4 over the mesh, plus underlay if B's
#        underlay address is reachable from A (not true behind SLIRP NAT)
#   PF4  ICMP ping p50/p95/p99 over the mesh and over the underlay, and a
#        UDP echo RTT over the mesh
#   PF9/PF10  mesh daemon CPU and RSS on A and B, idle and during PF3
# Recorded as "notRun" with the reservation they need (never attempted
# here): PF5/PF6 (force-relay needs a mesh service restart), PF7 (needs a
# fresh enrolment), PF11 (needs an underlay toggle).
#
# Guest side is scripts/just/mesh-bench-agent.py (python3 stdlib, since the
# image has no iperf3), copied to /tmp on each instance and removed after.
# Everything goes through scripts/just/run.sh and write.sh (AGENTS.md §7).
# Hold a `test` reservation on every instance in --pairs before running (the
# instance reservation, when the coordination folder exists); this script does not reserve.
# No -e: a failed guest call becomes a recorded error for that measurement,
# never an abort that leaves a server or staged file behind.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUN="${MESH_BENCH_RUN:-$ROOT_DIR/scripts/just/run.sh}"     # overridable for tests only
WRITE="${MESH_BENCH_WRITE:-$ROOT_DIR/scripts/just/write.sh}"
RELAY_WAIT_S="${MESH_BENCH_RELAY_WAIT_S:-180}"
AGENT_SRC="$ROOT_DIR/scripts/just/mesh-bench-agent.py"
AGENT=/tmp/mesh-bench-agent.py
PORT=5201

PAIRS="${MESH_BENCH_PAIRS:-default:remote,laptop:remote,laptop:default}"
BACKEND="baseline"
RUNS=5 SECONDS_PER_RUN=30 PING_COUNT=200 IDLE_SECONDS=30
OUT_DIR="$ROOT_DIR/.runtime/mesh-bench"
FORCE_RELAY=0

usage() { sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --pairs) PAIRS="$2"; shift 2 ;;
    --backend) BACKEND="$2"; shift 2 ;;
    --runs) RUNS="$2"; shift 2 ;;
    --seconds) SECONDS_PER_RUN="$2"; shift 2 ;;
    --ping-count) PING_COUNT="$2"; shift 2 ;;
    --idle-seconds) IDLE_SECONDS="$2"; shift 2 ;;
    --quick) RUNS=1 SECONDS_PER_RUN=5 PING_COUNT=50 IDLE_SECONDS=10; shift ;;
    --force-relay) FORCE_RELAY=1; shift ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "mesh-bench: unknown argument $1" >&2; usage 2 ;;
  esac
done
case "$BACKEND" in
  baseline)
    [[ -z "${MESH_BASELINE_DAEMON:-}" && -f "$ROOT_DIR/.runtime/mesh-bench/baseline.env" ]] && . "$ROOT_DIR/.runtime/mesh-bench/baseline.env"
    [[ -n "${MESH_BASELINE_DAEMON:-}" ]] || { echo "mesh-bench: set MESH_BASELINE_DAEMON (the baseline VPN's command) in .runtime/mesh-bench/baseline.env" >&2; exit 2; }
    DAEMON="$MESH_BASELINE_DAEMON" ;;
  appmage) DAEMON=appmage-meshd ;;
  *) echo "mesh-bench: unknown backend '$BACKEND' (baseline, appmage)" >&2; exit 2 ;;
esac
[[ "$BACKEND" == baseline || "$FORCE_RELAY" != 1 ]] || { echo "mesh-bench: --force-relay is baseline-only for now" >&2; exit 2; }
[[ "$FORCE_RELAY" != 1 || -n "${MESH_BASELINE_FORCE_ENV:-}" ]] || { echo "mesh-bench: set MESH_BASELINE_FORCE_ENV in .runtime/mesh-bench/baseline.env" >&2; exit 2; }
for n in RUNS SECONDS_PER_RUN PING_COUNT IDLE_SECONDS; do
  [[ "${!n}" =~ ^[0-9]+$ ]] || { echo "mesh-bench: $n must be an integer" >&2; exit 2; }
done

log() { printf '[mesh-bench] %s\n' "$*" >&2; }
# Guest calls take only plain words (no quotes or metacharacters), so nothing
# can be re-interpreted by a shell on either side.
grun() { local inst="$1"; shift; timeout "${GRUN_TIMEOUT:-120}" "$RUN" --instance "$inst" -- "$@"; }
# Last JSON object line of a guest call (transport banners are dropped).
jline() { grep -E '^\{' | tail -1; }

declare -A STAGED=()
stage_agent() {
  local inst="$1"
  [[ -n "${STAGED[$inst]:-}" ]] && return 0
  "$WRITE" --instance "$inst" "$AGENT" "$AGENT_SRC" >/dev/null
  STAGED[$inst]=1
}
SERVERS=()   # "instance pid"
FORCED=()    # instances with the forced-relay drop-in on
declare -A RESTORED=()
# Remove the drop-in and restart the baseline daemon on every forced instance, then check it is back:
# active, no drop-in, no force-relay variable in the running daemon. Records RESTORED[inst].
restore_relay() {
  local inst st i
  for inst in "${FORCED[@]}"; do
    log "force-relay: off on $inst"
    GRUN_TIMEOUT=150 grun "$inst" python3 "$AGENT" force-relay-off --daemon "$DAEMON" --force-env "$MESH_BASELINE_FORCE_ENV" >/dev/null 2>&1 || true
    RESTORED[$inst]=false
    for ((i = 0; i < 30; i++)); do
      st="$(GRUN_TIMEOUT=30 grun "$inst" python3 "$AGENT" force-relay-state --daemon "$DAEMON" --force-env "$MESH_BASELINE_FORCE_ENV" | jline || true)"
      if [[ "$(jq -r 'select(.ok) | (.active and (.dropIn | not) and (.envForceRelay | not))' <<<"${st:-null}" 2>/dev/null)" == true ]]; then
        RESTORED[$inst]=true; break
      fi
      sleep 2
    done
    [[ "${RESTORED[$inst]}" == true ]] || log "force-relay: $inst NOT confirmed back to normal: ${st:-no answer}"
  done
  FORCED=()
}
cleanup() {
  local s
  restore_relay
  for s in "${SERVERS[@]}"; do
    set -- $s
    GRUN_TIMEOUT=30 grun "$1" python3 "$AGENT" stop --pid "$2" >/dev/null 2>&1 || true
  done
  for inst in "${!STAGED[@]}"; do
    GRUN_TIMEOUT=30 grun "$inst" rm -f "$AGENT" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT

mesh_status() {
  if [[ "$BACKEND" == appmage ]]; then stage_agent "$1"; grun "$1" python3 "$AGENT" meshd-status 2>/dev/null | jline
  else stage_agent "$1"; grun "$1" python3 "$AGENT" baseline-status --daemon "$DAEMON" 2>/dev/null | jline; fi
}
# The underlay IPv4 on B's default-route interface.
underlay_ip() { grun "$1" ip -4 -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1; }

tcp_series() { # A host streams -> JSON {runs:[...], medianMbps}
  local a="$1" host="$2" streams="$3" i vals=() line
  for ((i = 0; i < RUNS; i++)); do
    line="$(GRUN_TIMEOUT=$((SECONDS_PER_RUN * 3 + 120)) grun "$a" python3 "$AGENT" tcp --host "$host" --port "$PORT" --seconds "$SECONDS_PER_RUN" --streams "$streams" | jline || true)"
    [[ -n "$line" ]] || line='{"ok":false,"error":"no output"}'
    vals+=("$line")
  done
  printf '%s\n' "${vals[@]}" | jq -s '{runs: ., medianMbps: (map(select(.ok) | .mbps) | sort | if length == 0 then null else .[(length / 2 | floor)] end)}'
}

proc_bg() { # inst seconds -> starts a daemon CPU sample in the background; sets PROC_FILE/PROC_PID
  PROC_FILE="$(mktemp)"
  ( GRUN_TIMEOUT=$(( $2 + 60 )) grun "$1" python3 "$AGENT" proc --name "$DAEMON" --seconds "$2" | jline >"$PROC_FILE" || true ) &
  PROC_PID=$!
}
proc_read() { local v; v="$(cat "$1")"; rm -f "$1"; printf '%s' "${v:-null}"; }

bench_pair() {
  local a="$1" b="$2" sa sb b_ip a_peer underlay
  log "pair $a -> $b: status"
  sa="$(mesh_status "$a")"; sb="$(mesh_status "$b")"
  if [[ "$FORCE_RELAY" == 1 ]]; then
    # Both daemons were just restarted: until they are back, B has no mesh IP yet and A no
    # peer for it. Re-read both until A sees B relayed (or the wait runs out).
    local waited=0 bip
    while (( waited < RELAY_WAIT_S )); do
      bip="$(jq -r '(.meshIp // "") | split("/")[0]' <<<"${sb:-null}" 2>/dev/null)"
      if [[ -n "$bip" ]] && jq -e --arg ip "$bip" '[.peers.details[] | select(.meshIp == $ip and .status == "Connected" and .connectionType != "P2P")] | length > 0' <<<"${sa:-null}" >/dev/null 2>&1; then
        break
      fi
      sleep 3; waited=$((waited + 3))
      sa="$(mesh_status "$a")"; sb="$(mesh_status "$b")"
    done
  fi
  [[ -n "$sa" && -n "$sb" ]] || { jq -n --arg a "$a" --arg b "$b" '{a:$a,b:$b,result:"error",reason:"mesh status unavailable"}'; return; }
  b_ip="$(jq -r '.meshIp | split("/")[0]' <<<"$sb")"
  a_peer="$(jq -c --arg ip "$b_ip" '[.peers.details[] | select(.meshIp == $ip)][0] // null' <<<"$sa")"
  local base
  base="$(jq -n --arg backend "$BACKEND" --arg a "$a" --arg b "$b" --arg bip "$b_ip" --argjson sa "$sa" --argjson sb "$sb" --argjson peer "$a_peer" '{
      a: $a, b: $b, backend: $backend,
      versions: {a: $sa.daemonVersion, b: $sb.daemonVersion},
      meshIp: {a: ($sa.meshIp | split("/")[0]), b: $bip},
      peersInMap: {a: $sa.peers.total, aConnected: $sa.peers.connected, b: $sb.peers.total, bConnected: $sb.peers.connected},
      pf2: (if $peer == null then {path: "none", reason: "B is not in A'"'"'s peer map (different account/policy)"}
            else {path: (if $peer.status != "Connected" then "down" elif $peer.connectionType == "P2P" then "direct" else "relayed" end),
                  status: $peer.status, connectionType: $peer.connectionType, iceCandidateType: $peer.iceCandidateType,
                  relayed: ($peer.relayAddress != ""), latencyMsReported: ($peer.latency / 1e6 | . * 100 | round / 100)} end)
    }')"
  if [[ "$FORCE_RELAY" == 1 ]]; then
    # The baseline re-establishes the peer after the restart; wait for the relayed connection.
    local waited=0
    while [[ "$(jq -r '.pf2.path' <<<"$base")" != "relayed" && $waited -lt $RELAY_WAIT_S ]]; do
      sleep 3; waited=$((waited + 3))
      sa="$(mesh_status "$a")"
      [[ -n "$sa" ]] || continue
      a_peer="$(jq -c --arg ip "$b_ip" '[.peers.details[] | select(.meshIp == $ip)][0] // null' <<<"$sa")"
      base="$(jq --argjson peer "$a_peer" 'if $peer == null then . else .pf2 = {path: (if $peer.status != "Connected" then "down" elif $peer.connectionType == "P2P" then "direct" else "relayed" end),
                  status: $peer.status, connectionType: $peer.connectionType, iceCandidateType: $peer.iceCandidateType,
                  relayed: ($peer.relayAddress != ""), latencyMsReported: ($peer.latency / 1e6 | . * 100 | round / 100)} end' <<<"$base")"
    done
    if [[ "$(jq -r '.pf2.path' <<<"$base")" != "relayed" ]]; then
      log "pair $a -> $b: forced relay requested but the path is $(jq -r '.pf2.path' <<<"$base") after ${RELAY_WAIT_S}s"
      jq --arg w "$RELAY_WAIT_S" '. + {result: "error", reason: ("forced relay on, but the path is not relayed after " + $w + " s: " + .pf2.path)}' <<<"$base"; return
    fi
  fi
  if [[ "$(jq -r '.pf2.path' <<<"$base")" != "direct" && "$(jq -r '.pf2.path' <<<"$base")" != "relayed" ]]; then
    log "pair $a -> $b: no mesh path ($(jq -r '.pf2.path' <<<"$base")); skipping traffic tests"
    jq '. + {result: "no-path"}' <<<"$base"; return
  fi

  stage_agent "$a"; stage_agent "$b"
  underlay="$(underlay_ip "$b")"
  # Behind NAT both ends can hold the same private address (SLIRP gives every
  # VM 10.0.2.15): B's underlay is then A's own address, not a path to B.
  if [[ -n "$underlay" ]] && grun "$a" ip -4 -o addr show 2>/dev/null | grep -qw "inet $underlay/[0-9]*"; then
    log "pair $a -> $b: B's underlay $underlay is also local on A (NAT); no underlay path"
    underlay=""
  fi
  log "pair $a -> $b: idle daemon sample ($IDLE_SECONDS s)"
  local ia ib fa fb pa pb
  proc_bg "$a" "$IDLE_SECONDS"; fa="$PROC_FILE" pa="$PROC_PID"
  proc_bg "$b" "$IDLE_SECONDS"; fb="$PROC_FILE" pb="$PROC_PID"
  wait "$pa" "$pb" || true; ia="$(proc_read "$fa")"; ib="$(proc_read "$fb")"

  local deadline=$(( (RUNS * 2 * 2) * (SECONDS_PER_RUN * 3 + 60) + PING_COUNT + 300 ))
  local srv pid
  srv="$(grun "$b" python3 "$AGENT" server --bind 0.0.0.0 --port "$PORT" --deadline "$deadline" --daemonize | jline)"
  pid="$(jq -r '.pid // empty' <<<"$srv")"
  [[ -n "$pid" ]] || { jq --arg e "$srv" '. + {result:"error",reason:("server failed: " + $e)}' <<<"$base"; return; }
  SERVERS+=("$b $pid")

  log "pair $a -> $b: PF4 ping over mesh ($PING_COUNT)"
  local mesh_ping mesh_udp ul_ping ul_reach
  mesh_ping="$(GRUN_TIMEOUT=$((PING_COUNT + 120)) grun "$a" python3 "$AGENT" ping --host "$b_ip" --count "$PING_COUNT" --interval 0.2 | jline)"
  mesh_udp="$(GRUN_TIMEOUT=$((PING_COUNT + 120)) grun "$a" python3 "$AGENT" udprtt --host "$b_ip" --port "$PORT" --count "$PING_COUNT" --interval 0.05 | jline)"
  ul_reach=false ul_ping=null
  if [[ -n "$underlay" ]]; then
    local probe; probe="$(grun "$a" python3 "$AGENT" ping --host "$underlay" --count 2 --interval 0.2 | jline)"
    if [[ "$(jq -r '.received // 0' <<<"$probe")" -gt 0 ]]; then
      ul_reach=true
      log "pair $a -> $b: PF4 ping over underlay $underlay"
      ul_ping="$(GRUN_TIMEOUT=$((PING_COUNT + 120)) grun "$a" python3 "$AGENT" ping --host "$underlay" --count "$PING_COUNT" --interval 0.2 | jline)"
    fi
  fi

  log "pair $a -> $b: PF3 throughput over mesh ($RUNS x ${SECONDS_PER_RUN}s, -P1 and -P4) with daemon CPU"
  local busy_s=$(( RUNS * 2 * SECONDS_PER_RUN ))
  proc_bg "$a" "$busy_s"; fa="$PROC_FILE" pa="$PROC_PID"
  proc_bg "$b" "$busy_s"; fb="$PROC_FILE" pb="$PROC_PID"
  local m1 m4 u1=null u4=null
  m1="$(tcp_series "$a" "$b_ip" 1)"; m4="$(tcp_series "$a" "$b_ip" 4)"
  wait "$pa" "$pb" || true
  local ba bb; ba="$(proc_read "$fa")"; bb="$(proc_read "$fb")"
  if [[ "$ul_reach" == true ]]; then
    log "pair $a -> $b: PF3 throughput over underlay"
    u1="$(tcp_series "$a" "$underlay" 1)"; u4="$(tcp_series "$a" "$underlay" 4)"
  fi

  jq --argjson mp "$mesh_ping" --argjson mu "$mesh_udp" --argjson up "${ul_ping:-null}" \
     --arg ul "$underlay" --argjson ulr "$ul_reach" \
     --argjson m1 "$m1" --argjson m4 "$m4" --argjson u1 "$u1" --argjson u4 "$u4" \
     --argjson ia "${ia:-null}" --argjson ib "${ib:-null}" --argjson ba "${ba:-null}" --argjson bb "${bb:-null}" \
     --argjson runs "$RUNS" --argjson secs "$SECONDS_PER_RUN" '. + {
       result: "measured",
       underlay: {bAddress: $ul, reachableFromA: $ulr,
                  note: (if $ulr then null else "B'"'"'s underlay is not addressable from A (NAT); underlay-relative targets need a raw-underlay path" end)},
       pf3: {runs: $runs, secondsPerRun: $secs, mesh: {p1: $m1, p4: $m4}, underlay: {p1: $u1, p4: $u4}},
       pf4: {meshIcmp: $mp, meshUdpEcho: $mu, underlayIcmp: $up},
       daemon: {idle: {a: $ia, b: $ib}, duringPf3: {a: $ba, b: $bb}}
     } | if $ENV.FORCE_RELAY == "1" then . + {pf5: .pf4, pf6: .pf3} else . end' <<<"$base"
}

mkdir -p "$OUT_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
MODE=normal
[[ "$FORCE_RELAY" == 1 ]] && MODE=force-relay
OUT="$OUT_DIR/$STAMP-$BACKEND$([[ $MODE == force-relay ]] && echo -force-relay).json"
export FORCE_RELAY
# bench_pair runs in this shell (not in $(...)), so the staged files and
# servers it records are cleaned up by the EXIT trap.
PAIR_OUT="$(mktemp)"
IFS=',' read -ra pair_list <<<"$PAIRS"
if [[ "$FORCE_RELAY" == 1 ]]; then
  declare -A seen=()
  for p in "${pair_list[@]}"; do for inst in "${p%%:*}" "${p##*:}"; do
    [[ -n "$inst" && -z "${seen[$inst]:-}" ]] || continue
    seen[$inst]=1
    stage_agent "$inst"
    FORCED+=("$inst")   # recorded first: an interrupted turn-on is undone too
    log "force-relay: on on $inst"
    GRUN_TIMEOUT=150 grun "$inst" python3 "$AGENT" force-relay-on --daemon "$DAEMON" --force-env "$MESH_BASELINE_FORCE_ENV" | jline >&2 || true
  done; done
fi
for p in "${pair_list[@]}"; do
  a="${p%%:*}" b="${p##*:}"
  [[ -n "$a" && -n "$b" && "$a" != "$b" ]] || { log "bad pair '$p'"; exit 2; }
  bench_pair "$a" "$b" >>"$PAIR_OUT"
done
FORCED_ALL=("${FORCED[@]}")
restore_relay
RESTORED_JSON="$(for inst in "${FORCED_ALL[@]}"; do printf '%s\t%s\n' "$inst" "${RESTORED[$inst]:-false}"; done | jq -Rn '[inputs | split("\t") | {(.[0]): (.[1] == "true")}] | add // {}')"

jq -s --arg stamp "$STAMP" --arg backend "$BACKEND" --arg mode "$MODE" --argjson restored "$RESTORED_JSON" \
  --argjson runs "$RUNS" --argjson secs "$SECONDS_PER_RUN" --argjson pings "$PING_COUNT" '{
    schemaVersion: 1, spec: "appmage-mesh-network.md §10", backend: $backend, startedAt: $stamp, mode: $mode,
    parameters: {runs: $runs, secondsPerRun: $secs, pingCount: $pings},
    notRun: ({
      PF5: "force-relay latency: run with --force-relay (the baseline force-relay variable and a restart on both ends; service-restart reservation)",
      PF6: "force-relay throughput: same as PF5",
      PF7: "new peer reachable: needs a fresh enrolment of a test machine into the same account",
      PF11: "roaming: needs an underlay toggle (ip link down/up or Wi-Fi to wired); network changes were out of scope"
    } | if $mode == "force-relay" then del(.PF5, .PF6) else . end),
    forceRelay: (if $mode == "force-relay" then {restored: $restored, note: "pf5 = PF4 measurements and pf6 = PF3 measurements over the forced-relay path"} else null end),
    pairs: .
  }' "$PAIR_OUT" >"$OUT"
rm -f "$PAIR_OUT"

log "results: $OUT"
jq -r '.pairs[] | [ .a + "->" + .b, .result, (.pf2.path // "-"),
  ((.pf4.meshIcmp.p50Ms // "-") | tostring), ((.pf4.meshIcmp.p99Ms // "-") | tostring),
  ((.pf3.mesh.p1.medianMbps // "-") | tostring), ((.pf3.mesh.p4.medianMbps // "-") | tostring),
  ((.daemon.duringPf3.a.cpuPct // "-") | tostring) ] | @tsv' "$OUT" |
  (printf 'pair\tresult\tPF2 path\tPF4 p50 ms\tPF4 p99 ms\tPF3 P1 Mbit/s\tPF3 P4 Mbit/s\tdaemon CPU%% (A)\n'; cat) | column -t -s $'\t'
