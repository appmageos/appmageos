#!/usr/bin/env python3
"""A unit that a release adds is also enabled on computers that update to it.

Presets apply at the first start of a computer and never again. A unit that is new in a release and enabled only by a
preset therefore runs on a fresh install and stays off on every computer that updates. Such a unit is enabled by a link
in the image instead: /usr/lib/systemd/system/<target>.wants/<unit>, which an update brings along.

The units below were enabled by presets in 0.3.0, the first release that others update from: computers installed with it, or with a later one, have them.
The list is closed. A new unit gets a link, not a line here.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SINCE_0_3_0 = {
    "system": """
appmage-account-identity-upgrade.service appmage-account-recovery.service appmage-accounts.service
appmage-cache-trim.timer appmage-clamav-idle-reaper.timer appmage-dbus-server.service appmage-default-user.service
appmage-disk-protection-firstboot.service appmage-efi-boot-reconcile.service appmage-firewall.service
appmage-firstboot.service appmage-homed-signing-key.service appmage-incus-permission-watch.service
appmage-installerd.service appmage-live-storage-prepare.service appmage-machine-agent.service
appmage-os-update-check.timer appmage-os-update-postboot.service appmage-persistent-storage.service
appmage-platform-capabilities.service appmage-portable-write-policy.service appmage-print-to-pdf.service
appmage-provisioning.service appmage-security-signature-seed.service appmage-security-signatures.timer
appmage-streamd-system.service avahi-daemon.service bluetooth.service clamav-daemon.socket cups.socket
greetd.service home.mount incus-user.socket incus.socket ipp-usb.service iwd.service power-profiles-daemon.service
qemu-guest-agent.service spice-vdagentd.socket systemd-boot-update.service systemd-homed.service
systemd-oomd.service systemd-oomd.socket thermald.service user-session-gateway.service
user-session-runtime-key.service
""".split(),
    # systemd applies presets at the first start to system units only, so a user unit always needs a link.
    "user": ["appmage-streamd.service"],
}
# These place links of their own while the image is built.
INSTALLERS = ("scripts/build-os.sh", "scripts/install-user-session-server.sh")


def unit_files(root):
    return [str(path.relative_to(root)) for top in ("mkosi.extra", "mkosi.profiles") for path in (root / top).rglob("systemd/**/*")
            if path.is_symlink() or path.is_file()]


def problems(root=ROOT):
    files = sorted(unit_files(root))
    linked = {match.groups() for name in files if (match := re.search(r"usr/lib/systemd/(system|user)/[^/]+\.(?:wants|requires)/([^/]+)$", name))}
    for installer in INSTALLERS:
        if (root / installer).is_file():
            linked |= set(re.findall(r"usr/lib/systemd/(system|user)/[^/\s\"]+\.(?:wants|requires)/([\w@.-]+)", (root / installer).read_text()))
    found = []
    for name in files:
        # The dev profile is never updated from one release to the next.
        match = re.search(r"systemd/(system|user)-preset/[^/]+\.preset$", name)
        if not match or name.startswith("mkosi.profiles/dev/"):
            continue
        manager = match[1]
        for line in (root / name).read_text().splitlines():
            words = line.split("#")[0].split()
            if len(words) < 2 or words[0] != "enable" or words[1] in SINCE_0_3_0[manager] or (manager, words[1]) in linked:
                continue
            found.append(f"{name}: {words[1]} is new since 0.3.0 and enabled by this preset only, so it stays off on computers that update. "
                         f"Link it in mkosi.extra/usr/lib/systemd/{manager}/<target>.wants/ and take the line out.")
    return found


if __name__ == "__main__":
    wrong = problems()
    for line in wrong:
        sys.stderr.write(line + "\n")
    if not wrong:
        sys.stdout.write("New units are enabled on computers that update too\n")
    sys.exit(1 if wrong else 0)
