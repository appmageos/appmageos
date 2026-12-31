"""Subsystem domain operations for Root1.

The D-Bus decorators intentionally remain on RootService.  This module owns
the implementation so it can be tested without registering a system-bus name.
"""

import hashlib
import http.client
import json
import os
import pathlib
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

import dbus

from appmage_dbus_server import extension_use, signed_artifacts, system_config

ARCHIVE = pathlib.Path("/var/lib/appmage/subsystems/archive")
ACCEPTED = pathlib.Path("/var/lib/appmage/subsystems/accepted.json")
UNVERIFIED = "This extension could not be verified, so it was not installed."


DOWNLOAD_ATTEMPTS = 5
RETRY_SLEEP = time.sleep


def _strong_validator(headers):
    etag = (headers.get("ETag") or "") if headers is not None else ""
    if etag and not etag.startswith("W/"):
        return etag
    return (headers.get("Last-Modified") or "") if headers is not None else ""


def download_resumable(url, path, attempts=DOWNLOAD_ATTEMPTS):
    """Download url into path, resuming after a dropped connection with
    Range + If-Range instead of restarting a multi-hundred-MB image. A 200
    answer to a ranged request (Range ignored, or the object changed so
    If-Range failed) or a 416 rewrites the file from zero. The caller still
    verifies the SHA-256 from the signed payload metadata."""
    # verified-by: the caller (download_and_stage, own_images), before anything it fetched is read or moved
    path = pathlib.Path(path)
    validator = ""
    last_error = None
    for attempt in range(attempts):
        have = path.stat().st_size if path.exists() else 0
        headers = {"User-Agent": "AppMageOS-rootd/1"}
        if have and validator:
            headers["Range"] = f"bytes={have}-"
            headers["If-Range"] = validator
        else:
            have = 0
        request = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                status = getattr(response, "status", None) or 200
                response_headers = getattr(response, "headers", None)
                if status == 206:
                    content_range = (response_headers.get("Content-Range") or "") if response_headers is not None else ""
                    match = re.fullmatch(r"bytes (\d+)-\d+/(\d+|\*)", content_range.strip())
                    if not match or int(match.group(1)) != have:
                        raise ValueError(f"unexpected Content-Range {content_range!r} for offset {have}")
                    mode = "ab"
                else:
                    validator = _strong_validator(response_headers)
                    mode = "wb"
                declared = (response_headers.get("Content-Length") or "") if response_headers is not None else ""
                received = 0
                with path.open(mode) as output:
                    while chunk := response.read(1024 * 1024):
                        output.write(chunk)
                        received += len(chunk)
                    output.flush()
                    os.fsync(output.fileno())
                # http.client returns a short body without raising when the
                # connection drops; treat it as the interruption it is.
                if declared.isdigit() and received != int(declared):
                    raise http.client.IncompleteRead(b"", int(declared) - received)
            return
        except urllib.error.HTTPError as error:
            if error.code != 416:
                raise
            last_error = error
            validator = ""  # stale partial: start over
            path.write_bytes(b"")
        except (urllib.error.URLError, OSError, http.client.HTTPException, ValueError) as error:
            last_error = error
            if isinstance(error, ValueError):
                validator = ""
            RETRY_SLEEP(min(30, 2 ** attempt))
    raise OSError(f"download failed after {attempts} attempts: {last_error}")


def valid_subsystem_id(value):
    if not isinstance(value, str):
        return False
    text = str(value)
    return text not in ("android", "windows") and re.fullmatch(r"[a-z0-9][a-z0-9-]*", text) is not None


def artifacts_base(folder="subsystems", what="Extensions are"):
    """Where signed artifacts are fetched from: the computer's own portal, never an address from a caller.
    The signature decides what is accepted; https keeps the request private and intact."""
    portal = system_config.resolve_portal_url().rstrip("/")
    if not portal.startswith("https://") and not signed_artifacts.DEV_MODE_MARKER.exists():
        raise ValueError(f"{what} only fetched over https.")
    return f"{portal}/artifacts/{folder}"


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


class SubsystemOperations:
    def __init__(self, service):
        self.service = service

    def validate(self, subsystem):
        value = str(subsystem)
        if not valid_subsystem_id(value):
            raise dbus.exceptions.DBusException(
                "Unsupported subsystem.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        return value

    @staticmethod
    def _accepted():
        """{extension: highest releaseSequence activated on this computer}"""
        try:
            record = json.loads(ACCEPTED.read_text(encoding="utf-8"))
            return {k: v for k, v in record.items() if type(v) is int} if isinstance(record, dict) else {}
        except (OSError, ValueError):
            return {}

    def _accept(self, subsystem, sequence):
        record = {**self._accepted(), subsystem: sequence}
        fd, temporary = tempfile.mkstemp(prefix=".accepted.", dir=ACCEPTED.parent)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(record, output)
        os.replace(temporary, ACCEPTED)

    def download_and_stage(self, subsystem):
        """Put a verified extension in the archive, the only place activation takes it from.

        The signed description comes first and names the image's size and SHA-256; nothing is
        decompressed or replaced before both match. A failure leaves the archive as it was."""
        subsystem = self.validate(subsystem)
        base = artifacts_base()
        ARCHIVE.mkdir(mode=0o700, parents=True, exist_ok=True)
        description, image = f"appmage-{subsystem}.payload.json", f"appmage-{subsystem}.raw.zst"
        with tempfile.TemporaryDirectory(prefix=".staging.", dir=ARCHIVE) as staging:
            staging = pathlib.Path(staging)
            for name in (description, f"{description}.sig"):
                download_resumable(f"{base}/{name}", staging / name)
            signed = signed_artifacts.verify(
                staging / description, staging / f"{description}.sig", "extension",
                floor=self._accepted().get(subsystem, 0), subsystem=subsystem)
            raw = signed["artifacts"].get("raw")
            if (not isinstance(raw, dict) or raw.get("file") != image
                    or not re.fullmatch(r"[0-9a-f]{64}", str(raw.get("sha256") or ""))):
                raise signed_artifacts.SignedArtifactError("the signed description names no image")
            download_resumable(f"{base}/{image}", staging / image)
            if ((staging / image).stat().st_size != raw.get("size")
                    or sha256_file(staging / image) != raw["sha256"]):
                raise signed_artifacts.SignedArtifactError("the image is not the signed one")
            subprocess.run(["zstd", "-q", "-t", str(staging / image)], check=True)
            for name in (image, description, f"{description}.sig"):
                os.replace(staging / name, ARCHIVE / name)
        self._accept(subsystem, signed["releaseSequence"])

    def _stage_and_enable(self, subsystem, error_name):
        subsystem = self.validate(subsystem)
        try:
            self.download_and_stage(subsystem)
            return self.service.run_helper("enable", subsystem, timeout=1800)
        except Exception as error:
            self.service.log.exception("Extension %s was not installed or updated; nothing was changed", subsystem)
            unverified = isinstance(error, signed_artifacts.SignedArtifactError)
            raise dbus.exceptions.DBusException(
                UNVERIFIED if unverified else str(error),
                name="org.appmage.Root1.Error.NotVerified" if unverified else error_name)

    def install(self, subsystem, sender):
        return self._stage_and_enable(subsystem, "org.appmage.Root1.Error.InstallFailed")

    def update(self, subsystem, sender):
        # Never disabled first: `systemd-sysext refresh` replaces a merged extension, and a failed
        # download or check leaves the working one in place.
        return self._stage_and_enable(subsystem, "org.appmage.Root1.Error.UpdateFailed")

    def uninstall(self, subsystem, sender):
        subsystem = self.validate(subsystem)
        try:
            return self.service.run_helper("uninstall", subsystem, timeout=120)
        except Exception as error:
            if isinstance(error, dbus.exceptions.DBusException) and error.get_dbus_name() in {f"org.appmage.Root1.Error.{reason}" for reason in extension_use.REASONS.values()}:
                raise
            raise dbus.exceptions.DBusException(
                str(error), name="org.appmage.Root1.Error.UninstallFailed"
            )
