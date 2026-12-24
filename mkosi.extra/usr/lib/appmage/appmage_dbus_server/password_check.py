"""Root's own check of a person's password.

The one verifier is the PAM helper ``appmage-pam-auth`` (service ``polkit-1``: a homed home folder is
unlocked by the same check; for an account with a local password faillock also counts wrong answers,
for a homed one it does not, so elevation.py keeps its own wait). The password reaches it on standard
input: never an argument, never a log line, never a D-Bus string.
"""
import logging
import subprocess

LOG = logging.getLogger("appmage-dbus-server.password")

HELPER = "/usr/bin/appmage-pam-auth"
# A wrong password takes PAM about 15 seconds; a busy disk can add to a right one.
TIMEOUT = 25
KILL_SECONDS = 2  # a killed helper stuck in the kernel is left behind, never waited for
MAX_BYTES = 4096

CORRECT = "correct"
WRONG = "wrong"
UNAVAILABLE = "unavailable"


def run_helper(argv, secret):
    """The helper's exit code. Always returns or raises within TIMEOUT + KILL_SECONDS (subprocess.run
    waits without a limit for a program it has killed)."""
    helper = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        helper.communicate(secret, timeout=TIMEOUT)
    except BaseException:
        helper.kill()
        try:
            helper.wait(timeout=KILL_SECONDS)
        except subprocess.TimeoutExpired:
            LOG.error("the password helper did not end after it was killed")
        raise
    return helper.returncode


def verify(username, password, run=run_helper):
    """CORRECT, WRONG or UNAVAILABLE. PASSWORD is bytes or text."""
    secret = password.encode("utf-8") if isinstance(password, str) else bytes(password)
    if not secret or len(secret) > MAX_BYTES or b"\0" in secret:
        return WRONG
    try:
        code = run([HELPER, str(username)], secret)
    except (OSError, subprocess.SubprocessError) as error:
        LOG.error("password check unavailable: %s", type(error).__name__)
        return UNAVAILABLE
    if code == 0:
        return CORRECT
    return WRONG if code == 1 else UNAVAILABLE
