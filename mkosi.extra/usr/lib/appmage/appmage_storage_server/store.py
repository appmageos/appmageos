import json, os, pathlib, tempfile, threading, time, uuid
from .schemas import ACCOUNT_ID
from appmage_dbus_server import owner_identity

ROOT = pathlib.Path("/var/lib/appmage/storage")


OTHER_OWNER = "account-other-owner"  # the reason Settings puts in words


class OtherOwner(ValueError):
    """A record names a storage account of another person."""


def shown(store, record):
    """RECORD as its readers see it: why it can't run comes before what it last did."""
    try:
        account_for(store, record)
    except OtherOwner:
        return {**record, "reason": OTHER_OWNER}
    except Exception:  # noqa: BLE001 - a missing account has its own reasons
        pass
    return record


def account_for(store, record):
    """The storage account a drive, sync policy or backup names: always one of the same owner."""
    account = store.get(record["accountId"])
    owner = (record.get("ownerUid"), record.get("ownerUuid"))
    if owner[0] is None or (account.get("ownerUid"), account.get("ownerUuid")) != owner:
        raise OtherOwner("the storage account belongs to someone else")
    return account


class AccountStore:
    def __init__(self, root=ROOT): self.root, self.lock = pathlib.Path(root), threading.RLock()
    def _dir(self, create=True):
        path = self.root / "accounts"
        if create: path.mkdir(parents=True, exist_ok=True, mode=0o700); os.chmod(path, 0o700)
        return path
    def _write(self, record):
        directory = self._dir(); fd, temp = tempfile.mkstemp(prefix=".account.", dir=directory)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w") as out: fd = -1; json.dump(record, out, sort_keys=True, separators=(",", ":")); out.write("\n"); out.flush(); os.fsync(out.fileno())
            dest = directory / f"{record['accountId']}.json"
            os.replace(temp, dest)
            try:
                dir_fd = os.open(str(directory), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
                try: os.fsync(dir_fd)
                finally: os.close(dir_fd)
            except OSError: pass
        finally:
            if fd >= 0: os.close(fd)
            pathlib.Path(temp).unlink(missing_ok=True)
    def create(self, public):
        """A new account; its identifier is made here."""
        return self._add(public, str(uuid.uuid4()))
    def create_with_id(self, public, account_id):
        """The mirror of the owner's Online Account, under that account's own identifier. Only an
        unused identifier, or the same owner's record, which it renews."""
        if not ACCOUNT_ID.fullmatch(str(account_id)): raise ValueError("invalid account identifier")
        with self.lock:
            if os.path.lexists(self._dir() / f"{account_id}.json"):
                existing = self.get(account_id)
                if not owner_identity.owns(existing, public["ownerUid"]): raise ValueError("this account identifier is in use")
            return self._add(public, str(account_id))
    def restore(self, record):
        """Puts back a record whose renewal did not finish."""
        with self.lock: self._write(record)
    def _add(self, public, account_id):
        now = int(time.time()*1000); record = {**public, "schemaVersion": 1, "accountId": account_id, "revision": 1,
            "health": "validating", "reason": "validation-pending", "capabilities": {}, "createdAt": now, "updatedAt": now}
        owner_identity.stamp(record)
        with self.lock: self._write(record)
        return record
    def get(self, account_id):
        if not isinstance(account_id, str) or not ACCOUNT_ID.fullmatch(account_id): raise ValueError("invalid account identifier")
        path = self._dir(create=False) / f"{account_id}.json"
        try:
            record = json.loads(path.read_text())
        except Exception:
            try:
                corrupt_path = path.with_name(f"{path.name}.corrupt.{int(time.time()*1000)}")
                path.rename(corrupt_path)
            except OSError: pass
            raise ValueError("invalid account record")
        if record.get("accountId") != account_id: raise ValueError("invalid account record")
        return record
    def list(self):
        result=[]
        for path in self._dir().glob("*.json"):
            if ".corrupt." in path.name: continue
            try: result.append(self.get(path.stem))
            except (OSError, ValueError, json.JSONDecodeError): pass
        return sorted(result, key=lambda x: x["createdAt"])
    def update(self, account_id, **changes):
        allowed={"health","reason","capabilities","validatedAt"}
        if set(changes)-allowed: raise ValueError("unsupported account field")
        with self.lock:
            record=self.get(account_id); record.update(changes); record["revision"]+=1; record["updatedAt"]=int(time.time()*1000); self._write(record); return record
    def delete(self, account_id):
        self.get(account_id); (self._dir()/f"{account_id}.json").unlink()
