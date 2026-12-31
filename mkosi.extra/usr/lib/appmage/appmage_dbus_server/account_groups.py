"""The groups a person's account is in, each with its reason. The one list.

user-home-persistence.md "Account groups": device access comes from the active session (logind and
uaccess); a static group is the exception and needs a reason here. scripts/check-account-groups.py
compares the image's sysusers files and the account code with these tables.
"""
DEFAULT_GROUPS = {
    "users": "every person",
    "render": "GPU rendering and video encoding in a session that has no seat (remote desktop, Boxes)",
    "kvm": "hardware virtualization for the person's own virtual machines",
}
ADMINISTRATOR_GROUPS = {
    "wheel": "may answer the administrator dialog with their own password",
    "incus-admin": "Machines manages virtual machines through this group's socket",
}

# Groups no person is put in. "input": its members read every key typed on the computer, at the login
# screen and in the administrator dialog too. "audio" and "video": uaccess decides who may open sound
# devices and cameras, by who is at the screen (it doesn't close what is open). The rest: membership equals root without a dialog.
REFUSED_GROUPS = frozenset({
    "input", "audio", "video", "root", "disk", "shadow", "kmem", "docker", "podman", "lxd", "incus", "libvirt",
    "systemd-journal-remote", "appmage-mesh-ctl",
})
# Groups earlier releases put people in; taken away at the first start after an update.
RETIRED_GROUPS = ("input", "audio", "video")


def groups_for(administrator):
    return [*DEFAULT_GROUPS, *(ADMINISTRATOR_GROUPS if administrator else ())]


def without_retired(groups):
    return [group for group in groups if group not in RETIRED_GROUPS]


if __name__ == "__main__":  # for the shell helpers: prints which of the named groups a person may be in
    import sys
    sys.stdout.write("".join(f"{group}\n" for group in sys.argv[1:] if group not in REFUSED_GROUPS))
