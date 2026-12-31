"""Identity-bound Linux process signalling; no privilege or fallback without a kernel handle."""
import json
import os
import re
import signal
import sys


class ProcessIdentityError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def signal_verified(pid, requested_signal, expected_key, allow=None):
    """Signal the process this key names. ALLOW(pid, signal) is asked while the kernel handle is held, so its answer is about the process
    that gets the signal; it raises to refuse."""
    pid, requested_signal = int(pid), int(requested_signal)
    if pid <= 1 or requested_signal not in {1, 2, 9, 15, 18, 19}:
        raise ProcessIdentityError("INVALID_PROCESS_ACTION", "Unsupported process action")
    if not re.fullmatch(r"[0-9]+:[0-9]+", str(expected_key)) or len(str(expected_key)) > 64:
        raise ProcessIdentityError("INVALID_PROCESS_IDENTITY", "Invalid process identity")
    if str(expected_key).split(":")[0] != str(pid):
        raise ProcessIdentityError("STALE_TARGET", "Process identity does not match PID")
    return signal_held(pid, requested_signal, expected_key, allow)


def signal_held(pid, requested_signal, expected_key=None, allow=None):
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise ProcessIdentityError("PROCESS_IDENTITY_UNSUPPORTED", "Kernel process handles unavailable")
    fd = os.pidfd_open(pid, 0)
    try:
        if expected_key is not None:
            with open(f"/proc/{pid}/stat", encoding="utf-8") as source:
                stat = source.read(8192)
            close = stat.rfind(")")
            fields = stat[close + 2:].split()
            if close < 0 or len(fields) < 20 or f"{pid}:{fields[19]}" != expected_key:
                raise ProcessIdentityError("STALE_TARGET", "The process incarnation changed")
        if allow is not None:
            allow(pid, requested_signal)
        signal.pidfd_send_signal(fd, requested_signal)
        return {"success": True, "pid": pid, "signal": requested_signal, "expectedKey": expected_key}
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 4:
            raise ProcessIdentityError("INVALID_PROCESS_ACTION", "Three typed arguments required")
        result = signal_verified(int(sys.argv[1]), int(sys.argv[2]), sys.argv[3])
    except Exception as error:
        result = {"success": False, "code": getattr(error, "code", "PROCESS_SIGNAL_FAILED"), "error": str(error)}
    sys.stdout.write(json.dumps(result) + "\n")
