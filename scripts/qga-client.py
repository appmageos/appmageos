#!/usr/bin/env python3
import socket
import json
import base64
import time
import sys
import os
import secrets
import hashlib
import fcntl
from contextlib import contextmanager
from pathlib import Path

def resolve_socket_path():
    explicit = os.environ.get('QGA_SOCKET_PATH')
    if explicit:
        return explicit

    # Reads scripts/lib/instance-store.sh's own file directly rather than
    # shelling out to it -- this replaced the old .runtime/devices.json /
    # device-registry.sh path 2026-09-06 (TASK-163), which is now deleted.
    # APPMAGE_DEVICE_NAME names the instance; concurrent workflows can pin
    # a named target this way (for example browser testing beside
    # installer testing) without racing on any shared mutable pointer --
    # there is no "active instance" concept in instance-store, by design.
    root_dir = Path(__file__).resolve().parent.parent
    store_path = root_dir / '.runtime' / 'instances.json'
    name = os.environ.get('APPMAGE_DEVICE_NAME') or 'default'
    try:
        store = json.loads(store_path.read_text(encoding='utf-8'))
        registered = store.get('instances', {}).get(name, {}).get('qgaSocket')
        if registered:
            return registered
    except (OSError, ValueError, TypeError):
        pass
    if name != 'default':
        return f'/tmp/qemu-ga-{name}.sock'

    return '/tmp/qemu-ga.sock'

SOCKET_PATH = resolve_socket_path()

DRAIN_SECONDS = 3.0

def drain(s, pending):
    """Read the replies still due before closing. qemu-ga keeps a reply nobody reads and spins
    on it (about 78% of a CPU with no client connected, 2026-12-06) until the next client
    connects, so an aborted exchange (a timeout, an interrupt) reads what it asked for, briefly."""
    if pending <= 0:
        return
    deadline = time.monotonic() + DRAIN_SECONDS
    data = b''
    try:
        while pending > 0 and time.monotonic() < deadline:
            s.settimeout(max(0.05, min(0.25, deadline - time.monotonic())))
            try:
                chunk = s.recv(4096)
            except socket.timeout:
                continue
            if not chunk:
                return
            data += chunk
            if b'\xff' in data:
                data = data.rsplit(b'\xff', 1)[1]
            while b'\n' in data:
                line, data = data.split(b'\n', 1)
                if line.strip():
                    pending -= 1
    except OSError:
        pass

def synchronize(s, pending=None):
    # QGA is a stream across successive clients. A nonblocking drain does
    # not establish a boundary with delayed/partial replies from an old client.
    token = secrets.randbits(63)
    if pending is not None:
        pending[0] += 1
    payload = {"execute": "guest-sync-delimited", "arguments": {"id": token}}
    s.sendall(b'\xff' + json.dumps(payload).encode('utf-8') + b'\n')
    data = b''
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        s.settimeout(max(0.01, deadline - time.monotonic()))
        chunk = s.recv(4096)
        if not chunk:
            raise ConnectionError("QGA closed before synchronization")
        data += chunk
        if b'\xff' in data:
            data = data.rsplit(b'\xff', 1)[1]
        while b'\n' in data:
            line, data = data.split(b'\n', 1)
            try:
                reply = json.loads(line)
            except (ValueError, UnicodeDecodeError):
                continue
            if isinstance(reply, dict) and reply.get('return') == token:
                if pending is not None:
                    pending[0] = 0
                return
        if len(data) > 1024 * 1024:
            raise ValueError("QGA synchronization response exceeded its bound")
    raise TimeoutError("QGA synchronization timed out; no operation was dispatched")

@contextmanager
def channel_lock():
    directory = Path(__file__).resolve().parent.parent / '.runtime' / 'locks'
    directory.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(os.path.abspath(SOCKET_PATH).encode()).hexdigest()
    descriptor = os.open(directory / f'qga-{key}.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        deadline = time.monotonic() + 60
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("QGA channel is occupied; no operation was dispatched")
                time.sleep(0.05)
        yield
    finally:
        os.close(descriptor)

def send_qmp_cmd(cmd, args=None):
    if not os.path.exists(SOCKET_PATH):
        print(f"Error: QEMU Guest Agent socket '{SOCKET_PATH}' not found. Is the VM running?")
        sys.exit(1)
    
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(5.0) # Add a 5 second timeout
    pending = [0]
    try:
        s.connect(SOCKET_PATH)
        synchronize(s, pending)
        s.settimeout(5.0)
        
        payload = {"execute": cmd}
        if args:
            payload["arguments"] = args
            
        pending[0] += 1
        s.sendall(json.dumps(payload).encode('utf-8') + b'\n')
        
        # Read response line
        resp_data = b""
        while b'\n' not in resp_data:
            chunk = s.recv(1024)
            if not chunk:
                break
            resp_data += chunk
            
        s.close()
    except socket.timeout:
        print("Error: Timed out waiting for QEMU Guest Agent response. The VM might still be booting or crashed.", file=sys.stderr)
        drain(s, pending[0])
        s.close()
        sys.exit(1)
    except Exception as e:
        print(f"Error connecting to QGA: {e}", file=sys.stderr)
        drain(s, pending[0])
        s.close()
        sys.exit(1)
    
    try:
        lines = [l.strip() for l in resp_data.split(b'\n') if l.strip()]
        for line in lines:
            try:
                resp = json.loads(line.decode('utf-8'))
                if "error" in resp:
                    print(f"QGA Error: {resp['error']}", file=sys.stderr)
                    sys.exit(1)
                if "return" in resp:
                    return resp.get("return")
            except Exception:
                continue
        resp = json.loads(lines[0].decode('utf-8'))
        return resp.get("return")
    except Exception as e:
        print(f"Failed to parse QGA response: {e}", file=sys.stderr)
        print(f"Raw response: {resp_data}", file=sys.stderr)
        sys.exit(1)

@contextmanager
def qga_session():
    """One locked, synchronized connection to the guest agent, closed on exit. The QEMU socket takes
    one client at a time, so a long command must not keep it: run_cmd opens one session to start the
    command and a short one for each status poll, and other `just run` calls (e.g. following a test
    log) get the channel in between."""
    if not os.path.exists(SOCKET_PATH):
        print(f"Error: QEMU Guest Agent socket '{SOCKET_PATH}' not found. Is the VM running?", file=sys.stderr)
        sys.exit(1)
    with channel_lock():
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(15.0)
        pending = [0]
        reader = None
        try:
            for attempt in range(10):
                try:
                    s.connect(SOCKET_PATH)
                    break
                except (socket.error, BlockingIOError, TimeoutError):
                    if attempt == 9: raise
                    time.sleep(0.2)
            synchronize(s, pending)
            s.settimeout(15.0)
            reader = s.makefile('r', encoding='utf-8', buffering=1)

            def send_recv(cmd, args=None):
                payload = {"execute": cmd}
                if args:
                    payload["arguments"] = args
                pending[0] += 1
                s.sendall(json.dumps(payload).encode('utf-8') + b'\n')
                while True:
                    line = reader.readline()
                    if not line:
                        break
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        resp = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(resp, dict):
                        continue
                    if "error" in resp or "return" in resp:
                        pending[0] = max(0, pending[0] - 1)
                    if "error" in resp:
                        print(f"QGA Error: {resp['error']}", file=sys.stderr)
                        sys.exit(1)
                    if "return" in resp:
                        return resp.get("return")
                return None
            yield send_recv
        finally:
            drain(s, pending[0])
            # The reader holds the socket open (socket.close waits for its file objects), and the
            # agent serves one client at a time: close both, or the channel stays taken until GC.
            if reader is not None:
                try:
                    reader.close()
                except OSError:
                    pass
            s.close()

def run_cmd(command):
    try:
        args = {"path": "/bin/bash", "arg": ["-c", command], "capture-output": True}
        # QGA_STDIN=1: forward this process's stdin to the guest command
        # (guest-exec input-data), e.g. a password for `os-cfg ui login
        # --password-stdin` -- it never appears in the command line.
        if os.environ.get("QGA_STDIN") == "1":
            args["input-data"] = base64.b64encode(sys.stdin.buffer.read()).decode("ascii")
        with qga_session() as send_recv:
            res = send_recv("guest-exec", args)
        if not isinstance(res, dict) or "pid" not in res:
            print(f"Failed to start guest process: {res}", file=sys.stderr)
            sys.exit(1)
        pid = res.get("pid")
        if type(pid) is not int or pid <= 0:
            raise ValueError("QGA returned an invalid execution identity; command outcome is uncertain")
        # Poll guest-exec-status: quickly at first (short commands stay fast), then once a second.
        delay = 0.1
        while True:
            with qga_session() as send_recv:
                status = send_recv("guest-exec-status", {"pid": pid})
            if status and status.get("exited"):
                exitcode = status.get("exitcode", 0)
                print(base64.b64decode(status.get("out-data", "")).decode('utf-8', errors='replace'), end="")
                print(base64.b64decode(status.get("err-data", "")).decode('utf-8', errors='replace'), end="", file=sys.stderr)
                if exitcode != 0:
                    print(f"\nCommand exited with non-zero code: {exitcode}", file=sys.stderr)
                return exitcode
            time.sleep(delay)
            delay = min(1.0, delay * 1.5)
    except SystemExit:
        raise
    except Exception as e:
        print(f"Error in QGA execution: {e}", file=sys.stderr)
        sys.exit(1)

def exec_output(pid):
    """Collect a guest-exec command's output by its guest PID, e.g. after the host client that
    started it was stopped (the guest agent keeps stdout/stderr until someone collects them).
    Prints them once the command has exited; exit 3 while it still runs."""
    with qga_session() as send_recv:
        status = send_recv("guest-exec-status", {"pid": int(pid)})
    if not status or not status.get("exited"):
        print(f"guest process {pid} is still running", file=sys.stderr)
        return 3
    print(base64.b64decode(status.get("out-data", "")).decode('utf-8', errors='replace'), end="")
    print(base64.b64decode(status.get("err-data", "")).decode('utf-8', errors='replace'), end="", file=sys.stderr)
    return status.get("exitcode", 0)

def write_file(guest_path, host_path):
    if not os.path.exists(host_path):
        print(f"Error: Host file '{host_path}' does not exist.", file=sys.stderr)
        sys.exit(1)
        
    with open(host_path, 'rb') as f:
        content = f.read()
        
    # Open file in guest
    res = send_qmp_cmd("guest-file-open", {"path": guest_path, "mode": "wb"})
    handle = res
    
    # Write file contents (base64 encoded)
    b64_content = base64.b64encode(content).decode('utf-8')
    send_qmp_cmd("guest-file-write", {"handle": handle, "buf-b64": b64_content})
    
    # Close file
    send_qmp_cmd("guest-file-close", {"handle": handle})
    print(f"Successfully wrote {host_path} -> {guest_path} in the VM.")

def read_file(guest_path):
    # Open file in guest
    res = send_qmp_cmd("guest-file-open", {"path": guest_path, "mode": "rb"})
    handle = res
    
    content = b""
    while True:
        try:
            read_res = send_qmp_cmd("guest-file-read", {"handle": handle, "count": 1024*1024})
            buf_b64 = read_res.get("buf-b64", "")
            eof = read_res.get("eof", False)
            content += base64.b64decode(buf_b64.encode('utf-8'))
            if eof:
                break
        except Exception as e:
            print(f"Error reading file {guest_path}: {e}", file=sys.stderr)
            try:
                send_qmp_cmd("guest-file-close", {"handle": handle})
            except:
                pass
            sys.exit(1)
            
    # Close file
    send_qmp_cmd("guest-file-close", {"handle": handle})
    sys.stdout.buffer.write(content)

def print_usage():
    print("Usage:")
    print("  python3 qga-client.py run \"<command>\"")
    print("  python3 qga-client.py write <guest_path> <host_path>")
    print("  python3 qga-client.py read <guest_path>")
    sys.exit(1)

def main():
    if len(sys.argv) < 3:
        print_usage()
        
    action = sys.argv[1]
    if action == "run":
        cmd = sys.argv[2]
        sys.exit(run_cmd(cmd))
    elif action == "output":
        sys.exit(exec_output(sys.argv[2]))
    elif action == "write":
        if len(sys.argv) < 4:
            print_usage()
        guest_path = sys.argv[2]
        host_path = sys.argv[3]
        write_file(guest_path, host_path)
    elif action == "read":
        guest_path = sys.argv[2]
        read_file(guest_path)
    else:
        print_usage()

if __name__ == '__main__':
    # run takes the channel per request (qga_session); write and read keep it for their whole transfer.
    if len(sys.argv) > 1 and sys.argv[1] in ("run", "output"):
        main()
    else:
        with channel_lock():
            main()
