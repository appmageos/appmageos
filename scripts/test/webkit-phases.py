"""Fresh-navigation comparisons. Trace runs are separate from the timed matrix."""

SITES = ("portal", "https://www.apple.com/", "https://www.cloudflare.com/",
         "https://www.ikea.com/", "https://www.theguardian.com/international")
VARIANTS = ("stock", "1.4", "1.5")
TRACE_SITES = (*SITES[1:], "https://www.wikipedia.org/")


def trace_plan():
    return [(trial, site, engine) for trial in range(5)
            for site in range(len(TRACE_SITES))
            for engine in (("chrome", "webkit") if (trial + site) % 2 else ("webkit", "chrome"))]


def trace_viewport(viewport):
    return len(viewport) == 3 and viewport[:2] == [1198, 685] and abs(viewport[2] - 2) <= .001


def chrome_spans(rows, frame):
    marker, = (r for r in rows if r["name"] == "firstContentfulPaint"
               and r.get("args", {}).get("frame") == frame)
    t = marker["ts"] / 1000
    spans = [("FirstContentfulPaint", t, t)]
    for row in rows:
        if (row.get("ph") == "X" and row["pid"] == marker["pid"]
                and row["tid"] == marker["tid"] and row.get("dur", 0) > 0
                and "devtools.timeline" in row.get("cat", "devtools.timeline").split(",")
                and row["name"].isalpha() and len(row["name"]) < 45):
            spans.append((row["name"], row["ts"] / 1000, (row["ts"] + row["dur"]) / 1000))
    return spans


def after_paint(events, timing):
    paint, = (a for k, a, _ in events if k == "FirstContentfulPaint")
    start, end = timing["fcp"], timing["load"]
    offset = paint - start
    result = dict(span=max(0, end - start), fcp=start, load=end)
    work = []
    previous = 0
    for key, kinds in [
        ("style", {"RecalculateStyles", "UpdateLayoutTree"}),
        ("layout", {"Layout"}),
        ("paint", {"Paint", "Composite", "CompositeLayers", "PrePaint"}),
        ("script", {"EvaluateScript", "FunctionCall", "TimerFire", "ObserverCallback",
                    "EventDispatch", "FireAnimationFrame", "RunMicrotasks", "EvaluateModule"}),
        ("pending", set()),
    ]:
        if key == "pending":
            resources = [r for r in timing["resources"] if r["responseEnd"]]
            work.extend((r["start"], r["responseEnd"]) for r in resources)
            result["scripts"] = sum(r["kind"] == "script" for r in resources)
            result["late"] = [r["kind"] for r in resources if start < r["responseEnd"] <= end
                              and r["responseEnd"] >= end - 100]
        else:
            work.extend((a - offset, b - offset) for k, a, b in events if k in kinds)
        total = coverage(work, start, end)
        result[key] = round(total - previous, 2)
        previous = total
    result["other"] = round(result["span"] - previous, 2)
    return result


def plan():
    return [(trial, site, VARIANTS[(trial + i + offset) % 3])
            for trial in range(5) for i, site in enumerate(SITES)
            for offset in range(3)]


def intervals(timing):
    pairs = (("responseEnd", "interactive"), ("interactive", "dcl"),
             ("responseEnd", "dcl"), ("fcp", "dcl"), ("dcl", "dclEnd"),
             ("dcl", "load"), ("fcp", "load"), ("load", "lcp"))
    return {a + "_" + b: timing[b] - timing[a]
            if timing.get(a) is not None and timing.get(b) is not None else None
            for a, b in pairs}


def coverage(spans, start, end):
    """Union of timestamp intervals clipped to the phase, in milliseconds."""
    cursor, elapsed = start, 0
    for left, right in sorted(spans):
        if left >= end:
            break
        elapsed += max(0, min(right, end) - max(cursor, left))
        cursor = max(cursor, right)
    return elapsed


def summarize_trace(events, timing):
    # The inspector clock starts before navigation. Use the shared paint marker.
    paint, = (a for k, a, _ in events if k == "FirstContentfulPaint")
    offset = paint - timing["fcp"]
    render = {"RecalculateStyles", "Layout", "Paint", "Composite"}
    script = {"EvaluateScript", "FunctionCall", "TimerFire", "ObserverCallback",
              "EventDispatch", "FireAnimationFrame"}
    drawing = [(a - offset, b - offset) for k, a, b in events if k in render]
    work = drawing + [(a - offset, b - offset) for k, a, b in events if k in script]
    resources = [(r["start"], r["responseEnd"]) for r in timing["resources"] if r["responseEnd"]]
    result = {}
    for left, right in (("fcp", "dcl"), ("dcl", "load")):
        a, b = timing[left], timing[right]
        painted = coverage(drawing, a, b)
        result[left + "_" + right] = dict(
            span=b - a, render=round(painted, 2),
            script=round(coverage(work, a, b) - painted, 2),
            resource=round(coverage(resources, a, b), 2),
            uncovered=round(max(0, b - a) - coverage(work + resources, a, b), 2))
    return result


def check_mappings(rows, expected):
    if set(rows) != {"parent", "web", "network"} or any(m != expected for m in rows.values()):
        raise ValueError("missing or mixed engine mappings")


def target_url(site, portal):
    from urllib.parse import urlsplit
    url = portal if site == "portal" else site
    parts = urlsplit(url)
    if (site not in SITES or parts.scheme != "https" or not parts.hostname
            or parts.netloc != parts.hostname or parts.query or parts.fragment
            or (site == "portal" and parts.path != "/")):
        raise ValueError("invalid public benchmark URL")
    return url


def visit(url):
    import gi
    import json
    import os
    from pathlib import Path
    import sys
    import tempfile
    if not os.getuid():
        raise RuntimeError("WebView must run unprivileged")
    gi.require_version("Gtk", "4.0")
    gi.require_version("WebKit", "6.0")
    from gi.repository import GLib, Gtk, WebKit
    Gtk.init()
    loop = GLib.MainLoop()
    script = Path(__file__).with_name("webkit-navigation.js").read_text()
    result = {"error": "timeout"}
    window = Gtk.Window()
    window.set_default_size(1198, 685)
    window.set_decorated(False)
    with tempfile.TemporaryDirectory() as root:
        session = WebKit.NetworkSession.new(root + "/data", root + "/cache")
        view = WebKit.WebView(network_session=session)
        window.set_child(view)
        window.present()

        def finish(reason):
            result["error"] = reason
            loop.quit()
            return False

        def read(sender, response):
            try:
                data = json.loads(sender.evaluate_javascript_finish(response).to_string())
            except (GLib.Error, ValueError):
                return finish("evaluation")
            if not data:
                return finish("incomplete")
            if data["hidden"] or data["blocked"] or data["type"] != "navigate":
                return finish("hidden, blocked or wrong navigation")
            result.update(data)
            result["intervals"] = intervals(data)
            return finish(None)

        def poll(callback):
            view.evaluate_javascript(script, -1, "phases", None, None, callback)
            return False

        def loaded(sender, event):
            if event == WebKit.LoadEvent.FINISHED:
                poll(lambda *_: GLib.timeout_add(1000, poll, read))

        view.connect("load-changed", loaded)
        view.connect("load-failed", lambda *_: finish("load failed"))
        view.connect("web-process-terminated", lambda *_: finish("process terminated"))
        window.connect("close-request", lambda *_: finish("closed"))
        GLib.timeout_add_seconds(45, lambda: finish("timeout"))
        view.load_uri(url)
        loop.run()
        sys.stdout.write(json.dumps(result) + "\n")
        sys.stdout.flush()
        # Keep this disposable WebView alive until the controller checks process mappings.
        sys.stdin.readline()
        window.destroy()


if __name__ == "__main__":
    import sys
    visit(sys.argv[1])
