import json
import re
import urllib.parse

# Backup eligibility is independent of the optional public image index.
BOX_HOME_PROFILES = frozenset(("ubuntu", "arch", "wine"))
BOX_HOME_HEADERS = {f"home-v1 {profile}\n".encode("ascii"): profile for profile in BOX_HOME_PROFILES}

ACCOUNT_ID = re.compile(r"^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-zA-Z._-]{1,128})$")
DRIVE_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
BUCKET = re.compile(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$")
REGION = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")


def normalize_prefix(value):
    parts = [part for part in str(value or "").strip("/").split("/") if part]
    if any(part in {".", ".."} or "\0" in part for part in parts): raise ValueError("invalid root prefix")
    if len("/".join(parts)) > 512: raise ValueError("root prefix is too long")
    return "/".join(parts)

def ignore_rules(value,allow_filter_signs=False):
    """Validate the portable glob subset shared by rclone/restic.

    Bare patterns are exclusions. When ``allow_filter_signs`` (rclone only,
    never restic), a rule may carry a leading ``"+ "`` / ``"- "`` sign so the
    quick home-sync allowlist (``+ /Documents/**`` … ``- **``) can be
    expressed; the sign is the only place a leading ``/`` is permitted.
    """
    if value is None:return []
    if not isinstance(value,list) or len(value)>128:raise ValueError("invalid ignore rules")
    result=[]
    for item in value:
        rule=str(item).strip()
        if not rule or len(rule)>512 or any(ch in rule for ch in "\0\r\n"):
            raise ValueError("invalid ignore rule")
        body=rule
        if allow_filter_signs and rule[:2] in ("+ ","- "):
            body=rule[2:].strip().lstrip("/")  # "/dir" anchors to the sync root
        elif rule[0] in {"+","-","!"}:
            raise ValueError("invalid ignore rule")
        elif rule.startswith("/"):
            raise ValueError("ignore rules must be relative")
        if any(part==".." for part in body.split("/")):
            raise ValueError("ignore rules must be relative")
        if rule not in result:result.append(rule)
    return result

def backup_schedule(value):
    """Normalize legacy presets and the bounded schedule-builder contract."""
    if isinstance(value,str):
        raw=value.strip()
        if raw.startswith("{"):
            try:value=json.loads(raw)
            except json.JSONDecodeError:raise ValueError("invalid backup schedule")
        elif raw in {"manual","daily","weekly"}:
            return {"mode":raw,**({"time":"02:00"} if raw!="manual" else {}),**({"weekdays":[0]} if raw=="weekly" else {})}
        else:raise ValueError("invalid backup schedule")
    if not isinstance(value,dict) or set(value)-{"mode","time","weekdays","every","unit"}:raise ValueError("invalid backup schedule")
    mode=str(value.get("mode",""));result={"mode":mode}
    if mode=="manual":return result
    if mode in {"daily","weekly"}:
        time_value=str(value.get("time","02:00"))
        if not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d",time_value):raise ValueError("invalid backup schedule time")
        result["time"]=time_value
        if mode=="weekly":
            weekdays=value.get("weekdays")
            if not isinstance(weekdays,list) or not weekdays or len(weekdays)>7 or any(isinstance(day,bool) or not isinstance(day,int) or day<0 or day>6 for day in weekdays):raise ValueError("invalid backup weekdays")
            result["weekdays"]=sorted(set(weekdays))
        return result
    if mode=="interval":
        every=value.get("every");unit=str(value.get("unit",""));limits={"hours":168,"days":90,"weeks":52}
        if isinstance(every,bool) or not isinstance(every,int) or not 1<=every<=limits.get(unit,0):raise ValueError("invalid backup interval")
        return {"mode":mode,"every":every,"unit":unit}
    raise ValueError("invalid backup schedule")


def s3_request(payload):
    allowed = {"accountId", "label", "provider", "endpoint", "region", "bucket", "prefix", "accessKeyId", "secretAccessKey"}
    if not isinstance(payload, dict) or set(payload) - allowed: raise ValueError("unsupported storage account field")
    provider = str(payload.get("provider", ""))
    if provider not in {"s3", "backblaze-b2"}: raise ValueError("unsupported provider")
    account_id = payload.get("accountId")
    if account_id is not None and not ACCOUNT_ID.fullmatch(str(account_id)):
        raise ValueError("invalid storage account identifier")
    label = str(payload.get("label", "")).strip()
    if not 1 <= len(label) <= 80: raise ValueError("invalid account label")
    endpoint = str(payload.get("endpoint", "")).rstrip("/")
    parsed = urllib.parse.urlsplit(endpoint)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("S3 endpoint must be an HTTPS origin")
    b2_host = re.fullmatch(r"s3\.([a-z0-9-]+)\.backblazeb2\.com", parsed.hostname or "")
    if provider == "backblaze-b2" and not b2_host:
        raise ValueError("invalid Backblaze B2 S3 endpoint")
    region = str(payload.get("region", "")).strip()
    # Backblaze encodes the region in the S3 endpoint host; accept an omitted
    # region rather than forcing the caller to duplicate it.
    if not region and b2_host:
        region = b2_host.group(1)
    bucket = str(payload.get("bucket", ""))
    if not REGION.fullmatch(region) or not BUCKET.fullmatch(bucket): raise ValueError("invalid S3 region or bucket")
    access, secret = str(payload.get("accessKeyId", "")), str(payload.get("secretAccessKey", ""))
    if not 3 <= len(access) <= 256 or not 8 <= len(secret) <= 512: raise ValueError("invalid S3 credential")
    result = {"label": label, "provider": provider, "endpoint": endpoint, "region": region,
             "bucket": bucket, "prefix": normalize_prefix(payload.get("prefix")),
             "accessKeyId": access, "secretAccessKey": secret}
    if account_id is not None:
        result["accountId"] = str(account_id)
    return result


def drive_request(payload):
    allowed = {"label", "accountId", "assignedUid", "assignmentMode", "assignedUids", "enabled", "cacheMode"}
    if not isinstance(payload, dict) or set(payload) - allowed:
        raise ValueError("unsupported cloud drive field")
    label = str(payload.get("label", "")).strip()
    account_id = str(payload.get("accountId", ""))
    legacy_uid=payload.get("assignedUid");mode=str(payload.get("assignmentMode","selected"))
    uids=payload.get("assignedUids",[legacy_uid] if legacy_uid is not None else [])
    if not 1 <= len(label) <= 80 or not ACCOUNT_ID.fullmatch(account_id):
        raise ValueError("invalid cloud drive identity")
    if mode not in {"selected","all-users"} or not isinstance(uids,list) or len(uids)>256:raise ValueError("invalid drive assignment")
    if mode=="selected" and not uids:raise ValueError("selected drive requires users")
    if any(isinstance(uid,bool) or not isinstance(uid,int) or not 1<=uid<=2_147_483_647 for uid in uids):raise ValueError("invalid assigned user")
    uids=list(dict.fromkeys(uids))
    cache_mode = str(payload.get("cacheMode", "full"))
    if cache_mode not in {"minimal", "writes", "full"}:
        raise ValueError("invalid cache mode")
    return {"label": label, "accountId": account_id, "assignmentMode":mode,"assignedUids":uids,
            "enabled": bool(payload.get("enabled", True)), "cacheMode": cache_mode}


def oauth_request(payload):
    common={"label","provider","token","rootId","driveId","driveType","clientId","clientSecret"}
    if not isinstance(payload,dict) or set(payload)-common: raise ValueError("unsupported OAuth storage field")
    provider=str(payload.get("provider","")); label=str(payload.get("label","")).strip()
    if provider not in {"google-drive","microsoft-drive"} or not 1<=len(label)<=80: raise ValueError("invalid OAuth storage account")
    token=payload.get("token")
    if not isinstance(token,dict) or set(token)-{"access_token","token_type","refresh_token","expiry"}: raise ValueError("invalid OAuth token")
    if not all(isinstance(token.get(key),str) and token[key] for key in ("access_token","token_type","refresh_token","expiry")): raise ValueError("incomplete OAuth token")
    if sum(len(value) for value in token.values())>12_000: raise ValueError("OAuth token is too large")
    root_id=str(payload.get("rootId","")).strip()
    if len(root_id)>256 or any(ch in root_id for ch in "\0\r\n"): raise ValueError("invalid provider root")
    client_id=str(payload.get("clientId","")).strip(); client_secret=str(payload.get("clientSecret","")).strip()
    if not client_id or len(client_id)>512 or len(client_secret)>512 or (provider=="google-drive" and not client_secret): raise ValueError("OAuth client registration is required")
    result={"label":label,"provider":provider,"rootId":root_id,"token":token,"clientId":client_id,"clientSecret":client_secret}
    if provider=="microsoft-drive":
        drive_id=str(payload.get("driveId","")).strip(); drive_type=str(payload.get("driveType","")).strip()
        if not drive_id or len(drive_id)>512 or any(ch in drive_id for ch in "\0\r\n") or drive_type not in {"personal","business","documentLibrary"}: raise ValueError("invalid Microsoft drive")
        result.update(driveId=drive_id,driveType=drive_type)
    return result


def account_request(payload):
    if isinstance(payload,dict) and payload.get("provider") in {"google-drive","microsoft-drive"}: return oauth_request(payload)
    return s3_request(payload)


def sync_policy_request(payload):
    allowed={"label","accountId","sourceKind","assignedUid","relativePath","remotePrefix","mode","deleteLimit","enabled","ignoreRules","remoteIntervalMs"}
    if not isinstance(payload,dict) or set(payload)-allowed: raise ValueError("unsupported sync policy field")
    label=str(payload.get("label","")).strip(); account_id=str(payload.get("accountId","")); source_kind=str(payload.get("sourceKind",""))
    if not 1<=len(label)<=80 or not ACCOUNT_ID.fullmatch(account_id) or source_kind not in {"shared-data","user-home"}: raise ValueError("invalid sync policy identity")
    uid=payload.get("assignedUid")
    if source_kind=="user-home" and (isinstance(uid,bool) or not isinstance(uid,int) or not 1<=uid<=2_147_483_647): raise ValueError("user-home sync requires an assigned user")
    if source_kind=="shared-data": uid=None
    relative=normalize_prefix(payload.get("relativePath")); remote=normalize_prefix(payload.get("remotePrefix"))
    if source_kind=="shared-data" and not relative: raise ValueError("shared-data sync requires a relative source")
    mode=str(payload.get("mode","two-way"))
    if mode not in {"two-way","upload-replica","download-replica"}: raise ValueError("invalid sync mode")
    limit=payload.get("deleteLimit",100)
    if isinstance(limit,bool) or not isinstance(limit,int) or not 0<=limit<=10_000: raise ValueError("invalid deletion limit")
    interval=payload.get("remoteIntervalMs")
    if interval is not None:
        if isinstance(interval,bool) or not isinstance(interval,int) or not 10_000<=interval<=86_400_000: raise ValueError("invalid remote interval")
    result = {"label":label,"accountId":account_id,"sourceKind":source_kind,"assignedUid":uid,
              "relativePath":relative,"remotePrefix":remote,"mode":mode,"deleteLimit":limit,"ignoreRules":ignore_rules(payload.get("ignoreRules"),allow_filter_signs=True),"enabled":bool(payload.get("enabled",True))}
    if interval is not None:
        result["remoteIntervalMs"] = interval
    return result


HOME_SYNC_CLASSES={"desktop":"Desktop","documents":"Documents","pictures":"Pictures","music":"Music","videos":"Videos"}
def home_sync_request(payload):
    allowed={"accountId","assignedUid","classes","enabled","remotePrefix","deleteLimit","ignoreRules","remoteIntervalMs"}
    if not isinstance(payload,dict) or set(payload)-allowed:raise ValueError("unsupported Home Sync field")
    account_id=str(payload.get("accountId",""));uid=payload.get("assignedUid");classes=payload.get("classes")
    if not ACCOUNT_ID.fullmatch(account_id) or isinstance(uid,bool) or not isinstance(uid,int) or not 1<=uid<=2_147_483_647:raise ValueError("invalid Home Sync identity")
    if not isinstance(classes,list) or not classes or len(classes)>len(HOME_SYNC_CLASSES) or any(item not in HOME_SYNC_CLASSES for item in classes) or len(set(classes))!=len(classes):raise ValueError("invalid Home Sync data classes")
    remote=normalize_prefix(payload.get("remotePrefix") or f"homes/{uid}")
    limit=payload.get("deleteLimit",100)
    if isinstance(limit,bool) or not isinstance(limit,int) or not 0<=limit<=10_000:raise ValueError("invalid deletion limit")
    interval=payload.get("remoteIntervalMs")
    if interval is not None:
        if isinstance(interval,bool) or not isinstance(interval,int) or not 10_000<=interval<=86_400_000: raise ValueError("invalid remote interval")
    result = {"accountId":account_id,"assignedUid":uid,"classes":classes,"enabled":bool(payload.get("enabled",True)),"remotePrefix":remote,"deleteLimit":limit,"ignoreRules":ignore_rules(payload.get("ignoreRules"))}
    if interval is not None:
        result["remoteIntervalMs"] = interval
    return result


# The quick "Back up my whole home" exclusions changed in 0.3, when per-user app data moved from
# /var/lib/appmage/users/<uid> into the home (appmage_user_dirs.py). A policy stores the rules it
# was created with, so a policy made before that kept two rules that are wrong in the new layout:
#  - ".local/share/appmage/**" was harmless while that folder was empty (the data lived in /var);
#    in the home it holds Mail, Calendar, Contacts, Chat, Projects, Studio and Experience work
#    and every app's own data, and would silently leave all of it out of the backup;
#  - "**/*.db-wal" left out committed SQLite transactions not yet checkpointed into the database.
# Policies carrying the old quick defaults (recognized by HOME_DEFAULTS_MARKER, a rule only that
# list had) are read with those two rules replaced by the narrower 0.3 ones. The Settings list
# (StorageDataUi.js defaultHomeIgnoreRules) is the same set; tests/root1/test_storage_backup.py
# checks the two never drift. Spec: backup-restore-and-snapshot-browsing.md, "What the default
# home backup covers".
HOME_DEFAULTS_MARKER = ".config/appmage/**/Cache/**"
HOME_RULES_RETIRED = (".local/share/appmage/**", "**/*.db-wal")
HOME_RULES_ADDED = (
    # The Browser's WebKit disk cache and service-worker caches live in its data folder.
    "**/WebKitCache/**",
    "**/CacheStorage/**",
    # Messaging-bridge Signal-protocol stores: a restored old copy breaks the session; relink.
    ".local/share/appmage/whatsapp/**",
    # Regenerable Assistant files: the turn trace past its one kept file, the command vectors.
    ".config/desktop-config/agent/turn-trace.jsonl.*",
    ".config/desktop-config/agent/contract-vectors.*",
)


def effective_ignore_rules(rules):
    """The exclusions a backup run uses: the stored rules, the pre-0.3 quick defaults upgraded."""
    rules = list(rules or [])
    if HOME_DEFAULTS_MARKER not in rules:
        return rules
    kept = [rule for rule in rules if rule not in HOME_RULES_RETIRED]
    return kept + [rule for rule in HOME_RULES_ADDED if rule not in kept]


BACKUP_SOURCE_CLASSES={"machine-config","appmage-state","shared-data","user-home","android-user-data","box-home"}
def backup_sources(sources):
    if not isinstance(sources,list) or not sources or len(sources)>32:raise ValueError("invalid backup sources")
    normalized=[];seen=set()
    for source in sources:
        if not isinstance(source,dict) or set(source)-{"classId","assignedUid","relativePath","boxId"}:raise ValueError("invalid backup source")
        class_id=str(source.get("classId",""));uid=source.get("assignedUid");relative=normalize_prefix(source.get("relativePath"))
        if class_id not in BACKUP_SOURCE_CLASSES:raise ValueError("unsupported backup source class")
        user_class=class_id in {"user-home","android-user-data","box-home"}
        if user_class and (isinstance(uid,bool) or not isinstance(uid,int) or not 1<=uid<=2_147_483_647):raise ValueError("backup source requires an assigned user")
        if not user_class:uid=None
        if class_id=="shared-data" and not relative:raise ValueError("shared-data backup requires a relative path")
        if class_id not in {"shared-data","user-home"} and relative:raise ValueError("relative path is not allowed for this backup class")
        extra={}
        if class_id=="box-home":
            if uid<1000 or not DRIVE_ID.fullmatch(str(source.get("boxId",""))):raise ValueError("invalid Box home")
            extra["boxId"]=source["boxId"]
        elif "boxId" in source:raise ValueError("unexpected Box ID")
        identity=(class_id,uid,relative,extra.get("boxId"))
        if identity in seen:raise ValueError("duplicate backup source")
        seen.add(identity);normalized.append({"classId":class_id,"assignedUid":uid,"relativePath":relative,**extra})
    return normalized

def own_data_only(sources, owner_uid):
    """Whether a backup plan holds nothing but its owner's own home and own Box homes."""
    return bool(sources) and all(source.get("classId") in ("user-home", "box-home")
                                 and source.get("assignedUid") == owner_uid for source in sources)


def recovery_passphrase(value):
    """A person-held backup recovery passphrase (claude-crypt's recovery screen makes it)."""
    if not isinstance(value,str) or not 12<=len(value)<=1024 or any(ch in value for ch in "\0\r\n"):
        raise ValueError("invalid recovery passphrase")
    return value


def attach_repository(repository_id, passphrase):
    """Attaching an existing backup: the repository's id (the first plan's backupId) and its recovery passphrase."""
    if not isinstance(repository_id,str) or not DRIVE_ID.fullmatch(repository_id):
        raise ValueError("invalid repository identifier")
    return repository_id, recovery_passphrase(passphrase)


def repository_id(policy):
    """The repository a plan uses: its own, or the one it was attached to."""
    return policy.get("repositoryId") or policy["backupId"]


def backup_policy_request(payload):
    allowed={"label","accountId","sources","schedule","retention","requireExternalPower","allowMetered","enabled","remotePrefix","ignoreRules"}
    if not isinstance(payload,dict) or set(payload)-allowed:raise ValueError("unsupported backup policy field")
    label=str(payload.get("label","")).strip();account_id=str(payload.get("accountId",""));sources=payload.get("sources")
    if not 1<=len(label)<=80 or not ACCOUNT_ID.fullmatch(account_id):raise ValueError("invalid backup policy identity")
    normalized=backup_sources(sources)
    schedule=backup_schedule(payload.get("schedule","daily"));retention=str(payload.get("retention","standard"))
    if retention not in {"standard","extended"}:raise ValueError("invalid backup retention")
    return {"label":label,"accountId":account_id,"sources":normalized,"ignoreRules":ignore_rules(payload.get("ignoreRules")),"schedule":schedule,"retention":retention,
        "requireExternalPower":bool(payload.get("requireExternalPower",False)),"allowMetered":bool(payload.get("allowMetered",False)),"enabled":bool(payload.get("enabled",True)),
        "remotePrefix":normalize_prefix(payload.get("remotePrefix") or "backups")}
