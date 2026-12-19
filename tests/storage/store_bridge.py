"""Test-only adapter from the signed Store fixture to the device worker.

Use temporary private roots and fixture identities. The parent computes the
signed verity measurement in userspace. Here check the content hash on every
read instead of requiring a host filesystem with kernel verity enabled.
"""
import hashlib
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import app_images as images


def main(root, home, identity, action, payload):
    account = SimpleNamespace(uid=os.geteuid(), identity=UUID(identity))
    images.app_content.ROOT = Path(root)
    images.ROOT_UID = images.app_content.ROOT_UID = account.uid
    images.active_account = lambda uid, bus: account if uid == account.uid else None
    images.store_roots = lambda uid: [str(Path(home) / "appmage/apps")]
    operation, grant = images.content_request(payload, account)

    def measure(fd):
        data = os.pread(fd, grant.obj.size + 1, 0)
        if hashlib.sha256(data).hexdigest() == grant.obj.sha256:
            return grant.verification
        return None

    images.measure_verity = measure
    images._seal_content = lambda fd: None
    if action == "read":
        with images.approved_image(account, grant, None) as fd:
            sys.stdout.buffer.write(os.pread(fd, grant.obj.size, 0))
    else:
        sys.stdout.write(images.change_content(account, operation, grant, None))


if __name__ == "__main__":
    main(*sys.argv[1:])
