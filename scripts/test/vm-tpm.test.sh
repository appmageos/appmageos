#!/usr/bin/env bash
# vm-tpm.test.sh -- the local dev VM's optional virtual TPM 2.0 (--tpm):
# scripts/run-vm.sh argv and swtpm lifecycle, `just instance create/start
# --tpm`, and `just instance tpm enable|disable|clear|status`. QEMU is an
# argv printer and swtpm a stub that binds its control socket; nothing
# boots and the real .runtime/instances.json is never read.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
cleanup() { pkill -f "$tmp/[b]in/swtpm" 2>/dev/null || true; rm -rf -- "$tmp"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

repo="$tmp/repo"
mkdir -p "$repo/scripts/just" "$repo/scripts/lib" "$repo/dist/dev" "$tmp/bin" "$tmp/tpm"
cp "$root/scripts/run-vm.sh" "$repo/scripts/"
cp "$root/scripts/just/instance.sh" "$root/scripts/just/instance-tpm.sh" "$repo/scripts/just/"
cp "$root/scripts/lib/instance-store.sh" "$root/scripts/lib/vm-tpm.sh" "$root/scripts/lib/vm-disks.sh" "$root/scripts/lib/vm-firmware.sh" "$repo/scripts/lib/"
truncate -s 16M "$repo/dist/dev/appmageos-dev_1.raw"

printf '#!/bin/sh\nprintf "%%s\\n" "$@" > "$FIXTURE_QEMU_ARGV"\n' > "$tmp/bin/qemu"
cat > "$tmp/bin/swtpm" <<'EOF'
#!/usr/bin/env python3
import os, socket, sys, time
open(os.environ["FIXTURE_SWTPM_ARGV"], "w").write("\n".join(sys.argv[1:]) + "\n")
ctrl = next(a for a in sys.argv if a.startswith("type=unixio,path=")).split("path=", 1)[1]
for a in sys.argv:
    if a.startswith("file=") and a.endswith(".pid"):
        open(a[5:], "w").write(str(os.getpid()))
s = socket.socket(socket.AF_UNIX); s.bind(ctrl); s.listen(1)
time.sleep(30)
EOF
chmod +x "$tmp/bin/qemu" "$tmp/bin/swtpm"
export APPMAGE_VM_QEMU="$tmp/bin/qemu" APPMAGE_VM_SWTPM="$tmp/bin/swtpm" APPMAGE_VM_TPM_DIR="$tmp/tpm"
export FIXTURE_QEMU_ARGV="$tmp/qemu-argv" FIXTURE_SWTPM_ARGV="$tmp/swtpm-argv"

runvm() { (cd "$repo" && ./scripts/run-vm.sh --no-network "$@" >"$tmp/out" 2>&1) || { cat "$tmp/out" >&2; fail "run-vm.sh $*"; }; }
swtpm_alive() { pgrep -f "$tmp/[b]in/swtpm" >/dev/null; }

# --- run-vm.sh --tpm: swtpm on the instance's state dir, tpm-crb argv, swtpm gone after QEMU ---
runvm --instance t1 --tpm
dir="$tmp/tpm/t1"
grep -qx "socket,id=chrtpm,path=$dir/swtpm.sock" "$tmp/qemu-argv" || fail "chardev: $(grep -n chrtpm "$tmp/qemu-argv")"
grep -qx 'emulator,id=tpm0,chardev=chrtpm' "$tmp/qemu-argv" || fail "tpmdev"
grep -qx 'tpm-crb,tpmdev=tpm0' "$tmp/qemu-argv" || fail "device"
for a in socket --tpm2 --terminate "dir=$dir" "type=unixio,path=$dir/swtpm.sock"; do
  grep -qx -- "$a" "$tmp/swtpm-argv" || fail "swtpm argv lacks $a: $(cat "$tmp/swtpm-argv")"
done
[[ "$(stat -c %a "$dir")" == 700 ]] || fail "state dir must be 0700"
sleep 0.3; swtpm_alive && fail "swtpm must stop when the VM exits"

# Model override.
APPMAGE_VM_TPM_MODEL=tpm-tis runvm --instance t1 --tpm
grep -qx 'tpm-tis,tpmdev=tpm0' "$tmp/qemu-argv" || fail "APPMAGE_VM_TPM_MODEL"

# No --tpm: no device, no swtpm.
rm -f "$tmp/swtpm-argv"
runvm --instance t2
! grep -q tpm "$tmp/qemu-argv" || fail "TPM args without --tpm"
[[ ! -e "$tmp/swtpm-argv" ]] || fail "swtpm started without --tpm"
# --outputs N (multi-monitor tests): N heads on the one virtio-gpu; one by default.
grep -q 'virtio-vga-gl,edid=on,xres=1920,yres=1080$' "$tmp/qemu-argv" || fail "one output by default"
runvm --instance t2 --outputs 2
grep -q 'virtio-vga-gl,edid=on,xres=1920,yres=1080,max_outputs=2' "$tmp/qemu-argv" || fail "--outputs 2: $(grep virtio-vga "$tmp/qemu-argv")"
(cd "$repo" && ./scripts/run-vm.sh --no-network --instance t2 --outputs 7 >/dev/null 2>&1) && fail "--outputs 7 accepted"

# Sound: this computer's for a VM somebody looks at, a silent card for a headless one.
grep -qx 'driver=pa,model=hda' "$tmp/qemu-argv" || fail "sound of an interactive VM"
APPMAGE_VM_RENDER_NODE=/dev/null runvm --instance t2 --headless
grep -qx 'driver=none,model=hda' "$tmp/qemu-argv" || fail "a headless VM must not reach the host's microphone and speakers"
! grep -q 'driver=pa' "$tmp/qemu-argv" || fail "host audio in a headless VM"

# --ephemeral --tpm: a throwaway state dir, removed afterwards.
runvm --instance t3 --tpm --ephemeral
grep -q "path=$tmp/tpm/t3-ephemeral-" "$tmp/qemu-argv" || fail "ephemeral state dir: $(grep chrtpm "$tmp/qemu-argv")"
compgen -G "$tmp/tpm/t3-ephemeral-*" >/dev/null && fail "ephemeral TPM state must be removed"

# A leftover swtpm still serving the dir: refuse rather than share the state.
mkdir -p "$tmp/tpm/t4"
( cd "$tmp" && exec -a "swtpm" "$tmp/bin/swtpm" socket --tpmstate "dir=$tmp/tpm/t4" --ctrl "type=unixio,path=$tmp/tpm/t4/swtpm.sock" --pid "file=$tmp/tpm/t4/swtpm.pid" ) &
for _ in $(seq 1 30); do [[ -S "$tmp/tpm/t4/swtpm.sock" ]] && break; sleep 0.1; done
if (cd "$repo" && ./scripts/run-vm.sh --no-network --instance t4 --tpm >"$tmp/out" 2>&1); then fail "started next to a live swtpm"; fi
grep -q "already serving" "$tmp/out" || fail "wrong error: $(cat "$tmp/out")"

# --- instance.sh / instance-tpm.sh ---
inst() { "$repo/scripts/just/instance.sh" "$@"; }
field() { "$repo/scripts/lib/instance-store.sh" show --name "$1" | jq -r --arg k "$2" '.[$k] // ""'; }
inst create --name t4 --type vm --headless --tpm >/dev/null
[[ "$(field t4 tpm)" == true ]] || fail "create --tpm stores tpm=true"
inst create --name t5 --type vm >/dev/null
[[ "$(field t5 tpm)" == false ]] || fail "tpm=false by default"
inst create --name t6 --type vm --outputs 2 >/dev/null
[[ "$(field t6 outputs)" == 2 ]] || fail "create --outputs stores outputs=2"
[[ "$(field t5 outputs)" == 1 ]] || fail "outputs=1 by default"
inst tpm enable --name t5 >/dev/null; [[ "$(field t5 tpm)" == true ]] || fail "tpm enable"
inst tpm disable --name t5 >/dev/null; [[ "$(field t5 tpm)" == false ]] || fail "tpm disable"

# status sees the leftover swtpm; stop (VM not running) clears it.
inst tpm status --name t4 > "$tmp/out"
grep -q '^swtpm: *running' "$tmp/out" || fail "status: $(cat "$tmp/out")"
inst stop --name t4 >/dev/null
sleep 0.2; pgrep -f "$tmp/tpm/[t]4" >/dev/null && fail "stop must end a leftover swtpm"

# start forwards --tpm to run-vm.sh (run-vm.sh stubbed; pgrep stubbed to "QEMU running").
mv "$repo/scripts/run-vm.sh" "$repo/scripts/run-vm.sh.real"
printf '#!/bin/sh\nprintf "%%s\\n" "$@" > "%s"\necho "Control endpoints: SSH 127.0.0.1:2222, QGA x"\nsleep 2\n' "$tmp/start-args" > "$repo/scripts/run-vm.sh"
chmod +x "$repo/scripts/run-vm.sh"
printf '#!/bin/sh\n[ -f "%s" ] && echo 4242\nexit 0\n' "$tmp/start-args" > "$tmp/bin/pgrep"; chmod +x "$tmp/bin/pgrep"
PATH="$tmp/bin:$PATH" inst start --name t4 >/dev/null
grep -qx -- '--tpm' "$tmp/start-args" || fail "start must pass --tpm: $(cat "$tmp/start-args")"
# clear refuses while the VM runs (pgrep stub says it does)...
if PATH="$tmp/bin:$PATH" inst tpm clear --name t4 >"$tmp/out" 2>&1; then fail "clear on a running VM"; fi
grep -q "stop it first" "$tmp/out" || fail "clear error: $(cat "$tmp/out")"
rm -f "$tmp/bin/pgrep"
# ...and wipes the state once it is stopped.
echo state > "$tmp/tpm/t4/tpm2-00.permall"
inst tpm clear --name t4 >/dev/null
[[ -d "$tmp/tpm/t4" && -z "$(ls -A "$tmp/tpm/t4")" ]] || fail "clear must empty the state dir"
# delete removes the state dir.
inst delete --name t4 >/dev/null
[[ ! -e "$tmp/tpm/t4" ]] || fail "delete must remove the TPM state"
echo "vm-tpm tests passed"
