"""Scan large uncompressed Podman exports in complete, independently scannable tar groups.

Only the root worker supplies paths. No member is extracted and no name in
the archive is resolved on the host. Never split file contents across scans.
"""
import hashlib
from contextlib import ExitStack
import shutil
import tarfile
from appmage_storage_server.box_archives import export_directory

_BLOCK = tarfile.BLOCKSIZE
_END = bytes(2 * _BLOCK)
_METADATA = (tarfile.XHDTYPE, tarfile.GNUTYPE_LONGNAME, tarfile.GNUTYPE_LONGLINK)
_MAX_METADATA = 1024 * 1024


def _check_pax(data):
    # A size override, global record or sparse map changes how readers
    # interpret boundaries. Only accept ordinary local metadata.
    offset = 0
    while offset < len(data):
        space = data.find(b" ", offset, offset + 9)
        if space <= offset or not data[offset:space].isdigit():
            raise ValueError
        end = offset + int(data[offset:space])
        if end <= space + 2 or end > len(data) or data[end - 1] != 10:
            raise ValueError
        key, sep, value = data[space + 1:end - 1].partition(b"=")
        if not sep or key not in (b"path", b"linkpath", b"mtime", b"atime", b"ctime", b"uid",
                                  b"gid", b"uname", b"gname") or b"\0" in value:
            raise ValueError
        offset = end


def _entry(stream, digest, cancelled):
    prefix = bytearray()
    extensions = set()
    while True:
        header = stream.read(_BLOCK)
        if len(header) != _BLOCK:
            raise ValueError
        digest.update(header)
        if not any(header):
            if prefix or stream.read(_BLOCK) != bytes(_BLOCK):
                raise ValueError
            digest.update(bytes(_BLOCK))
            while data := stream.read(1024 * 1024):
                if cancelled():
                    raise InterruptedError
                if len(data) % _BLOCK or any(data):
                    raise ValueError
                digest.update(data)
            return None
        info = tarfile.TarInfo.frombuf(header, "utf-8", "surrogateescape")
        if info.size < 0:
            raise ValueError
        length = (info.size + _BLOCK - 1) // _BLOCK * _BLOCK
        prefix.extend(header)
        if info.type not in _METADATA:
            if info.type not in (tarfile.REGTYPE, tarfile.AREGTYPE):
                if info.size or info.type not in (tarfile.DIRTYPE, tarfile.SYMTYPE, tarfile.LNKTYPE):
                    raise ValueError
            return prefix, length
        if info.type in extensions or len(prefix) + length > _MAX_METADATA:
            raise ValueError
        extensions.add(info.type)
        extra = stream.read(length)
        if len(extra) != length:
            raise ValueError
        if info.type == tarfile.XHDTYPE:
            _check_pax(extra[:info.size])
        digest.update(extra)
        prefix.extend(extra)


def scan_export(source, *, scratch, limit, max_entries, scan, cancelled):
    """Return a detection or the exact digest to check again during release."""
    digest = hashlib.sha256()
    entries = grouped = 0
    with ExitStack() as stack, source.open("rb") as stream:
        tmp, _ = export_directory(stack, scratch)
        path = tmp / "group.tar"
        if shutil.disk_usage(tmp).free < limit + 512 * 1024**2:
            raise RuntimeError("insufficient-box-recovery-space")
        with path.open("xb") as group:
            def submit():
                group.write(_END)
                group.flush()
                result = scan([path])
                if result.returncode not in (0, 1):
                    raise RuntimeError("security-scanner-unavailable-or-failed")
                group.seek(0)
                group.truncate()
                return result

            try:
                while True:
                    if cancelled():
                        raise InterruptedError
                    entry = _entry(stream, digest, cancelled)
                    if entry is None:
                        if not entries:
                            raise ValueError
                        result = submit()
                        return result, None if result.returncode else digest.hexdigest()
                    entries += 1
                    if entries > max_entries:
                        raise RuntimeError("security-scan-budget-exceeded")
                    header, length = entry
                    size = len(header) + length + len(_END)
                    if size > limit:
                        raise RuntimeError("security-scan-file-too-large")
                    if group.tell() + size > limit or grouped >= 2048:
                        result = submit()
                        grouped = 0
                        if result.returncode:
                            return result, None
                    grouped += 1
                    group.write(header)
                    while length:
                        if cancelled():
                            raise InterruptedError
                        chunk = stream.read(min(1024 * 1024, length))
                        if not chunk:
                            raise ValueError
                        group.write(chunk)
                        digest.update(chunk)
                        length -= len(chunk)
            except (ValueError, tarfile.TarError, OverflowError):
                raise RuntimeError("invalid-box-archive") from None
