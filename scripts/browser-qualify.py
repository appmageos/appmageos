#!/usr/bin/env python3
"""Capture a reproducible, explicitly non-authoritative browser baseline."""

import argparse
import json
import os
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ARTIFACT_ROOT = ROOT / ".runtime" / "browser-qualification"


def run(command, *, check=True, env=None):
    result = subprocess.run(command, cwd=ROOT, text=True, capture_output=True, env=env)
    if check and result.returncode:
        raise RuntimeError(result.stderr.strip() or result.stdout.strip() or f"command failed: {command}")
    return result


def guest(command, env):
    return run(["python3", "scripts/qga-client.py", "run", command], env=env)


def main():
    parser = argparse.ArgumentParser(description="Capture an AppMage browser qualification baseline")
    parser.add_argument("--url", default="https://example.com")
    parser.add_argument("--settle-seconds", type=float, default=8.0)
    parser.add_argument("--device", default=os.environ.get("APPMAGE_DEVICE_NAME", "browser-work"))
    args = parser.parse_args()
    if args.device != "browser-work":
        raise SystemExit("browser qualification is pinned to the browser-work device")

    env = os.environ.copy()
    env["APPMAGE_DEVICE_NAME"] = args.device
    env.setdefault("QGA_SOCKET_PATH", "/tmp/qemu-ga-browser-work.sock")
    uid = guest("id -u appmage", env).stdout.strip()
    if not uid.isdigit():
        raise RuntimeError(f"unable to resolve appmage UID: {uid!r}")

    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    artifact_dir = ARTIFACT_ROOT / timestamp
    artifact_dir.mkdir(parents=True, exist_ok=False)
    params = json.dumps({"url": args.url}, separators=(",", ":"))
    launch_command = (
        f"runuser -u appmage -- os-cfg rpc call OsBrowserRpc.openTab "
        f"'{params}' --uid {uid} --timeout 15000"
    )
    launch = guest(launch_command, env)
    time.sleep(max(0.0, args.settle_seconds))

    screenshot_name = f"browser-qualification-{timestamp}"
    shot = run(["just", "screenshot", screenshot_name], env=env, check=False)
    screenshot_path = ROOT / ".runtime" / "screenshots" / f"{screenshot_name}.png"
    metrics = guest(
        "uptime; printf '\n-- processes --\n'; "
        "ps -eo pid,comm,pcpu,pmem,rss,args --sort=-pcpu | head -n 30; "
        "printf '\n-- memory --\n'; free -m; "
        "printf '\n-- render nodes --\n'; ls -l /dev/dri 2>&1 || true",
        env,
    )
    journal = guest(
        "journalctl -b --no-pager -n 600 | "
        "grep -Ei 'webkit|browser|gstreamer|dmabuf|egl|gpu|wayfire' | tail -n 250 || true",
        env,
    )

    report = {
        "schemaVersion": 1,
        "capturedAt": timestamp,
        "device": args.device,
        "uid": int(uid),
        "url": args.url,
        "settleSeconds": args.settle_seconds,
        "limitations": [
            "OsBrowserRpc.openTab confirms launch routing, not page-load completion.",
            "Tab state, DOM readiness, frame timing, and GPU acceleration are not yet authoritative.",
        ],
        "launch": {"exitCode": launch.returncode, "stdout": launch.stdout, "stderr": launch.stderr},
        "screenshot": str(screenshot_path) if screenshot_path.exists() else None,
        "screenshotCommand": {"exitCode": shot.returncode, "stdout": shot.stdout, "stderr": shot.stderr},
        "metrics": metrics.stdout,
        "journal": journal.stdout,
    }
    report_path = artifact_dir / "report.json"
    report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    latest = ARTIFACT_ROOT / "latest.json"
    latest.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(report_path)
    return 0 if launch.returncode == 0 and shot.returncode == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
