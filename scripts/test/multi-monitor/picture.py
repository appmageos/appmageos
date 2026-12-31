# What each monitor's picture can do is asked from the driver, and the settings Settings > Display writes to
# wayfire.ini reach the monitor they name and no other. Headless outputs stand in: a real cable, a real monitor with
# a variable refresh rate and DDC/CI stay live checks.
import os, subprocess
from session import RUN, check, compositor, finish, ipc, until

os.environ["WAYFIRE_PLUGIN_PATH"] = RUN + "/plugins"
subprocess.run(["sh", "-c", f"meson setup {RUN}/plugins /workspace/subsystems/wayfire-remote >/dev/null && meson compile -C {RUN}/plugins -j 2 appmage-remote >/dev/null"], check=True)
subprocess.run(["sh", "-c", f"cc -shared -fPIC -o {RUN}/small-card.so /workspace/scripts/test/multi-monitor/small-card.c $(pkg-config --cflags wlroots-0.20) -ldl"], check=True)
os.environ["LD_PRELOAD"] = RUN + "/small-card.so"
wayfire = compositor([("1920x1080", "0,0", 1), ("2560x1440", "1920,0", 1)], plugins="ipc ipc-rules appmage-remote")
del os.environ["LD_PRELOAD"]
ONE, TWO = "HEADLESS-1", "HEADLESS-2"
picture = lambda: ipc("appmage/output-picture")["outputs"]
try:
    first = picture()
    check(set(first) == {ONE, TWO}, f"every monitor is listed: {first}")
    check(all(not v["on"] for p in first.values() for v in p.values()), "nothing is on that was not chosen")
    ini = RUN + "/wf.ini"
    text = open(ini).read()
    marker = f"[output:{TWO}]\n"
    check(marker in text, "the monitor has its section")
    open(ini, "w").write(text.replace(marker, marker + "vrr = true\ndepth = 10\n"))
    for key in ("tenBit", "vrr"):
        if first[TWO][key]["supported"]:
            check(until(lambda: picture()[TWO][key]["on"], 5), f"{key} is on where it was chosen")
        else:
            check(not picture()[TWO][key]["on"], f"{key}: this monitor cannot, and it is not claimed")
        check(not picture()[ONE][key]["on"], f"{key} stays off on the other monitor")
    open(ini, "w").write(text)
    check(until(lambda: not any(v["on"] for v in picture()[TWO].values()), 5), "taken away again, both are off")
    # Whether the driver can show an arrangement is asked before it is applied, and asking changes nothing.
    ask = lambda *outputs: ipc("appmage/test-arrangement", {"outputs": list(outputs)})
    layout = lambda: [(o["name"], o["geometry"]) for o in ipc("window-rules/list-outputs")]
    before = layout()
    size = lambda name, w, h: {"name": name, "enabled": True, "width": w, "height": h, "refresh": 60000}
    check(ask(size(ONE, 1920, 1080), size(TWO, 1366, 768)).get("ok") is True, "two monitors it can show")
    check(ask({"name": TWO, "enabled": False}).get("ok") is True, "one switched off")
    check(ask(size(ONE, 1920, 1080), size(TWO, 15360, 4320)).get("ok") is False, "what the graphics card refuses is refused")
    check("error" in ask({"name": ONE}), "an incomplete question is not answered")
    check(layout() == before, "nothing on the screens changed")
finally:
    finish(wayfire)
