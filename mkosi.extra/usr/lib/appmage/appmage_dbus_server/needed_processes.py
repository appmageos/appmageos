"""The processes this computer can't run without: nobody ends them, an administrator included.

One list, asked by every way Root1 can signal a process (system_control.py). A process is known by the
system service it runs in, which only root can change, never by its name.
privilege-elevation-and-root-execution.md, "Identity-bound process control".
"""
import re

ERROR = "org.appmage.Root1.Error.NeededByComputer"
MESSAGE = "This computer needs that process to run. It was not stopped."
# The first process, the root helper, sign-in and home folders, the system bus, and work that must not stop
# halfway: an installation, the first start after it, a change of a disk, an update being written, the firmware of
# a device, the repair of accounts and of the start menu. A new system unit of ours is listed here or in
# tests/root1/test_process_identity.py as one that may be ended.
UNITS = re.compile(
    r"init\.scope"
    r"|(?:appmage-dbus-server|systemd-logind|systemd-homed|dbus|dbus-broker|greetd)\.service"
    r"|(?:appmage-installerd|appmage-installer-homed-[^/]*|appmage-firstboot|appmage-first-setup|appmage-disk-protection-firstboot)\.service"
    r"|(?:fwupd|appmage-account-recovery|appmage-account-identity-upgrade|appmage-efi-boot-reconcile|appmage-os-update-postboot)\.service"
    r"|(?:appmage-disk-job|appmage-os-update-finalize)@[^/]*\.service"
)
CONTINUE = 18  # SIGCONT wakes a paused process and ends nothing


def unit_of(pid):
    """The system service or scope this process runs in, or None (a kernel thread). Raises OSError when it is gone."""
    with open(f"/proc/{int(pid)}/cgroup", encoding="utf-8") as source:
        path = next((line.rstrip("\n")[3:] for line in source if line.startswith("0::")), None)
    if path is None:
        raise ValueError("no unified cgroup")
    # A person's own services sit below user@UID.service; the first unit on the way down is the system's.
    return next((part for part in path.split("/") if part.endswith((".service", ".scope"))), None)


def is_needed(pid):
    """Whether this computer needs the process. One whose service can't be read counts as needed."""
    try:
        unit = unit_of(pid)
    except (FileNotFoundError, ProcessLookupError):
        raise ProcessLookupError("Process no longer exists.") from None
    except (OSError, ValueError):
        return True
    return unit is not None and UNITS.fullmatch(unit) is not None
