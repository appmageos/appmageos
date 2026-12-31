"""Every account's cache size, and clearing an idle account's cache (Settings storage).

The OS never trims caches; clearing one is the person's
choice. A signed-in person clears their own caches per app in their session (CacheTier.js),
without privilege. This module is the part that needs root: the size of every account's cache
tier (/var/cache/appmage/users/<uid>, mode 0700), and clearing another account's whole cache,
administrator only, never while that account's user manager runs (its apps could hold the
cache open). The walk and the deletion are appmage_cache_policy's: directory fds, no symlink is
ever followed.
"""
from __future__ import annotations

import json
import os
import pwd
import sys

LIB = "/usr/lib/appmage"


def _policy():
    if LIB not in sys.path:
        sys.path.insert(0, LIB)
    import appmage_cache_policy  # type: ignore
    return appmage_cache_policy


def person(uid):
    """A person's account: the first one, or one homed numbered itself (60001 to 60513). Never
    root, a system user or a service's dynamic UID."""
    return 1000 <= uid < 60000 or 60001 <= uid <= 60513


class CacheAdminOperations:
    def __init__(self, service, policy=None):
        self.service = service
        self._policy_module = policy

    @property
    def policy(self):
        return self._policy_module or _policy()

    def _name(self, uid):
        try:
            return pwd.getpwuid(uid).pw_name
        except KeyError:
            return None

    def accounts(self, sender):
        """[{uid, name, cacheBytes, active}] for every account with a cache tier. A person who is no
        administrator gets their own row only."""
        policy, rows = self.policy, []
        caller = self.service.sender_uid(sender)
        everyone = self.service.is_administrator(caller)
        for uid in policy.accounts():
            if not person(uid) or not (everyone or uid == caller):
                continue
            cache, _info = policy.resolve_cache(uid)
            size = policy.cache_size(cache) if os.path.isdir(cache) and not os.path.islink(cache) else 0
            rows.append({"uid": uid, "name": self._name(uid), "cacheBytes": size,
                         "active": policy.account_active(uid)})
        return json.dumps({"accounts": rows}, separators=(",", ":"))

    def clear(self, uid, sender):
        uid = int(uid)
        if not person(uid) or self._name(uid) is None:
            raise ValueError("Unknown account")
        policy = self.policy
        if policy.account_active(uid):
            raise PermissionError("The account is signed in: its cache is cleared from its own session")
        cache, _info = policy.resolve_cache(uid)
        if not cache.startswith(f"{policy.VAR_CACHE_USERS}/"):
            raise PermissionError("Not a cache tier")
        result = policy.clear(cache)
        return json.dumps({"uid": uid, "freedBytes": result.get("freed", 0)}, separators=(",", ":"))
