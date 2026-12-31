"""Event-driven durable scheduler for general and managed Home Sync policies.

One shared inotify process marks policies dirty.  A one-shot GLib timer wakes
only for the nearest persisted deadline; network/homed changes wake it through
the platform signal path.  It never represents itself or mounts as a Task --
only the finite reconciliation workers are jobs.
"""
from __future__ import annotations

import datetime
import fnmatch
import logging
import os
import pathlib
import subprocess
import time

from gi.repository import GLib

from appmage_dbus_server import owner_identity
from appmage_dbus_server.lanes import tell_main
from .store import OTHER_OWNER, OtherOwner, account_for
from .sync import SyncPolicyStore, home_is_active, resolve_source

LOG = logging.getLogger("appmage-dbus-server.scheduler")
SETTLE_MS = 5_000
DEFAULT_REMOTE_INTERVAL_MS = 3 * 60_000
MAX_TIMER_MS = 2_147_000_000
TERMINAL = {"cancelled", "succeeded", "failed"}


def now_ms(): return int(time.time() * 1000)

def get_remote_interval_ms(policy):
    if not isinstance(policy, dict): return DEFAULT_REMOTE_INTERVAL_MS
    interval = policy.get("remoteIntervalMs") or policy.get("syncIntervalMs")
    try:
        if interval is not None and int(interval) > 0:
            return int(interval)
    except (ValueError, TypeError):
        pass
    return DEFAULT_REMOTE_INTERVAL_MS

def is_path_ignored(changed_path: pathlib.Path, root_path: pathlib.Path, policy: dict) -> bool:
    try:
        rel_str = str(changed_path.relative_to(root_path)).replace("\\", "/")
    except ValueError:
        return True
    if rel_str == ".appmage-sync-access" or rel_str.endswith("/.appmage-sync-access"):
        return True
    name = changed_path.name
    if name.endswith(".sock") or name.endswith(".tmp") or name.startswith(".#"):
        return True

    ignore_rules = policy.get("ignoreRules") or []
    has_include_rules = any(str(r).strip().startswith("+ ") for r in ignore_rules)

    for rule in ignore_rules:
        clean_rule = str(rule).strip()
        if not clean_rule:
            continue
        is_include = clean_rule.startswith("+ ")
        if is_include or clean_rule.startswith("- "):
            pattern = clean_rule[2:].strip()
        else:
            pattern = clean_rule
        pattern = pattern.lstrip("/")
        if not pattern:
            continue

        matched = False
        if fnmatch.fnmatch(rel_str, pattern) or fnmatch.fnmatch(name, pattern) or fnmatch.fnmatch(rel_str, "**/" + pattern):
            matched = True
        elif pattern.endswith("/**"):
            prefix = pattern[:-3]
            if rel_str == prefix or rel_str.startswith(prefix + "/"):
                matched = True
        elif pattern.endswith("/*"):
            prefix = pattern[:-2]
            if rel_str.startswith(prefix + "/"):
                matched = True
        elif rel_str == pattern or rel_str.startswith(pattern.rstrip("/") + "/"):
            matched = True

        if matched:
            return False if is_include else True

    return True if has_include_rules else False

def backup_next_due(schedule,after_ms):
    """Return the next local-time deadline; legacy strings remain readable."""
    if isinstance(schedule,str):schedule={"mode":schedule,"time":"02:00","weekdays":[0]}
    if not isinstance(schedule,dict) or schedule.get("mode")=="manual":return None
    mode=schedule.get("mode")
    if mode=="interval":
        factor={"hours":60*60_000,"days":24*60*60_000,"weeks":7*24*60*60_000}.get(schedule.get("unit"))
        return int(after_ms)+int(schedule.get("every",1))*factor if factor else None
    current=datetime.datetime.fromtimestamp(after_ms/1000).astimezone();hour,minute=map(int,schedule.get("time","02:00").split(":"))
    for offset in range(0,8):
        candidate=(current+datetime.timedelta(days=offset)).replace(hour=hour,minute=minute,second=0,microsecond=0)
        ui_weekday=(candidate.weekday()+1)%7
        if candidate.timestamp()*1000<=after_ms:continue
        if mode=="daily" or mode=="weekly" and ui_weekday in schedule.get("weekdays",[]):return int(candidate.timestamp()*1000)
    return None


def dependency_reason(policy, service):
    """Return a stable blocking reason or None; never performs remote I/O."""
    try:
        account = account_for(service.storage_accounts.store, policy)
    except OtherOwner:
        return OTHER_OWNER
    except Exception:
        return "account-missing"
    if account.get("health") not in {"usable", "degraded"}: return "account-unusable"
    state = service.platform.refresh(emit=False)["operational"]
    if state["network.route"]["state"] != "available": return "network-route-unavailable"
    if state["network.dns"]["state"] != "available": return "network-dns-unavailable"
    if state["disk.varSpace"]["state"] not in {"available", "degraded"}: return "disk-state-unavailable"
    if policy["sourceKind"] == "user-home" and not owner_identity.serves(policy): return "account-removed"
    if policy["sourceKind"] == "user-home" and not home_is_active(policy["assignedUid"], service.bus):
        return "home-inactive"
    try: resolve_source(policy)
    except Exception: return "source-unavailable"
    return None


class StorageScheduler:
    def __init__(self, service, store=None, clock=now_ms, spawn=subprocess.Popen):
        self.service, self.store, self.clock, self.spawn = service, store or SyncPolicyStore(), clock, spawn
        self._timer = self._watch = self._process = None
        self._watch_buffer = b""
        self._paths = {}
        self._backup_retry = {}
        self._policy_retry = {}
        self.service.jobs.store.ensure()
        self._rebuild_watch()
        self.wake()

    def close(self):
        if self._timer is not None: GLib.source_remove(self._timer); self._timer=None
        if self._watch is not None: GLib.source_remove(self._watch); self._watch=None
        if self._process is not None and self._process.poll() is None: self._process.terminate()

    def _policies(self):
        try: return self.store.list()
        except OSError as problem:
            LOG.error("the sync policies can't be read now: %s", problem)
            return []

    def _skipped(self, policy, problem):
        """One policy with a wrong field, or one that can't be written, stops neither the others nor Root1. It is
        looked at again later, not at once: a deadline that stays overdue would keep the main loop busy."""
        self._policy_retry[policy.get("policyId")] = self.clock() + DEFAULT_REMOTE_INTERVAL_MS
        LOG.error("sync policy %s was skipped: %s: %s", policy.get("policyId"), type(problem).__name__, problem)

    def _watch_paths(self):
        paths = {pathlib.Path("/var/lib/appmage/storage/jobs"): set()}
        for policy in self._policies():
            if not policy.get("enabled") or not policy.get("sentinelEstablished"): continue
            try: source = resolve_source(policy)
            except Exception: continue
            paths.setdefault(source, set()).add(policy["policyId"])
        return paths

    def _rebuild_watch(self):
        if self._watch is not None: GLib.source_remove(self._watch); self._watch=None
        if self._process is not None and self._process.poll() is None: self._process.terminate()
        self._paths = self._watch_paths()
        existing = [str(path) for path in self._paths if path.is_dir()]
        if not existing: return
        try:
            self._process = self.spawn(["/usr/bin/inotifywait","--monitor","--quiet","--recursive",
                "--event","close_write,create,delete,move","--format","%w%f",*existing],
                stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,bufsize=0)
            os.set_blocking(self._process.stdout.fileno(),False)
            self._watch_buffer=b""
            self._watch = GLib.io_add_watch(self._process.stdout, GLib.IO_IN | GLib.IO_HUP, self._on_event)
        except (OSError, ValueError):
            self._process=None
            self.service.log.event("warning","storage.scheduler.watcher-unavailable","Sync watcher is unavailable.")

    def _on_event(self, stream, condition):
        # TextIO.readline() can prefetch several inotify lines while GLib only
        # observes one readable edge. The remaining job transitions then sit
        # forever in Python's userspace buffer (typically the terminal update),
        # leaving clients stuck on the preceding "running" event. Drain the
        # non-blocking descriptor completely on every wake and frame it here.
        while True:
            try: chunk=os.read(stream.fileno(),65536)
            except BlockingIOError: break
            if not chunk: break
            self._watch_buffer+=chunk
        lines=self._watch_buffer.split(b"\n")
        self._watch_buffer=lines.pop()
        for line in lines:
            if not line.strip(): continue
            # An error that left this function would end the watch, and with it every job's news.
            try: self._handle_event_path(pathlib.Path(os.fsdecode(line.strip())))
            except Exception as problem: LOG.error("a change was not handled: %s: %s", type(problem).__name__, problem)
        if condition & GLib.IO_HUP:
            self._watch=None;GLib.idle_add(self._rebuild_watch);return False
        return True

    def _handle_event_path(self, changed):
        jobs = pathlib.Path("/var/lib/appmage/storage/jobs")
        try: changed.relative_to(jobs); self._job_changed(changed); return
        except ValueError: pass
        for root, policy_ids in self._paths.items():
            if not policy_ids: continue
            try: changed.relative_to(root)
            except ValueError: continue
            for policy_id in policy_ids:
                try:
                    policy = self.store.get(policy_id)
                except Exception:
                    continue
                if is_path_ignored(changed, root, policy):
                    continue
                self.mark_dirty(policy_id, "local-change")

    def _job_changed(self, path):
        if path.suffix != ".json": return
        try: job=self.service.jobs.store.get(path.stem)
        except Exception: return  # no record, or none that is whole
        metadata=job.get("metadata",{});policy_id=metadata.get("policyId")
        # Only the opaque identifier is broadcast on the system bus. Each
        # watcher must fetch the record again through JobGet, which enforces
        # ownership and prevents cross-user metadata disclosure.
        try:self.service.JobChanged(job["jobId"])
        except Exception:pass
        if metadata.get("accountId") and job.get("state") in TERMINAL:
            self.service.platform.refresh()
        backup_id=metadata.get("backupId")
        if backup_id and job.get("state") in TERMINAL:
            try:
                backup=self.service.storage_backup.store.get(backup_id)
                if job["state"]=="succeeded" and job.get("kind")=="storage.backup.run":
                    self.service.storage_backup.store.update(backup_id,nextRunAt=backup_next_due(backup.get("schedule"),self.clock()))
                elif job["state"]=="failed":
                    self.service.storage_backup.store.update(backup_id,state="suspended",reason="worker-failed")
            except Exception:pass
        if not policy_id or job.get("state") not in TERMINAL: return
        try: policy=self.store.get(policy_id)
        except Exception: return
        if policy.get("lastJobId") != job.get("jobId"): return
        remote_interval = get_remote_interval_ms(policy)
        if job["state"] == "succeeded":
            self.store.update(policy_id,dirty=False,dueAt=None,nextRemoteCheckAt=self.clock()+remote_interval)
            self._rebuild_watch()
        elif policy.get("state") != "suspended":
            self.store.update(policy_id,state="suspended",reason="worker-failed",dueAt=None)
        self.wake()

    def mark_dirty(self, policy_id, reason="change-detected"):
        try: policy=self.store.get(policy_id)
        except Exception: return
        if not policy.get("enabled") or not policy.get("sentinelEstablished") or policy.get("state") == "suspended": return
        current=self.clock(); due=current+SETTLE_MS
        self.store.update(policy_id,state="queued",dirty=True,dueAt=due,
                          triggerGeneration=int(policy.get("triggerGeneration",0))+1,
                          reason=reason)
        self.wake()

    # The watcher and the timer belong to the main loop; a method that changes a policy may run in its lane.
    def policy_changed(self, _record=None): tell_main(self._policies_changed)
    def policy_removed(self, _policy_id=None): tell_main(self._policies_changed)
    def _policies_changed(self): self._rebuild_watch(); self.wake()

    def _next_due(self):
        deadlines=[]
        for policy in self._policies():
            retry = self._policy_retry.get(policy.get("policyId"), 0)
            if retry > self.clock():
                deadlines.append(retry)
                continue
            try: deadlines += self._policy_deadlines(policy)
            except Exception as problem: self._skipped(policy, problem)
        deadlines.extend(due for _, due in self._backup_deadlines())
        return min(deadlines) if deadlines else None

    def _policy_deadlines(self, policy):
        if not policy.get("enabled") or not policy.get("sentinelEstablished") or policy.get("state") == "suspended": return []
        remote=policy.get("nextRemoteCheckAt")
        if remote is None:
            remote=(policy.get("lastRunAt") or self.clock())+get_remote_interval_ms(policy)
            self.store.update(policy["policyId"],nextRemoteCheckAt=remote)
        return [int(remote), *([int(policy["dueAt"])] if policy.get("dirty") and policy.get("dueAt") is not None else [])]

    def _backup_deadlines(self):
        # Discover timers without opening homes or resolving users on every
        # unrelated scheduler wake. Only a verified policy may be dispatched.
        operations = getattr(getattr(self, "service", None), "storage_backup", None)
        if operations is None:
            return
        current = self.clock()
        try:
            entries = operations.store.schedules()
        except OSError:
            # Keep the one-shot timer alive across a temporary mount failure.
            yield None, current + DEFAULT_REMOTE_INTERVAL_MS
            return
        self._backup_retry = {item["backupId"]: self._backup_retry[item["backupId"]]
                              for item in entries if self._backup_retry.get(item["backupId"], 0) > current}
        for entry in entries:
            identifier = entry["backupId"]
            if identifier in self._backup_retry:
                yield identifier, self._backup_retry[identifier]
                continue
            try:
                initial = backup_next_due(entry["schedule"], entry["lastRunAt"] or entry["createdAt"])
                if initial is None:
                    continue
                due = entry["nextRunAt"]
                if due is None:
                    due = initial
                    operations.store.update(identifier, nextRunAt=due)
                if type(due) is not int:
                    raise ValueError("Invalid backup deadline")
            except Exception:
                due = self._backup_retry[identifier] = current + DEFAULT_REMOTE_INTERVAL_MS
            yield identifier, due

    def _backup_reason(self,backup):
        state=self.service.platform.refresh(emit=False)["operational"]
        try:account=account_for(self.service.storage_accounts.store,backup)
        except OtherOwner:return OTHER_OWNER
        except Exception:return "account-missing"
        if account.get("health") not in {"usable","degraded"}:return "account-unusable"
        if state["network.internet"]["state"] not in {"available","degraded"}:return "internet-unavailable"
        # Only a connection known to be metered holds it back. Not knowing is the usual answer (platform.py _metered)
        # and would keep the backup away for ever.
        if not backup.get("allowMetered") and state["network.metering"]["state"]=="degraded":return "metered-network"
        if backup.get("requireExternalPower") and not state["power.backgroundWork"].get("evidence",{}).get("onExternalPower"):return "external-power-required"
        if state["disk.varSpace"]["state"] not in {"available","degraded"}:return "disk-state-unavailable"
        return None

    def wake(self):
        if self._timer is not None: GLib.source_remove(self._timer); self._timer=None
        deadline=self._next_due()
        if deadline is None:return
        delay=max(1,min(MAX_TIMER_MS,deadline-self.clock()))
        self._timer=GLib.timeout_add(delay,self._run_due)

    def _run_policy(self, policy, current):
        if not policy.get("enabled") or not policy.get("sentinelEstablished") or policy.get("state") == "suspended": return
        local_due=policy.get("dirty") and policy.get("dueAt") is not None and int(policy["dueAt"])<=current
        remote_due=policy.get("nextRemoteCheckAt") is not None and int(policy["nextRemoteCheckAt"])<=current
        if not (local_due or remote_due): return
        remote_interval = get_remote_interval_ms(policy)
        reason=dependency_reason(policy,self.service)
        if reason:
            self.store.update(policy["policyId"],state="blocked",reason=reason,
                              dueAt=current+remote_interval,
                              nextRemoteCheckAt=current+remote_interval)
            return
        try:
            job=self.service.storage_sync._start(policy,False)
            # An already-active job is coalescing this trigger. Keep dirty
            # intent until its terminal record arrives, but never leave an
            # overdue deadline that would spin the main loop.
            if job.get("jobId") != policy.get("lastJobId"):
                self.store.update(policy["policyId"],dirty=False,dueAt=None,nextRemoteCheckAt=current+remote_interval)
            else:
                self.store.update(policy["policyId"],dueAt=current+remote_interval,
                                  nextRemoteCheckAt=current+remote_interval)
        except Exception:
            self.store.update(policy["policyId"],state="blocked",reason="dispatch-failed")

    def _run_due(self):
        self._timer=None; current=self.clock()
        for policy in self._policies():
            if self._policy_retry.get(policy.get("policyId"), 0) > current: continue
            try: self._run_policy(policy, current)
            except Exception as problem: self._skipped(policy, problem)
        for identifier, due in self._backup_deadlines():
            if identifier is None or due > current:
                continue
            operations = self.service.storage_backup
            retry = current + DEFAULT_REMOTE_INTERVAL_MS
            try:
                backup = operations.store.get(identifier)
                if (not backup.get("enabled") or backup.get("repositoryState") != "ready"
                        or backup.get("state") == "suspended" or backup.get("nextRunAt") != due):
                    continue
                next_due = backup_next_due(backup.get("schedule"), current)
                if next_due is None:
                    continue
                reason = self._backup_reason(backup)
                if not reason:
                    try:
                        operations._start(backup,"storage.backup.run","Back up system state","Scheduled backup queued.")
                    except Exception:
                        reason = "dispatch-failed"
                if reason:
                    operations.store.update(identifier,state="blocked",reason=reason,nextRunAt=retry)
                else:
                    operations.store.update(identifier,nextRunAt=next_due)
            except Exception:
                # Missing identity, a replaced policy or a write failure must
                # neither modify an unverified policy nor stop other timers.
                self._backup_retry[identifier] = retry
        self.wake();return False
