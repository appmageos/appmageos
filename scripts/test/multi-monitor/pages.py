# Stand-in pages for the desktop, a panel and the system overlay, shared by overlays.py and outages.py. They use the
# real client modules (OverlayPlacement.js, PanelGeometry.js); what they do and measure comes back as requests.
import json, queue
from session import IMPORTS, routes

requests, drawn = queue.Queue(), queue.Queue()
touched, desktop_clicks = queue.Queue(), queue.Queue()  # clicks the overlay's page and the desktop's page got

SCRIPT = """<!doctype html>""" + IMPORTS + """<body style="margin:0;height:100vh;background:%s"><script type="module">
import { shellSurfaceId } from "/client/ShellSurface.js";
const send = message => window.webkit.messageHandlers.desktop.postMessage(JSON.stringify(message));
%s
</script></body>"""
DESKTOP = SCRIPT % ("#14a03c", """
document.addEventListener("pointerdown", event => fetch(`/desktop-clicked?x=${event.clientX}&y=${event.clientY}`));
window.webkit.messageHandlers.loader.postMessage(JSON.stringify({ action: "hide" })); // the native cover shown while the desktop loads
let shown = [];
function show(panels) {
  for (const { id } of shown) send({ action: "destroy_window", id: `panel_${id}` });
  shown = panels;
  for (const { id, position, height, autoHide } of panels) {
    const side = ["left", "right"].includes(position);
    send({ action: "create_window", id: `panel_${id}`, title: "Panel", layer: "top", anchors: side ? `${position},top,bottom` : `${position},left,right`,
      [side ? "width" : "height"]: height, exclusiveZone: autoHide ? 0 : height, visible: true,
      url: `http://localhost:7070/desktop?overlay=panel&panelId=${id}&panels=${encodeURIComponent(JSON.stringify(panels))}` });
  }
}
show([{ id: "top", position: "top", height: 48 }]);
(async () => { for (;;) { const panels = await (await fetch("/panels")).json(); if (panels) show(panels); } })();
send({ action: "create_window", id: "system_overlay", title: "Overlay", layer: "overlay", anchors: "top,bottom,left,right",
  backgroundColor: "rgba(0,0,0,0)", visible: false, url: "http://localhost:7070/desktop?overlay=system_overlay" });""")
PANEL = SCRIPT % ("#223", """
document.body.title = "What this applet is";
document.addEventListener("pointerdown", event => fetch(`/clicked?surface=${shellSurfaceId()}&x=${event.clientX}`));
import { panelLayout } from "/client/PanelGeometry.js";
const query = new URLSearchParams(location.search), panels = JSON.parse(query.get("panels"));
// Read at the time of a click in the real panel; WebKit can give a new page the first monitor's size.
setInterval(() => fetch("/place?" + new URLSearchParams({ of: panels.length, id: query.get("panelId"), ...panelLayout(panels, screen).panels.get(query.get("panelId")) })), 300);""")
OVERLAY = SCRIPT % ("transparent", """
import { OverlayPlacement } from "/client/components/overlays/OverlayPlacement.js";
const configure = properties => send({ action: "configure_window", id: shellSurfaceId(), properties });
let output = null;
const placement = new OverlayPlacement({ configure, currentOutput: () => output });
window.addEventListener("appmage-overlay-output", event => { output = event.detail.output; placement.arrived(output); });
configure({ visible: true, keyboardMode: "none" });
configure({ visible: false });
configure({ reportOutput: true });
document.addEventListener("pointerdown", () => fetch("/touched?" + new URLSearchParams({ output })));
fetch("/ready?overlay");
for (;;) {
  const place = await (await fetch("/next")).json();
  if (!place) continue;
  if (place.hide) { document.body.style.background = "transparent"; configure({ visible: false }); continue; }
  const started = performance.now(), result = await placement.place(place);
  if (place.show) document.body.style.background = "#c03050"; // seen in the monitor's pixels
  if (place.show) configure({ visible: true, keyboardMode: "exclusive" });
  await fetch("/drawn?" + new URLSearchParams({ output, width: innerWidth, ms: Math.round(performance.now() - started), ...result }));
}""")


def page(query):
    kind = query.get("overlay", ["desktop"])[0]
    return "text/html", {"desktop": DESKTOP, "panel": PANEL, "system_overlay": OVERLAY}[kind].encode()


def following(source):
    def run(_):
        try:
            return "application/json", json.dumps(source.get(timeout=1)).encode()
        except queue.Empty:
            return "application/json", b"null"
    return run


def note(name):
    def run(query):
        found = {key: values[0] for key, values in query.items()}
        if name == "clicked":
            clicks.append(found)
            requests.put({"surface": found["surface"]})  # the server's part: the request names the clicked window
        elif name == "place":
            places[found["id"]] = (int(found["of"]), *(int(float(found[key])) for key in ("x", "y", "width", "height")))
        elif name == "touched":
            touched.put(found)
        elif name == "desktop-clicked":
            desktop_clicks.put(found)
        elif name == "drawn":
            drawn.put(found)
        return "text/plain", b"ok"
    return run


clicks = []
places = {}  # what each panel's page says now: (panels in the set, x, y, width, height)
sets = queue.Queue()
routes.update({"/desktop": page, "/next": following(requests), "/panels": following(sets), "/place": note("place"), "/clicked": note("clicked"), "/drawn": note("drawn"), "/touched": note("touched"), "/desktop-clicked": note("desktop-clicked"), "/ready": note("ready")})
