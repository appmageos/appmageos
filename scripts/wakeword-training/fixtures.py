#!/usr/bin/env python3
"""Makes the two test clips of wakeword-server from a held-out LibriTTS speaker (CC BY 4.0): one
"Hey AppMage" the model hears clearly and one "hey app" it ignores.
usage: fixtures.py <clips.json> <out_dir>"""
import json
import shutil
import sys
from pathlib import Path

rows = [r for r in json.load(open(sys.argv[1])) if r["set"] == "libritts"]
wake = max((r for r in rows if r["expect"]), key=lambda r: (r["p"], -Path(r["file"]).stat().st_size))
miss = min((r for r in rows if r["text"] == "hey app"), key=lambda r: r["p"])
for row, name in ((wake, "hey_appmage.wav"), (miss, "not_wake.wav")):
    shutil.copy(row["file"], Path(sys.argv[2]) / name)
    print(name, row["voice"], repr(row["text"]), round(row["p"], 3))
