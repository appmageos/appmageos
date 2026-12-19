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


ARCHIVE = pathlib.Path("/var/lib/appmage/subsystems/archive")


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


def valid_update_url(value):
    # Received over D-Bus from an already-polkit-authorized caller, but still
    # not implicitly trusted: download_and_stage() feeds this straight into
    # urllib requests, so reject anything that isn't a plain http(s) URL
    # (e.g. no file:// for local disclosure, no surprises).
    try:
        from urllib.parse import urlparse

        parsed = urlparse(str(value))
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    except Exception:
        return False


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

    def registry(self, update_url):
        request = urllib.request.Request(
            f"{update_url}/manifest.json", headers={"User-Agent": "AppMageOS-rootd/1"}
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            manifest = json.loads(response.read().decode("utf-8"))
        if (not isinstance(manifest, dict) or manifest.get("schemaVersion") != 1
                or not isinstance(manifest.get("subsystems"), list)):
            raise ValueError("Unsupported subsystem registry.")
        records = {}
        for item in manifest["subsystems"]:
            if not isinstance(item, dict) or not valid_subsystem_id(item.get("id")):
                continue
            if item["id"] in records:
                raise ValueError("Ambiguous subsystem registry.")
            records[item["id"]] = item
        return records

    def artifacts(self, subsystem, update_url):
        record = self.registry(update_url).get(subsystem)
        if not record:
            raise dbus.exceptions.DBusException(
                "Subsystem is not available in the artifact registry.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        # Archive names are part of the build and activation contract.
        # Registry URLs may point to a mirror, never to a local archive path.
        payload = f"appmage-{subsystem}.payload.json"
        image = f"appmage-{subsystem}.raw.zst"
        raw = (record.get("artifacts") or {}).get("raw", {})
        if record.get("payloadPath", payload) != payload or raw.get("file") != image:
            raise ValueError("Unexpected extension artifact name.")
        downloads = [(payload, record.get("payloadUrl") or f"{update_url}/{payload}", "payload"),
                     (image, raw.get("url") or f"{update_url}/{image}", "raw")]
        if any(not isinstance(url, str) or not valid_update_url(url) for _, url, _ in downloads):
            raise ValueError("Invalid extension artifact URL.")
        return downloads

    def download_and_stage(self, subsystem, update_url):
        downloads = self.artifacts(self.validate(subsystem), update_url)
        ARCHIVE.mkdir(parents=True, exist_ok=True)
        staged, metadata = [], None
        try:
            for name, url, artifact_type in downloads:
                fd, temporary = tempfile.mkstemp(prefix=f".{name}.", dir=ARCHIVE)
                os.close(fd)
                temporary_path = pathlib.Path(temporary)
                staged.append(temporary_path)
                download_resumable(url, temporary_path)
                if artifact_type == "payload":
                    metadata = json.loads(temporary_path.read_text())
                    if (
                        metadata.get("schemaVersion") != 1
                        or metadata.get("subsystem") != subsystem
                    ):
                        raise ValueError(
                            "Downloaded payload metadata does not match the requested subsystem."
                        )
                else:
                    expected = (
                        (metadata or {}).get("artifacts", {}).get(artifact_type, {})
                    )
                    if expected.get("file") != name or not expected.get("sha256"):
                        raise ValueError(
                            f"Payload metadata does not authenticate {name}."
                        )
                    if sha256_file(temporary_path) != expected["sha256"]:
                        raise ValueError(f"SHA-256 verification failed for {name}.")
                    subprocess.run(
                        ["zstd", "-q", "-t", str(temporary_path)], check=True
                    )
            # Leave the working archive untouched on download or verification failure.
            for item, (name, _, _) in zip(staged, downloads):
                os.replace(item, ARCHIVE / name)
        finally:
            for item in staged:
                item.unlink(missing_ok=True)

    def install(self, subsystem, update_url, sender):
        subsystem = self.validate(subsystem)
        if not valid_update_url(update_url):
            raise dbus.exceptions.DBusException(
                "Invalid update URL.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        self.service.authorize(
            sender, "org.appmage.subsystem.install", session_agent=True
        )
        try:
            self.download_and_stage(subsystem, update_url)
            return self.service.run_helper("enable", subsystem, timeout=1800)
        except Exception as error:
            raise dbus.exceptions.DBusException(
                str(error), name="org.appmage.Root1.Error.InstallFailed"
            )

    def update(self, subsystem, update_url, sender):
        subsystem = self.validate(subsystem)
        if not valid_update_url(update_url):
            raise dbus.exceptions.DBusException(
                "Invalid update URL.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        self.service.authorize(
            sender, "org.appmage.subsystem.install", session_agent=True
        )
        # Updating an immutable extension must not take a working subsystem
        # offline before the replacement is fully downloaded and verified.
        # systemd-sysext refresh handles replacing mounted extension images;
        # disabling first turns a transient download/verification failure into
        # an avoidable service outage.
        try:
            self.download_and_stage(subsystem, update_url)
            return self.service.run_helper("enable", subsystem, timeout=1800)
        except Exception as error:
            self.service.log.exception(
                "Subsystem update failed for %s; existing activation was left unchanged",
                subsystem,
            )
            raise dbus.exceptions.DBusException(
                str(error), name="org.appmage.Root1.Error.UpdateFailed"
            )

    def uninstall(self, subsystem, sender):
        subsystem = self.validate(subsystem)
        self.service.authorize(
            sender, "org.appmage.subsystem.install", session_agent=True
        )
        try:
            return self.service.run_helper("uninstall", subsystem, timeout=120)
        except Exception as error:
            raise dbus.exceptions.DBusException(
                str(error), name="org.appmage.Root1.Error.UninstallFailed"
            )
