"""Unified Authorization Engine and Security Boundary for Root1.

Side-effect-free decision engine, identity resolution, sandboxing helpers,
and path containment validation.
"""
from __future__ import annotations

import enum
import os
import pathlib
import pwd
import dbus

from . import owner_identity

# Resource built for a new record: no stored UUID binding to compare.
UNBOUND = object()


class Decision(str, enum.Enum):
    ALLOW = "allow"
    DENY = "deny"
    REQUIRE_ELEVATION = "require_elevation"


class AuthResult:
    def __init__(self, decision: Decision, reason: str = "", polkit_action: str = "org.appmage.storage.manage"):
        self.decision = decision
        self.reason = reason
        self.polkit_action = polkit_action

    def is_allowed(self) -> bool:
        return self.decision == Decision.ALLOW

    def requires_elevation(self) -> bool:
        return self.decision == Decision.REQUIRE_ELEVATION


class Subject:
    def __init__(self, uid: int, sender: str = "", is_system_internal: bool = False):
        self.uid = int(uid)
        self.sender = str(sender or "")
        self.is_system_internal = bool(is_system_internal)
        self.is_root = (self.uid == 0)
        self.subject_id = f"user:{self.uid}"
        self._account_uuid = UNBOUND

    @property
    def account_uuid(self):
        """The caller's homed UUID, resolved by root once per request."""
        if self._account_uuid is UNBOUND:
            self._account_uuid = owner_identity.resolve(self.uid)
        return self._account_uuid


class Resource:
    def __init__(
        self,
        kind: str,
        id: str,
        scope: str = "user",
        owner_id: str | None = None,
        owner_uid: int | None = None,
        assignments: list[dict] | None = None,
        assigned_uids: list[int] | None = None,
        metadata: dict | None = None,
        owner_uuid=UNBOUND,
        assigned_uuid=UNBOUND,
    ):
        self.kind = str(kind)
        self.id = str(id)
        self.scope = str(scope or "user").lower()
        self.metadata = dict(metadata or {})
        # A stored record's ownerUuid (None for a pre-0.3 record). UNBOUND
        # means there is no stored record yet, e.g. a create request.
        self.owner_uuid = owner_uuid
        # The same for a record that serves one other account's home.
        self.assigned_uuid = assigned_uuid
        
        # Canonical identity with runtime UID projection
        if owner_uid is not None:
            self.owner_uid = int(owner_uid)
            self.owner_id = owner_id or f"user:{self.owner_uid}"
        elif owner_id and str(owner_id).startswith("user:"):
            try:
                self.owner_uid = int(str(owner_id).split(":", 1)[1])
            except ValueError:
                self.owner_uid = None
            self.owner_id = str(owner_id)
        else:
            self.owner_id = str(owner_id or "")
            self.owner_uid = None

        self.assignments = list(assignments or [])
        if assigned_uids is not None:
            self.assigned_uids = [int(u) for u in assigned_uids]
        else:
            self.assigned_uids = []
            for a in self.assignments:
                sub_id = a.get("subjectId", "")
                if sub_id.startswith("user:"):
                    try: self.assigned_uids.append(int(sub_id.split(":", 1)[1]))
                    except ValueError: pass


class Context:
    def __init__(self, service=None, session_agent: bool = True, default_polkit_action: str = "org.appmage.storage.manage"):
        self.service = service
        self.session_agent = session_agent
        self.default_polkit_action = default_polkit_action


def authorize(subject: Subject, action: str, resource: Resource, context: Context | None = None) -> AuthResult:
    """Pure, side-effect-free authorization decision."""
    ctx = context or Context()
    polkit_action = ctx.default_polkit_action

    # 1. System internal caller (in-process orchestration)
    if subject.is_system_internal:
        return AuthResult(Decision.ALLOW)

    # 2. Scope validation: only 'user' and 'device' are active in v0.2; group/org fail closed
    if resource.scope not in {"user", "device"}:
        return AuthResult(Decision.DENY, f"Resource scope '{resource.scope}' is not supported in this release.")

    # 3. Device scope resources or device management actions
    if resource.scope == "device" or action == "manage-device":
        if action == "read":
            return AuthResult(Decision.ALLOW)
        return AuthResult(Decision.REQUIRE_ELEVATION, "Device administration required.", polkit_action=polkit_action)

    # 4. User scope resources
    if resource.scope == "user":
        # Creating a user resource owned by caller
        if action == "create":
            if resource.owner_uid is not None and resource.owner_uid != subject.uid and not subject.is_root:
                return AuthResult(Decision.DENY, "Cannot create resources on behalf of another user without elevation.")
            # If creating multi-user or device-wide assignment
            if resource.metadata.get("assignmentMode") == "all-users":
                return AuthResult(Decision.REQUIRE_ELEVATION, "Device administration required for all-users assignment.", polkit_action=polkit_action)
            if any(uid != subject.uid for uid in resource.assigned_uids):
                return AuthResult(Decision.REQUIRE_ELEVATION, "Device administration required for cross-user assignment.", polkit_action=polkit_action)
            return AuthResult(Decision.ALLOW)

        # Owner access: full CRUD + run permissions
        if (resource.owner_uid is not None and subject.uid == resource.owner_uid
                and (resource.owner_uuid is UNBOUND
                     or owner_identity.matches(resource.owner_uuid, subject.account_uuid))):
            if action in {"assign", "update"} and resource.metadata.get("assignmentMode") == "all-users":
                return AuthResult(Decision.REQUIRE_ELEVATION, "Device administration required for all-users assignment.", polkit_action=polkit_action)
            if action in {"assign", "update"} and any(uid != subject.uid for uid in resource.assigned_uids):
                return AuthResult(Decision.REQUIRE_ELEVATION, "Device administration required for cross-user assignment.", polkit_action=polkit_action)
            return AuthResult(Decision.ALLOW)

        # Same numeric UID, different account: the UID was reused after the
        # owner was removed. The new account gets nothing of the old one's.
        if resource.owner_uid is not None and subject.uid == resource.owner_uid and not subject.is_root:
            return AuthResult(Decision.DENY, "Access denied to resource.")

        # Assignee access: read, use, mount (and run for user sync). Never for an account that
        # only has the same UID as the one it was set up for.
        if subject.uid in resource.assigned_uids and (
                resource.assigned_uuid is UNBOUND
                or owner_identity.matches(resource.assigned_uuid, subject.account_uuid)):
            if action in {"read", "use", "mount"}:
                return AuthResult(Decision.ALLOW)
            if action == "run" and resource.kind in {"storage.sync", "storage.home-sync", "storage.drive"}:
                return AuthResult(Decision.ALLOW)
            return AuthResult(Decision.DENY, "Assignees may not modify, delete, or reassign resources.")

        # Root bypass (elevated peer)
        if subject.is_root:
            return AuthResult(Decision.ALLOW)

        # Unrelated user
        return AuthResult(Decision.DENY, "Access denied to resource.")

    return AuthResult(Decision.DENY, "Unauthorized action.")


def enforce_authorization(service, sender: str, result: AuthResult):
    """Enforce the AuthResult at the Root1 / D-Bus boundary."""
    if result.decision == Decision.ALLOW:
        return True

    if result.decision == Decision.REQUIRE_ELEVATION:
        if service is None or not hasattr(service, "authorize"):
            raise dbus.exceptions.DBusException(
                "Authorization authority unavailable for elevation.",
                name="org.appmage.Root1.Error.OperationFailed"
            )
        # The polkit rule for org.appmage.*.manage trusts the session agent's
        # process identity unconditionally, so it cannot itself tell "user just
        # authenticated" from "user never authenticated". When Root1 exposes the
        # mirrored session elevation grant, gate on it: without an active grant
        # this cross-user / all-users / device operation is refused so the
        # desktop can prompt for the administrator password and retry.
        checker = getattr(service, "session_elevation_active", None)
        get_uid = getattr(service, "sender_uid", None)
        if callable(checker) and callable(get_uid):
            try:
                elevated = bool(checker(get_uid(sender)))
            except Exception:
                elevated = False
            if not elevated:
                raise dbus.exceptions.DBusException(
                    result.reason or "Administrator authentication is required.",
                    name="org.appmage.Root1.Error.NotAuthorized"
                )
        service.authorize(sender, result.polkit_action, session_agent=True)
        return True

    raise dbus.exceptions.DBusException(
        result.reason or "Administrator authentication is required.",
        name="org.appmage.Root1.Error.NotAuthorized"
    )


def validate_path_containment(relative_path: str, allowed_root: pathlib.Path | str, must_exist: bool = True) -> pathlib.Path:
    """Validate relative path to ensure it remains strictly contained inside allowed_root."""
    root = pathlib.Path(allowed_root).resolve(strict=True)
    if root.is_symlink():
        raise ValueError("Root boundary cannot be a symlink")

    rel_str = str(relative_path or "").strip()
    if not rel_str or rel_str.startswith("/"):
        raise ValueError("Path must be a relative path")

    parts = rel_str.split("/")
    if any(p in {"..", ".", ""} for p in parts):
        raise ValueError("Path contains invalid traversal components")

    # Step-by-step component verification to reject intermediate symlinks
    current = root
    for part in parts[:-1]:
        current = current / part
        if current.exists() and current.is_symlink():
            raise ValueError("Intermediate path component is a symlink")

    target = root.joinpath(*parts)
    if target.is_symlink():
        raise ValueError("Target path cannot be a symlink")
    if must_exist:
        resolved = target.resolve(strict=True)
        resolved.relative_to(root)
        return resolved
    else:
        # For non-existent target (e.g. create / restore), resolve existing parent
        parent = target.parent
        if parent.exists():
            resolved_parent = parent.resolve(strict=True)
            resolved_parent.relative_to(root)
            if resolved_parent.is_symlink():
                raise ValueError("Parent directory is a symlink")
        return target
