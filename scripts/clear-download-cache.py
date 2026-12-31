#!/usr/bin/env python3
"""Clears single addresses from the download hosts' cache, for everybody.

    clear-download-cache.py <https address> [...]

Needed when an address was asked for before its file was there: the cache then goes on answering "not found". Give the
address that answered wrongly, as scripts/check-published.py names it. Only whole addresses, never a host or a pattern.

The token and the zone come from CLOUDFLARE_CACHE_TOKEN and CLOUDFLARE_ZONE_ID, or from the git-ignored file
.secrets/cloudflare-cache.env with those two lines. The token needs one right, Zone > Cache Purge, for this zone only.
It is never an argument and never printed.
"""
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

SETTINGS = Path(__file__).resolve().parents[1] / ".secrets/cloudflare-cache.env"
API = "https://api.cloudflare.com/client/v4/zones"
PER_CALL = 30


def settings(environment, file=SETTINGS):
    values = {}
    if file.is_file():
        for line in file.read_text().splitlines():
            if match := re.fullmatch(r"\s*(?:export\s+)?(CLOUDFLARE_(?:CACHE_TOKEN|ZONE_ID))=[\"']?([^\"'\s]*)[\"']?\s*", line):
                values[match[1]] = match[2]
    values.update({name: environment[name] for name in ("CLOUDFLARE_CACHE_TOKEN", "CLOUDFLARE_ZONE_ID") if environment.get(name)})
    token, zone = values.get("CLOUDFLARE_CACHE_TOKEN", ""), values.get("CLOUDFLARE_ZONE_ID", "")
    if not token or not re.fullmatch(r"[0-9a-f]{32}", zone):
        raise SystemExit(f"CLOUDFLARE_CACHE_TOKEN and CLOUDFLARE_ZONE_ID (32 characters) are needed, in the environment or in {file}")
    return token, zone


def addresses(given):
    for url in given:
        parts = urllib.parse.urlsplit(url)
        if parts.scheme != "https" or not parts.hostname or parts.path in ("", "/") or "*" in url or parts.username or parts.fragment:
            raise SystemExit(f"Not one whole https address of a file: {url}")
    return list(dict.fromkeys(given))


def clear(urls, token, zone, send=urllib.request.urlopen):
    for start in range(0, len(urls), PER_CALL):
        part = urls[start:start + PER_CALL]
        request = urllib.request.Request(f"{API}/{zone}/purge_cache", method="POST", data=json.dumps({"files": part}).encode(),
                                         headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        try:
            with send(request, timeout=30) as answer:
                said = json.load(answer)
        except urllib.error.HTTPError as error:
            raise SystemExit(f"The cache was not cleared: answer {error.code}") from None
        except (OSError, ValueError) as error:
            raise SystemExit(f"The cache was not cleared: {type(error).__name__}") from None
        if said.get("success") is not True:
            codes = ", ".join(str(item.get("code")) for item in said.get("errors") or [])
            raise SystemExit(f"The cache was not cleared: {codes or 'refused'}")
        sys.stdout.write("".join(f"cleared {url}\n" for url in part))


if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] in ("-h", "--help"):
        raise SystemExit(__doc__)
    wanted = addresses(sys.argv[1:])
    clear(wanted, *settings(os.environ))
