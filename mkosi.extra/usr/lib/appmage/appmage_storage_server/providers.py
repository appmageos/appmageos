import configparser, json, os, pathlib, subprocess, tempfile, time, uuid
from .store import AccountStore
from .secrets import SecretStore


def classify_provider_error(error):
    text=str(getattr(error,"stderr","") or "").lower()
    if "accessdenied" in text or "access denied" in text or "403" in text:
        operation=next((name for name in ("putobject","headobject","deleteobject","listobjectsv2","createbucket") if name in text),"request")
        return f"access-denied-{operation}"
    if "nosuchbucket" in text or "bucket not found" in text or "404" in text:return "bucket-missing"
    if "endpoint" in text or "no such host" in text or "connection" in text:return "endpoint-unavailable"
    if "directory not found" in text:return "root-missing"
    return "provider-error"


def rclone_config(account, credentials):
    parser=configparser.ConfigParser(interpolation=None)
    if account["provider"] in {"s3","backblaze-b2"}:
        config={"type":"s3","provider":"Other","env_auth":"false","access_key_id":credentials["accessKeyId"],
                "secret_access_key":credentials["secretAccessKey"],"endpoint":account["endpoint"],"region":account["region"],
                "no_check_bucket":"true"}
    elif account["provider"]=="google-drive":
        config={"type":"drive","scope":"drive","token":json.dumps(credentials["token"],separators=(",",":")),
                "client_id":credentials["clientId"],"client_secret":credentials["clientSecret"]}
        if account.get("rootId"): config["root_folder_id"]=account["rootId"]
    elif account["provider"]=="microsoft-drive":
        config={"type":"onedrive","token":json.dumps(credentials["token"],separators=(",",":")),"client_id":credentials["clientId"],
                "drive_id":account["driveId"],"drive_type":account["driveType"]}
        if credentials.get("clientSecret"): config["client_secret"]=credentials["clientSecret"]
        if account.get("rootId"): config["root_folder_id"]=account["rootId"]
    else: raise ValueError("unsupported provider")
    parser["remote"]=config
    from io import StringIO
    stream=StringIO(); parser.write(stream); return stream.getvalue()


def validate_s3(account_id, update, store=None, secrets=None):
    store, secrets = store or AccountStore(), secrets or SecretStore()
    account=store.get(account_id); secret_path=secrets.materialize(account_id)
    config_path=None
    try:
        credentials=json.loads(secret_path.read_text())
        fd, name=tempfile.mkstemp(prefix="rclone.",suffix=".conf",dir=secret_path.parent); config_path=pathlib.Path(name)
        with os.fdopen(fd,"w") as stream: stream.write(rclone_config(account,credentials))
        config_path.chmod(0o600); remote=f"remote:{account['bucket']}/{account['prefix']}".rstrip("/")
        update(phase="provider-list",progress=25,message="Checking storage root.")
        subprocess.run(["rclone","lsjson",remote,"--config",str(config_path),"--max-depth","1","--no-mimetype","--no-modtime"],check=True,capture_output=True,text=True,timeout=30)
        update(phase="provider-quota",progress=70,message="Checking provider capabilities.")
        about=subprocess.run(["rclone","about",remote,"--config",str(config_path),"--json"],check=False,capture_output=True,text=True,timeout=30)
        capabilities={"list":True,"read":False,"write":False,"delete":False,"objectStorage":True,"checksums":True,"quota":about.returncode==0}
        probe_reason="limited-permissions"
        sentinel=f"{remote}/.appmage-validation/{uuid.uuid4()}"
        try:
            subprocess.run(["rclone","rcat",sentinel,"--config",str(config_path)],input="",check=True,capture_output=True,text=True,timeout=30)
            capabilities["write"]=True
            subprocess.run(["rclone","cat",sentinel,"--config",str(config_path)],check=True,capture_output=True,timeout=30)
            capabilities["read"]=True
            subprocess.run(["rclone","deletefile",sentinel,"--config",str(config_path)],check=True,capture_output=True,text=True,timeout=30)
            capabilities["delete"]=True
        except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as probe_error:
            probe_reason="provider-timeout" if isinstance(probe_error,subprocess.TimeoutExpired) else classify_provider_error(probe_error)
            if capabilities["write"]:
                subprocess.run(["rclone","deletefile",sentinel,"--config",str(config_path)],check=False,capture_output=True,text=True,timeout=15)
        health="usable" if all(capabilities[key] for key in ("read","write","delete")) else "degraded"
        store.update(account_id,health=health,reason="validated" if health=="usable" else f"limited-permissions:{probe_reason}",capabilities=capabilities,validatedAt=int(time.time()*1000))
        return True
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError, OSError, ValueError, KeyError, json.JSONDecodeError) as error:
        reason="provider-timeout" if isinstance(error,subprocess.TimeoutExpired) else "provider-validation-failed"
        store.update(account_id,health="offline" if reason=="provider-timeout" else "permission-denied",reason=reason,capabilities={})
        raise RuntimeError(reason) from None
    finally:
        secret_path.unlink(missing_ok=True)
        if config_path: config_path.unlink(missing_ok=True)


def validate_cloud(account_id, update, store=None, secrets=None):
    store,secrets=store or AccountStore(),secrets or SecretStore(); account=store.get(account_id); plain=secrets.materialize(account_id); config_path=None
    try:
        credentials=json.loads(plain.read_text()); fd,name=tempfile.mkstemp(prefix="rclone.",suffix=".conf",dir=plain.parent); config_path=pathlib.Path(name)
        with os.fdopen(fd,"w") as stream: stream.write(rclone_config(account,credentials))
        config_path.chmod(0o600); remote="remote:"
        update(phase="provider-list",progress=25,message="Checking cloud drive root.")
        subprocess.run(["rclone","lsjson",remote,"--config",str(config_path),"--max-depth","1","--no-mimetype","--no-modtime"],check=True,capture_output=True,text=True,timeout=45)
        capabilities={"list":True,"read":False,"write":False,"delete":False,"objectStorage":False,"checksums":False,"quota":False}
        sentinel=f"{remote}.appmage-validation/{uuid.uuid4()}"
        subprocess.run(["rclone","rcat",sentinel,"--config",str(config_path)],input="",check=True,capture_output=True,text=True,timeout=45); capabilities["write"]=True
        subprocess.run(["rclone","cat",sentinel,"--config",str(config_path)],check=True,capture_output=True,timeout=45); capabilities["read"]=True
        subprocess.run(["rclone","deletefile",sentinel,"--config",str(config_path)],check=True,capture_output=True,text=True,timeout=45); capabilities["delete"]=True
        store.update(account_id,health="usable",reason="validated",capabilities=capabilities,validatedAt=int(time.time()*1000)); return True
    except (subprocess.TimeoutExpired,subprocess.CalledProcessError,OSError,ValueError,KeyError,json.JSONDecodeError) as error:
        reason="provider-timeout" if isinstance(error,subprocess.TimeoutExpired) else "provider-validation-failed"
        store.update(account_id,health="offline" if reason=="provider-timeout" else "permission-denied",reason=reason,capabilities={}); raise RuntimeError(reason) from None
    finally:
        plain.unlink(missing_ok=True)
        if config_path: config_path.unlink(missing_ok=True)
