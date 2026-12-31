# What the panels of one more monitor cost: a web process for each, against pages that share the main panels' processes.
# Run by hand: ONLY=panel-cost.py scripts/test/multi-monitor/headless.sh
import sys
from session import check, compositor, finish, routes, settled, start, surfaces, until

PAGE = """<!doctype html><body style="margin:0;height:100vh;background:#223"><script type="module">
import "/client/components/overlays/OverlayPlacement.js";
import "/client/PanelGeometry.js";
const send = message => window.webkit.messageHandlers.desktop.postMessage(JSON.stringify(message));
if (!new URLSearchParams(location.search).get("overlay")) {
  window.webkit.messageHandlers.loader.postMessage(JSON.stringify({ action: "hide" }));
  for (const output of ["", ...COPIES]) for (const [id, edge] of [["top", "top"], ["dock", "bottom"]])
    send({ action: "create_window", id: `panel_${id}${output && "@" + output}`, title: "Panel", layer: "top", anchors: `${edge},left,right`, height: 48, exclusiveZone: 48, visible: true,
      url: "http://localhost:7070/desktop?overlay=panel", ...(output ? { output } : {}), ...(output && SHARED ? { sharePageWith: `panel_${id}` } : {}) });
}
</script></body>"""

wayfire = compositor([("1366x768", "0,0", 1), ("1366x768", "1366,0", 1)])
main, other = "HEADLESS-1", "HEADLESS-2"
results = {}
for name, copies, shared in (("two panels, one monitor", [], False), ("a process for each panel", [other], False), ("shared processes", [other], True)):
    page = PAGE.replace("COPIES", str(copies)).replace("SHARED", "true" if shared else "false").encode()
    routes["/desktop"] = lambda _query, page=page: ("text/html", page)
    shell = start([])
    panels = lambda output: sum(1 for _, layer, *_ in surfaces().get(output, []) if layer == "top")
    check(until(lambda: panels(main) == 2 and panels(other) == 2 * len(copies)), f"{name}: the panels are on their monitors ({panels(main)}, {panels(other)})")
    results[name] = settled(shell.pid)
    sys.stdout.write(f"MEMORY {name}: shell {results[name][0]:.0f} MB, web processes {results[name][1]:.0f} MB\n")
    shell.terminate(); shell.wait()
    until(lambda: not any(surfaces().values()), 10)
finish(wayfire)
