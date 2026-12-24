"""Is the caller the Assistant's own root job?

A command the Assistant runs as root (agent_commands.py) lives in its own systemd unit. The unit
says who is asking whatever the command looks like: a script, `bash -c`, a direct D-Bus call, with
or without APPMAGE_ACTOR. Erasing a person's data is closed to it. The caller is pinned with a
pidfd, so a reused PID is never mistaken for it, and a caller that can't be identified is refused.

The limit: this closes AppMage's own erase operation. A root command that a person approved can
still delete files itself, or leave its unit on purpose; the approval card covers that.
"""
import os
import pathlib
import re
import select

import dbus

UNIT_PREFIX = "appmage-agent-root-"
PROC = pathlib.Path("/proc")
REFUSED = "org.appmage.Root1.Error.HumanOnly"
PERSON_ONLY = ("Only a person can erase an account's data: in Settings, Users when deleting the account, "
               "or in Settings, Storage for data that was kept.")
UNKNOWN = "The program asking to erase this data can't be identified, so nothing was erased. Use Settings."


class Unidentified(Exception):
    """The calling process can't be told for certain."""


def _process_of(pidfd):
    """(executable, cgroup path) of the process this pidfd stands for."""
    try:
        info = (PROC / "self/fdinfo" / str(pidfd)).read_text()
        found = re.search(r"^Pid:\s+(\d+)$", info, re.M)
        if not found or int(found[1]) <= 0:
            raise Unidentified("the process is gone")
        lines = (PROC / found[1] / "cgroup").read_text().splitlines()
        try:
            executable = os.readlink(PROC / found[1] / "exe")
        except OSError:
            executable = ""  # a kernel thread has none
    except OSError as error:
        raise Unidentified(type(error).__name__) from None
    # Still the same process after the read: until it ends, its PID can't belong to another.
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    if poller.poll(0):
        raise Unidentified("the process is gone")
    path = next((line[3:] for line in lines if line.startswith("0::")), "")
    if not path.startswith("/"):
        raise Unidentified("no cgroup")
    return executable, path


def cgroup_of(pidfd):
    return _process_of(pidfd)[1]


def in_agent_job(pidfd):
    return any(part.startswith(UNIT_PREFIX) for part in cgroup_of(pidfd).split("/"))


def caller_pidfd(bus, sender):
    """The caller's pidfd as the bus recorded it when the caller connected. The caller closes it."""
    daemon = dbus.Interface(bus.get_object("org.freedesktop.DBus", "/org/freedesktop/DBus"),
                            "org.freedesktop.DBus")
    handle = daemon.GetConnectionCredentials(sender).get("ProcessFD")
    if handle is None:
        raise Unidentified("the bus gives no process handle")
    return handle.take()


def caller_process(bus, sender):
    """(executable, cgroup path) of the calling process."""
    pidfd = caller_pidfd(bus, sender)
    try:
        return _process_of(pidfd)
    finally:
        os.close(pidfd)


def _refuse(open_pidfd):
    """Raise unless the process is known and is not one of the Assistant's root jobs."""
    try:
        pidfd = open_pidfd()
        try:
            job = in_agent_job(pidfd)
        finally:
            os.close(pidfd)
    except Exception:  # noqa: BLE001 - whatever went wrong, this caller is not known
        raise dbus.exceptions.DBusException(UNKNOWN, name=REFUSED) from None
    if job:
        raise dbus.exceptions.DBusException(PERSON_ONLY, name=REFUSED)


def refuse_caller(bus, sender):
    """For a D-Bus request."""
    _refuse(lambda: caller_pidfd(bus, sender))


def refuse_self():
    """For the root helper (appmage-userctl), which works without the bus."""
    _refuse(lambda: os.pidfd_open(os.getpid()))
