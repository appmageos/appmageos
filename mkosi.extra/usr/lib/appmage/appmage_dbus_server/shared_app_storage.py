"""Whether App Center apps are stored once for every account.

One machine setting, read by Root1 each time it decides (no restart needed):

* the OS default ships read-only in ``/usr/share/appmage/shared-app-storage.json``;
  a provider is switched on there only after it passed the release gate in
  ``shared-application-storage.md`` on a real installed system;
* an administrator can override any provider in
  ``/var/lib/appmage/config/shared-app-storage.json`` (root-owned), for example
  ``{"store": false}``. Keys left out keep the OS default.

The only provider is ``store``: signed App Center apps, themes, widgets and
applets, published into ``/var/lib/appmage/app-content``. Anything missing,
unreadable or malformed counts as off: a private installation is always
correct. Turning it off stops new publication; content already shared stays
readable through existing grants.
"""
from __future__ import annotations

import json
import pathlib

PROVIDERS = ("store",)
VENDOR = pathlib.Path("/usr/share/appmage/shared-app-storage.json")
ADMIN = pathlib.Path("/var/lib/appmage/config/shared-app-storage.json")
MAX_BYTES = 4096


def _read(path, required):
    """Return {provider: bool} from one layer, or None when the layer is unusable."""
    try:
        with open(path, "rb") as handle:
            raw = handle.read(MAX_BYTES + 1)
    except FileNotFoundError:
        return None if required else {}
    except OSError:
        return None
    if len(raw) > MAX_BYTES:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    layer = {}
    for key, value in data.items():
        if key.startswith("_"):
            continue  # comments
        if key not in PROVIDERS or not isinstance(value, bool):
            return None
        layer[key] = value
    return layer


def enabled():
    """{provider: bool}. Vendor default, then admin override; any doubt is off."""
    vendor = _read(VENDOR, required=True)
    if vendor is None:
        return dict.fromkeys(PROVIDERS, False)
    admin = _read(ADMIN, required=False)
    if admin is None:
        # An administrator wrote something we cannot understand: do not guess
        # their intent, keep every account private.
        return dict.fromkeys(PROVIDERS, False)
    return {name: admin.get(name, vendor.get(name, False)) for name in PROVIDERS}


def is_enabled(provider):
    return enabled().get(provider, False)
