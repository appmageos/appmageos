"""A fake LUKS2 var container and a DiskProtection wired to temp paths (disk protection tests).

FakeLuks stands in for subprocess.run: it keeps keyslots (slot -> key text) and tokens, and
answers cryptsetup luksDump/luksAddKey/luksKillSlot/token import|remove/open --test-passphrase,
systemd-cryptenroll --wipe-slot=tpm2 and shutdown the way the real tools would for these calls.
Key files are read from disk, as cryptsetup does; a key in argv is a test failure, not a lookup."""
from __future__ import annotations

import json
import os
import pathlib
import tempfile
import types
from unittest import mock

TEST_KEY = "cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv"


def _done(code=0, out=""):
    return types.SimpleNamespace(returncode=code, stdout=out, stderr="")


class FakeLuks:
    TPM2_BINDING = ("--tpm2-pcrs=12", "--tpm2-public-key-pcrs=11")

    def __init__(self, *, order=None, fail=(), key=TEST_KEY, crash_at=None):
        self.order = order if order is not None else []
        self.fail = set(fail)
        self.crash_at = crash_at
        self.slots = {"0": key, "1": "<tpm2>"}
        # The TPM2 slot the installer made: sealed to the TPM as it was then ("install"), with the
        # binding the re-seal uses too (PCR 12 + the signed PCR 11 policy).
        self.tokens = {"0": {"type": "systemd-recovery", "keyslots": ["0"]},
                       "1": {"type": "systemd-tpm2", "keyslots": ["1"], "binding": self.TPM2_BINDING, "sealed": "install"}}
        self.seals = 0
        self.calls = []

    def _key_from(self, args, flag):
        for arg in args:
            if arg.startswith(flag):
                return pathlib.Path(arg[len(flag):]).read_text()
        return None

    def opens(self, key):
        return key in self.slots.values()

    def __call__(self, args, input=None, capture_output=True, text=True, timeout=None, check=False):
        args = [str(a) for a in args]
        self.calls.append((args, input))
        self.order.append(args)
        step = " ".join(args[:2])
        if args[0] in self.fail or step in self.fail:
            return _done(1)
        if self.crash_at == step:
            raise KeyboardInterrupt(f"crash at {step}")
        if args[0] == "cryptsetup" and args[1] == "luksDump":
            return _done(0, json.dumps({"keyslots": {s: {} for s in self.slots}, "tokens": self.tokens}))
        if args[0] == "cryptsetup" and args[1] == "luksAddKey":
            old, new = self._key_from(args, "--key-file="), self._key_from(args, "--new-keyfile=")
            if not self.opens(old):
                return _done(2)
            slot = str(max(int(s) for s in self.slots) + 1)
            self.slots[slot] = new
            return _done()
        if args[0] == "cryptsetup" and args[1] == "token" and args[2] == "import":
            token_id = str(max([int(t) for t in self.tokens] + [-1]) + 1)
            self.tokens[token_id] = json.loads(input)
            return _done()
        if args[0] == "cryptsetup" and args[1] == "token" and args[2] == "remove":
            self.tokens.pop(args[args.index("--token-id") + 1], None)
            return _done()
        if args[0] == "cryptsetup" and args[1] == "luksKillSlot":
            if not self.opens(self._key_from(args, "--key-file=")):
                return _done(2)
            self.slots.pop(args[-1], None)
            return _done()
        if args[0] == "cryptsetup" and args[1] == "open" and "--test-passphrase" in args:
            return _done(0 if input is not None and self.opens(input) else 2)
        if args[0] == "systemd-cryptenroll":
            # As systemd-cryptenroll does: enroll first, and when a TPM2 slot with the same
            # binding is already there, print "This PCR set is already enrolled, executing no
            # operation", keep it and wipe nothing; then --wipe-slot=tpm2 wipes the others.
            new_token = None
            if any(a.startswith("--tpm2-device") for a in args):
                if self._key_from(args, "--unlock-key-file=") is not None and not self.opens(self._key_from(args, "--unlock-key-file=")):
                    return _done(1)
                binding = tuple(sorted(a for a in args if a.startswith(("--tpm2-pcrs=", "--tpm2-public-key-pcrs="))))
                if any(t["type"] == "systemd-tpm2" and tuple(sorted(t.get("binding") or ())) == binding
                       for t in self.tokens.values()):
                    return _done()
                self.seals += 1
                slot = str(max([int(s) for s in self.slots] + [-1]) + 1)
                self.slots[slot] = "<tpm2>"
                new_token = str(max([int(t) for t in self.tokens] + [-1]) + 1)
                self.tokens[new_token] = {"type": "systemd-tpm2", "keyslots": [slot], "binding": binding,
                                          "sealed": f"reseal-{self.seals}"}
            if "--wipe-slot=tpm2" in args:
                for token_id, token in list(self.tokens.items()):
                    if token["type"] == "systemd-tpm2" and token_id != new_token:
                        for slot in token["keyslots"]:
                            self.slots.pop(slot, None)
                        del self.tokens[token_id]
            return _done()
        return _done()


class FakeQuota:
    def __init__(self, mode="squota"):
        self.current = mode
        self.ensured = []

    def mode(self, var="/var", **_):
        return self.current


def make_disk(test, service, luks, *, encrypted=True, key=TEST_KEY, users=None, store=True):
    """A DiskProtection on temp paths; /dev/mapper/var -> dm-0 with one slave when encrypted."""
    import appmage_disk_protection as shared
    from appmage_dbus_server import disk_protection

    temp = tempfile.TemporaryDirectory()
    test.addCleanup(temp.cleanup)
    root = pathlib.Path(temp.name)
    dp = disk_protection.DiskProtection(service, run=luks, users=users)
    dp.var_root = str(root / "var")
    dp.scratch_root = root / "run/appmage"
    dp.lock_dir = root / "run/appmage/disk-protection"
    dp.mapper = root / "dev/mapper/var"
    dp.sys_block = root / "sys/class/block"
    dp.installed_marker = root / "var/lib/appmage/installed.json"
    dp.quota = FakeQuota()
    (root / "dev/mapper").mkdir(parents=True)
    if encrypted:
        (root / "dev/dm-0").write_text("")
        os.symlink(root / "dev/dm-0", dp.mapper)
        (dp.sys_block / "dm-0/slaves/nvme0n1p3").mkdir(parents=True)
        if store:
            shared.store_recovery_key(dp.var_root, key)
        shared.write_state(dp.var_root, shared.installed_state(True))
    # chown to root is attempted and allowed to fail on a host; keep it quiet.
    patch = mock.patch.object(shared.os, "chown", lambda *a, **k: None)
    patch.start()
    test.addCleanup(patch.stop)
    return dp, temp
