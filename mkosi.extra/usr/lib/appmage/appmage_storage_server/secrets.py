import json, os, pathlib, subprocess, tempfile
from .store import ROOT
from .schemas import ACCOUNT_ID


class SecretStore:
    def __init__(self, root=ROOT, runtime=None, required_uid=0,
                 kind="storage", directory="secrets"):
        self.root = pathlib.Path(root)
        if runtime is not None:
            self.runtime = pathlib.Path(runtime)
        elif pathlib.Path("/run/appmage/storage").is_dir() or (pathlib.Path("/run").is_dir() and os.access("/run", os.W_OK)):
            self.runtime = pathlib.Path("/run/appmage/storage")
        else:
            self.runtime = self.root / "runtime"
        self.required_uid = int(required_uid)
        self.kind, self.directory = str(kind), str(directory)
    def _path(self, account_id, create=True):
        if not ACCOUNT_ID.fullmatch(account_id): raise ValueError("invalid account identifier")
        directory=self.root/self.directory
        if create: directory.mkdir(parents=True, exist_ok=True, mode=0o700); os.chmod(directory,0o700)
        return directory/f"{account_id}.cred"
    def put(self, account_id, secret):
        self.runtime.mkdir(parents=True, exist_ok=True, mode=0o700); os.chmod(self.runtime,0o700)
        fd, plain=tempfile.mkstemp(prefix="secret.",dir=self.runtime); os.fchmod(fd,0o600)
        output=self._path(account_id); temporary=output.with_suffix(".new")
        try:
            with os.fdopen(fd,"w") as stream: fd=-1; json.dump(secret,stream,separators=(",",":")); stream.flush(); os.fsync(stream.fileno())
            subprocess.run(["systemd-creds","encrypt","--with-key=host",f"--name=appmage-{self.kind}-{account_id}",plain,temporary],check=True,capture_output=True,text=True,timeout=15)
            os.chmod(temporary,0o600); os.replace(temporary,output)
        finally:
            if fd>=0: os.close(fd)
            pathlib.Path(plain).unlink(missing_ok=True); temporary.unlink(missing_ok=True)
    def materialize(self, account_id):
        self.runtime.mkdir(parents=True,exist_ok=True,mode=0o700)
        fd, plain=tempfile.mkstemp(prefix="decrypted.",dir=self.runtime); os.close(fd); os.chmod(plain,0o600)
        try:
            encrypted=self._path(account_id,create=False); info=encrypted.stat()
            if not encrypted.is_file() or info.st_uid!=self.required_uid or (info.st_mode & 0o777)!=0o600: raise ValueError("invalid encrypted credential permissions")
            subprocess.run(["systemd-creds","decrypt",f"--name=appmage-{self.kind}-{account_id}",encrypted,plain],check=True,capture_output=True,text=True,timeout=15)
            return pathlib.Path(plain)
        except Exception:
            pathlib.Path(plain).unlink(missing_ok=True); raise
    def get(self, account_id):
        plain=self.materialize(account_id)
        try: return json.loads(plain.read_text(encoding="utf-8"))
        finally: plain.unlink(missing_ok=True)
    def delete(self, account_id): self._path(account_id, create=False).unlink(missing_ok=True)
