"""Which container images on this computer are AppMageOS itself (cloud-try-compute-pool.md, "Our own container image").

A container of such an image is started by our own first program and may start containers of its own, so the record is
written here and nowhere else. A caller names only a version. Root fetches the small description of that release from this
computer's own portal and records the fingerprint in it, but only when the release key signed it. The image itself is never
read here: Incus computes an image's fingerprint from its content, so an image that is not the signed one does not match.
"""
import json
import os
import pathlib
import re
import tempfile
from datetime import datetime, timezone

import dbus

from appmage_dbus_server import signed_artifacts, subsystems

RECORD = pathlib.Path("/var/lib/appmage/own-container-images.json")  # read by the server: machines/own-images.js
VERSION = re.compile(r"[0-9]{1,4}(\.[0-9]{1,4}){1,3}(-[a-z0-9]{1,16}(\.[0-9]{1,4})?)?")
DIGEST = re.compile(r"[0-9a-f]{64}")
FILE = re.compile(r"[a-z0-9][a-z0-9._-]{0,127}")
KEEP = 2  # the image in use and the next one
UNVERIFIED = "This image could not be verified, so it is not used."


def _error(message, name):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


def _artifact(value):
    good = (isinstance(value, dict) and FILE.fullmatch(str(value.get("file") or ""))
            and DIGEST.fullmatch(str(value.get("sha256") or "")) and type(value.get("size")) is int and value["size"] > 0)
    if not good:
        raise signed_artifacts.SignedArtifactError("the signed description names no image")
    return {"file": value["file"], "sha256": value["sha256"], "size": value["size"]}


class OwnImageOperations:
    def __init__(self, service):
        self.service = service

    @staticmethod
    def _read():
        """(recorded images, fingerprints taken off for good, highest release sequence ever recorded). Raises when the
        record is there and not readable: starting an empty one would bring back what was taken off."""
        try:
            record = json.loads(RECORD.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return [], [], 0
        images, withdrawn, highest = record["images"], record["withdrawn"], record["highestRelease"]
        if type(highest) is not int or not isinstance(withdrawn, list) or not all(
                DIGEST.fullmatch(image["fingerprint"]) and type(image["releaseSequence"]) is int for image in images):
            raise ValueError("the record of our own container images is damaged")
        return images, withdrawn, highest

    @staticmethod
    def _write(images, withdrawn, highest):
        fd, temporary = tempfile.mkstemp(prefix=".own-container-images.", dir=RECORD.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as output:
                json.dump({"images": images, "withdrawn": withdrawn, "highestRelease": highest}, output, indent=2)
                os.fchmod(output.fileno(), 0o644)  # every session reads it
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, RECORD)
        except BaseException:
            pathlib.Path(temporary).unlink(missing_ok=True)
            raise

    def _signed(self, version):
        name = "container.json"
        base = subsystems.artifacts_base(f"public/updates/releases/{version}", "Images are")
        with tempfile.TemporaryDirectory(prefix="appmage-own-image-") as folder:
            folder = pathlib.Path(folder)
            for part in (name, f"{name}.sig"):
                subsystems.download_resumable(f"{base}/{part}", folder / part)
            signed = signed_artifacts.verify(folder / name, folder / f"{name}.sig", "container-image", version=version)
        files = {part: _artifact(signed["artifacts"].get(part)) for part in ("metadata", "rootfs")}
        if not DIGEST.fullmatch(signed["fingerprint"]):
            raise signed_artifacts.SignedArtifactError("the signed description names no image")
        return {"version": version, "fingerprint": signed["fingerprint"], "releaseSequence": signed["releaseSequence"], **files}

    def record(self, version, sender):
        version = str(version)
        if not VERSION.fullmatch(version):
            raise _error("That is not a version of AppMageOS.", "InvalidArgument")
        try:
            images, withdrawn, highest = self._read()
            image = self._signed(version)
            if image["fingerprint"] in withdrawn:
                raise signed_artifacts.SignedArtifactError("this image was taken off the list")
            known = any(one["fingerprint"] == image["fingerprint"] for one in images)
            # The running release is a floor too: a new host has no record yet, and doesn't know what was taken back before.
            if image["releaseSequence"] < max(highest, signed_artifacts.image_sequence()) and not known:  # going back to the one still on the list is fine
                raise signed_artifacts.SignedArtifactError("this image is older than one recorded before", "older")
            entry = {"fingerprint": image["fingerprint"], "release": version, "releaseSequence": image["releaseSequence"],
                     "checkedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
            others = [one for one in images if one["fingerprint"] != entry["fingerprint"]]
            self._write(sorted([*others, entry], key=lambda one: one["releaseSequence"])[-KEEP:], withdrawn,
                        max(highest, entry["releaseSequence"]))
        except Exception as error:
            self.service.log.exception("The container image %s was not recorded; nothing was changed", version)
            if isinstance(error, signed_artifacts.SignedArtifactError):
                raise _error(UNVERIFIED, "NotVerified") from error
            raise _error("The image could not be checked.", "ImageCheckFailed") from error
        return json.dumps(image)

    def forget(self, fingerprint, sender):
        """Take an image off for good: nothing new is made from it as ours. A container that was made from it before keeps
        its settings, so whoever takes an image off because it is unsafe ends those containers too."""
        fingerprint = str(fingerprint)
        if not DIGEST.fullmatch(fingerprint):
            raise _error("An image is named by its full fingerprint.", "InvalidArgument")
        try:
            images, withdrawn, highest = self._read()
            self._write([one for one in images if one["fingerprint"] != fingerprint], sorted({*withdrawn, fingerprint}), highest)
        except Exception as error:
            self.service.log.exception("The container image was not taken off the list")
            raise _error("The list of images could not be changed.", "ImageCheckFailed") from error
        return json.dumps({"forgotten": fingerprint})
