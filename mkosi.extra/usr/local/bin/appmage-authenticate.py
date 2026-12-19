#!/usr/bin/env python3
"""AppMageOS password authenticator.

Verifies a user's password against /etc/shadow.
Uses openssl(1) for hash verification to avoid ctypes/libcrypt ABI issues
on newer Python (3.13+) and libxcrypt releases on Arch Linux.

Usage: appmage-authenticate.py <username> --stdin   (password on the first line of stdin)

A password is never accepted in argv: any local user can read another
process's argv through /proc.
Exit:  0 = success, 1 = failure, 2 = usage/config error
"""

import subprocess
import sys


# ---------------------------------------------------------------------------
# Shadow file helpers
# ---------------------------------------------------------------------------

def get_shadow_entry(username):
    """Return the stored hash string for *username* or None on error."""
    try:
        with open("/etc/shadow", "r") as f:
            for line in f:
                parts = line.strip().split(":")
                if len(parts) >= 2 and parts[0] == username:
                    stored = parts[1]
                    # Reject locked / empty / placeholder entries.
                    if not stored or stored in ("*", "!", "!!", "x", ""):
                        print(f"Account '{username}' is locked or has no password.",
                              file=sys.stderr)
                        return None
                    return stored
    except PermissionError as exc:
        print(f"Cannot read /etc/shadow: {exc}", file=sys.stderr)
    except Exception as exc:
        print(f"Error reading /etc/shadow: {exc}", file=sys.stderr)
    return None


# ---------------------------------------------------------------------------
# Hash verification
# ---------------------------------------------------------------------------

def _extract_raw_salt(stored_hash):
    """Return the raw salt from a modular crypt format hash.

    $6$<salt>$<hash>  →  <salt>
    $y$j9T$<salt>$<hash>  →  j9T$<salt>   (yescrypt – handled by openssl)
    """
    parts = stored_hash.split("$")
    # Standard: ['', id, salt, hash]
    if len(parts) >= 4:
        return parts[2]
    return None


def verify_via_openssl(password, stored_hash):
    """Verify *password* against *stored_hash* using `openssl passwd`.

    Returns True/False, or None if openssl cannot handle the hash type.
    """
    algo_id = stored_hash.split("$")[1] if stored_hash.startswith("$") else None
    # Map crypt id → openssl passwd flag
    flag_map = {
        "6": "-6",   # SHA-512 (sha512crypt)
        "5": "-5",   # SHA-256 (sha256crypt)
        "1": "-1",   # MD5
        "apr1": "-apr1",
    }
    flag = flag_map.get(algo_id)
    if flag is None:
        return None  # Unknown algorithm – caller will try ctypes fallback

    raw_salt = _extract_raw_salt(stored_hash)
    if raw_salt is None:
        return None

    try:
        result = subprocess.run(
            ["openssl", "passwd", flag, "-salt", raw_salt, "-stdin"],
            input=password + "\n",
            capture_output=True,
            text=True,
            timeout=5,
        )
        if result.returncode != 0:
            print(f"openssl passwd error: {result.stderr.strip()}", file=sys.stderr)
            return None
        computed = result.stdout.strip()
        return computed == stored_hash
    except FileNotFoundError:
        print("openssl not found; trying ctypes fallback.", file=sys.stderr)
        return None
    except Exception as exc:
        print(f"openssl verification error: {exc}", file=sys.stderr)
        return None


def verify_via_ctypes(password, stored_hash):
    """Fallback verification using libcrypt via ctypes."""
    try:
        import ctypes
        try:
            lib = ctypes.CDLL("libcrypt.so.2")
        except OSError:
            lib = ctypes.CDLL("libcrypt.so")

        fn = lib.crypt
        fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        fn.restype = ctypes.c_char_p

        result = fn(password.encode("utf-8"), stored_hash.encode("utf-8"))
        if result is None:
            return False
        return result.decode("utf-8", errors="replace") == stored_hash
    except Exception as exc:
        print(f"ctypes crypt error: {exc}", file=sys.stderr)
        return False


def get_homed_hash(username):
    """Retrieve stored password hash from systemd-homed record."""
    try:
        import json
        result = subprocess.run(
            ["homectl", "inspect", username, "--json=short", "--export-format=minimal"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if result.returncode == 0:
            record = json.loads(result.stdout)
            hashes = record.get("privileged", {}).get("hashedPassword") or []
            if hashes and isinstance(hashes, list):
                return hashes[0]
    except Exception as exc:
        print(f"Error inspecting homed record for '{username}': {exc}", file=sys.stderr)
    return None


def verify_via_homed(username, password):
    """Verify password for a systemd-homed managed user via native D-Bus API."""
    try:
        import dbus
        import json

        bus = dbus.SystemBus()
        home_obj = bus.get_object(
            "org.freedesktop.home1", f"/org/freedesktop/home1/home/{username}"
        )
        home_iface = dbus.Interface(home_obj, "org.freedesktop.home1.Home")
        try:
            home_iface.Authenticate(json.dumps({"password": password}))
            return True
        except Exception:
            try:
                home_iface.ActivateIfReferenced(json.dumps({"password": password}))
                return True
            except Exception:
                return False
    except Exception:
        return None


def verify_password(password, stored_hash):
    """Attempt openssl first; fall back to ctypes."""
    result = verify_via_openssl(password, stored_hash)
    if result is not None:
        return result
    return verify_via_ctypes(password, stored_hash)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[2] != "--stdin":
        print("Usage: appmage-authenticate.py <username> --stdin", file=sys.stderr)
        sys.exit(2)

    _username = sys.argv[1]
    _password = sys.stdin.readline().rstrip("\n")
    if not _password:
        sys.exit(1)

    _stored = get_shadow_entry(_username)
    if _stored is not None:
        if verify_password(_password, _stored):
            print("SUCCESS")
            sys.exit(0)
        else:
            print("FAILURE")
            sys.exit(1)

    # Fallback / homed user check
    homed_result = verify_via_homed(_username, _password)
    if homed_result is None:
        homed_hash = get_homed_hash(_username)
        if homed_hash:
            homed_result = verify_password(_password, homed_hash)

    if homed_result is True:
        print("SUCCESS")
        sys.exit(0)
    else:
        print("FAILURE")
        sys.exit(1)

