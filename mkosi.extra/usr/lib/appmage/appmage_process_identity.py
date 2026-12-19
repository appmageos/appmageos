"""Identity-bound Linux process signalling; no privilege or PID-only fallback."""
import json
import os
import re
import signal
import sys


class ProcessIdentityError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def signal_verified(pid, requested_signal, expected_key):
    pid, requested_signal = int(pid), int(requested_signal)
    if pid <= 1 or requested_signal not in {1, 2, 9, 15, 18, 19}:
        raise ProcessIdentityError("INVALID_PROCESS_ACTION", "Unsupported process action")
    if not re.fullmatch(r"[0-9]+:[0-9]+", str(expected_key)) or len(str(expected_key)) > 64:
        raise ProcessIdentityError("INVALID_PROCESS_IDENTITY", "Invalid process identity")
    if str(expected_key).split(":")[0] != str(pid):
        raise ProcessIdentityError("STALE_TARGET", "Process identity does not match PID")
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise ProcessIdentityError("PROCESS_IDENTITY_UNSUPPORTED", "Kernel process handles unavailable")
    fd = os.pidfd_open(pid, 0)
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8") as source:
            stat = source.read(8192)
        close = stat.rfind(")")
        fields = stat[close + 2:].split()
        if close < 0 or len(fields) < 20 or f"{pid}:{fields[19]}" != expected_key:
            raise ProcessIdentityError("STALE_TARGET", "The process incarnation changed")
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
