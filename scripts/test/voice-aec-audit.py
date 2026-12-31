#!/usr/bin/env python3
"""TASK-686: list the ways sound can reach the Assistant without echo cancellation, on a live machine.

Run inside the guest as root (just voice-aec-audit --instance <n> [--uid <uid>]). Reads the
user's PipeWire graph (pw-dump) and reports:
  reference        what the canceller removes: only what is played into echo-cancel-sink (an
                   Audio/Sink), or everything the default sink plays (monitor mode)
  uncancelled_out  playback streams the canceller does not hear (they reach the mic as echo)
  raw_captures     capture streams that read a microphone without going through the canceller
                   (expected for the wake word while nothing plays; it is paused during voice sessions)
Exits 1 when sound escapes the reference or a voice/call capture reads the plain microphone.
"""
import argparse, json, os, pwd, subprocess, sys

ap = argparse.ArgumentParser()
ap.add_argument("--uid", type=int, default=1000)
args = ap.parse_args()
user = pwd.getpwuid(args.uid).pw_name
env = dict(os.environ, XDG_RUNTIME_DIR=f"/run/user/{args.uid}")
cmd = ["pw-dump"] if os.getuid() == args.uid else ["runuser", "-u", user, "--", "env", f"XDG_RUNTIME_DIR=/run/user/{args.uid}", "pw-dump"]
objs = json.loads(subprocess.run(cmd, env=env, capture_output=True, text=True, check=True).stdout)

nodes = {o["id"]: o["info"]["props"] for o in objs if o.get("type") == "PipeWire:Interface:Node" and o.get("info")}
links = [o["info"] for o in objs if o.get("type") == "PipeWire:Interface:Link" and o.get("info")]
defaults = {}
for o in objs:
    if o.get("type") == "PipeWire:Interface:Metadata" and o.get("props", {}).get("metadata.name") == "default":
        for m in o.get("metadata") or []:
            if m.get("key") in ("default.audio.sink", "default.audio.source"):
                defaults[m["key"]] = (m.get("value") or {}).get("name")
by_name = {p.get("node.name"): i for i, p in nodes.items()}
name = lambda i: nodes.get(i, {}).get("node.name", f"#{i}")
cls = lambda i: nodes.get(i, {}).get("media.class", "")
feeds = {}  # input node -> set of output nodes linked into it
for l in links:
    feeds.setdefault(l["input-node-id"], set()).add(l["output-node-id"])

report = {"defaults": defaults, "reference": None, "uncancelled_out": [], "raw_captures": []}
ref = by_name.get("echo-cancel-sink")
src = by_name.get("echo-cancel-source")
if ref is None or src is None:
    report["reference"] = "missing: the echo-cancel module is not loaded"
elif cls(ref) == "Audio/Sink":
    report["reference"] = "only what is played into echo-cancel-sink"
    for i, p in nodes.items():
        if cls(i) == "Stream/Output/Audio" and not p.get("node.name", "").startswith("echo-cancel"):
            targets = {name(t) for t, srcs in feeds.items() if i in srcs}
            if targets and "echo-cancel-sink" not in targets:
                report["uncancelled_out"].append({"stream": p.get("node.name"), "app": p.get("application.name"), "plays_to": sorted(targets)})
else:
    heard = sorted(name(o) for o in feeds.get(ref, ()))
    report["reference"] = f"everything played to: {', '.join(heard) or 'nothing linked yet'}"
    sink = defaults.get("default.audio.sink")
    if sink and heard and sink not in heard and by_name.get(sink) is not None:
        report["uncancelled_out"].append({"stream": "*", "plays_to": [sink], "why": "the reference is not on the default sink"})
for i, p in nodes.items():
    if cls(i) != "Stream/Input/Audio" or p.get("node.name", "").startswith("echo-cancel") or p.get("stream.capture.sink") == "true":
        continue
    srcs = feeds.get(i, set())
    mics = sorted(name(s) for s in srcs if cls(s).startswith("Audio/Source"))
    if mics and "echo-cancel-source" not in mics:
        report["raw_captures"].append({"stream": p.get("node.name"), "app": p.get("application.name"), "reads": mics})
print(json.dumps(report, indent=1))
must_cancel = [c for c in report["raw_captures"] if "voice-capture" in (c["stream"] or "") or "baresip" in (c["app"] or c["stream"] or "")]
sys.exit(1 if report["uncancelled_out"] or must_cancel or report["reference"].startswith("missing") else 0)
