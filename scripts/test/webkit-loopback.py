"""Sandboxed, ephemeral, media-free WebKitGTK loopback diagnostics."""
import gc
import subprocess
import json
import os
import re
from collections import Counter
from pathlib import Path
import sys
import tempfile
import gi

gi.require_version("Gtk", "4.0")
gi.require_version("WebKit", "6.0")
from gi.repository import Gtk, WebKit, GLib

if not os.getuid():
    raise SystemExit("Run as the desktop user")
# Never forward raw SDP or ICE credentials to the console.
def report_error(kind, value, tb):
    while tb.tb_next:
        tb = tb.tb_next
    sys.stdout.write(f"Diagnostic {kind.__name__} at line {tb.tb_lineno}\n")


sys.excepthook = report_error
log = tempfile.TemporaryFile()
# Rust tracing writes to stdout. Only the sanitized report escapes this process.
sys.stdout = os.fdopen(os.dup(1), "w", buffering=1)
os.dup2(log.fileno(), 1)
os.dup2(log.fileno(), 2)
os.environ.update(GST_DEBUG="webrtc*:5,webkitwebrtcrice*:7,webkitwebrtcicetransport:5", GST_DEBUG_NO_COLOR="1",
                  RICE_LOG="rice_proto::conncheck=debug")
Gtk.init()
def network_counts():
    # Restrict measurement to descendants of this isolated fixture.
    children = {}
    for line in subprocess.check_output(["ps", "-eo", "pid=,ppid=,comm="], text=True).splitlines():
        pid, parent, name = line.split(None, 2)
        children.setdefault(int(parent), []).append((int(pid), name))
    pending = [os.getpid()]
    network = []
    while pending:
        for pid, name in children.get(pending.pop(), []):
            pending.append(pid)
            if name.startswith("WebKitNetwork"):
                network.append(pid)
    sockets = subprocess.check_output(["ss", "-uanpH"], text=True).splitlines()
    result = []
    for pid in network:
        proc = Path("/proc") / str(pid)
        try:
            limits = next(line.split()[3:5] for line in (proc / "limits").read_text().splitlines()
                          if line.startswith("Max open files"))
            count = len(list((proc / "fd").iterdir()))
            udp = sum(f"pid={pid}," in line for line in sockets)
            tasks = list((proc / "task").iterdir())
            rice_threads = 0
            for task in tasks:
                try:
                    rice_threads += (task / "comm").read_text().startswith("webrtc-rice-")
                except FileNotFoundError:
                    pass
            result.append(dict(pid=pid, fd=count, udp=udp, limits=limits,
                               threads=len(tasks), riceThreads=rice_threads))
        except FileNotFoundError:
            continue
    return result


control = os.environ.get("WEBKIT_TEST_GC") == "1"
source = Path(__file__).with_name("webkit-rtc.js").read_text()
page = "<!doctype html><title>loading</title><script>" + source + """
const post=row=>window.webkit.messageHandlers.result.postMessage(JSON.stringify(row));
checkRTC((row,refs)=>{
  post({sample:true});
  setTimeout(async ()=>{
    if (CONTROL) {
      // Allow the close task to unwind, then exert bounded collection pressure.
      for(let i=0;i<12;i++){
        window.tmp=Array.from({length:50000},(_,n)=>({n,i}));
        window.tmp=null;
        await new Promise(resolve=>setTimeout(resolve,15));
        if(refs.every(r=>!r.deref())) break;
      }
      row.collected=refs.filter(r=>!r.deref()).length;
    }
    post(row);
  },100);
},30000);
</script>"""
page = page.replace("CONTROL", "true" if control else "false")
dns = os.environ.get("WEBKIT_TEST_VARIANT") == "dns"
if dns:
    page = "<!doctype html><script>" + source + """
    (async()=>{
      const post=row=>window.webkit.messageHandlers.result.postMessage(JSON.stringify(row));
      const a=new RTCPeerConnection({iceServers:[]}), b=new RTCPeerConnection({iceServers:[]});
      try {
        a.createDataChannel("dns");
        await a.setLocalDescription(await a.createOffer());
        await b.setRemoteDescription(a.localDescription);
        await b.setLocalDescription(await b.createAnswer());
        await a.setRemoteDescription(b.localDescription);
        const host=crypto.randomUUID()+".local";
        let settled=false;
        const candidate={candidate:"candidate:1 1 UDP 2122260223 "+host+" 9 typ host",sdpMLineIndex:0};
        a.addIceCandidate(candidate).then(()=>settled=true,()=>settled=true);
        await new Promise(resolve=>setTimeout(resolve,0));
        const pending=!settled;
        a.close();b.close();
        post({sample:true});
        await new Promise(resolve=>setTimeout(resolve,6000));
        await checkRTC(async row=>{
          await new Promise(resolve=>setTimeout(resolve,150));
          post({...row,pending});
        },30000);
      } catch(error) {
        post({result:false,failurePhase:"dns",reason:error.name});
      } finally {a.close();b.close();}
    })();
    </script>"""
failures = 0
baseline = None
for trial in range(1, 2 if dns else 101):
    loop = GLib.MainLoop()
    view = WebKit.WebView(network_session=WebKit.NetworkSession.new_ephemeral())
    window = Gtk.Window()
    window.set_child(view)
    results = []
    manager = view.get_user_content_manager()

    at_close = []

    def receive(_, value):
        if json.loads(value.to_string()).get("sample"):
            at_close.extend(network_counts())
            if control:
                gc.collect()
            return
        results.append(value.to_string())
        loop.quit()

    handler = manager.connect("script-message-received::result", receive)
    if not manager.register_script_message_handler("result", None):
        raise RuntimeError("Missing result handler")
    window.present()
    timeout = GLib.timeout_add_seconds(43, lambda: (loop.quit(), False)[1])
    offset = os.fstat(log.fileno()).st_size
    view.load_html(page, "https://fixture.invalid/")
    loop.run()
    manager.disconnect(handler)
    manager.unregister_script_message_handler("result", None)
    if results:
        GLib.source_remove(timeout)
        row = json.loads(results[0])
    else:
        row = {"result": False, "failurePhase": "view"}
    row["atClose"] = at_close
    row["after"] = network_counts()
    row["control"] = control
    if len(row["after"]) != 1:
        row["measurementError"] = "Expected one test NetworkProcess"
        failures += 1
    else:
        sample = row["after"][0]
        baseline = baseline or sample
        row["stable"] = (sample["pid"] == baseline["pid"] and
                         abs(sample["fd"] - baseline["fd"]) <= 5 and
                         abs(sample["threads"] - baseline["threads"]) <= 5 and
                         sample["riceThreads"] <= 2 and
                         abs(sample["udp"] - baseline["udp"]) <= 5)
        if not row["stable"]:
            failures += 1
        if row["result"] is not True:
            row["classification"] = ("near-limit" if int(sample["limits"][0]) - sample["fd"] <= 32
                                     else "other")
    window.destroy()
    size = os.fstat(log.fileno()).st_size - offset
    lines = os.pread(log.fileno(), size, offset).lower().splitlines()
    if dns:
        def first(token):
            return next((idx for idx, line in enumerate(lines) if token in line), -1)

        started = first(b"attempting address resolution")
        closing = first(b"attempting to close connection")
        completed = [idx for idx, line in enumerate(lines)
                     if b"unable to resolve address" in line or b"sdp for resolved address" in line]
        row["dnsTrace"] = [started, closing, completed[:1]]
        row["dnsVerified"] = bool(row.get("pending") and at_close and row["after"]
                                  and at_close[0]["pid"] == row["after"][0]["pid"]
                                  and 0 <= started < closing and completed and closing < completed[0])
        failures += int(not row["dnsVerified"])
    row["debug"] = {key: sum(key.encode() in line for line in lines)
                    for key in ("webrtcbin", "rice", "checking", "failed", "connected", "timeout", "error")}
    # Classify messages locally. Do not retain SDP, network addresses or IDs.
    patterns = ("received stun message", "sending response", "adding triggered check",
                "attempting nomination", "unknown nomination", "existing pair succeeded",
                "role conflict received", "failed integrity", "failed to perform check",
                "failed username validation", "error response", "use-candidate")
    row["stun"] = Counter(token for line in lines if b"conncheck.rs" in line
                          for token in patterns if token.encode() in line)
    labels = ("new selected pair", "component state changed to checking",
              "component state changed to connected", "component state changed to failed",
              "nothing special to do", "waiting for ", "gathering complete",
              "gathered candidate", "adding remote candidate", "processing sdp ice candidate",
              "remote credentials", "remote description", "local description",
              "incoming data", "unknown nomination", "triggered check", "allocating new socket",
              "failed to send data", "signaling end-of-candidates", "waiting close procedure")
    events = []
    objects = {}
    for line in lines:
        match = re.search(rb"\b(webkitwebrtcrice[a-z]*|webkitwebrtcicetransport|webrtcbin)\b", line)
        if not match:
            continue
        label = next((item for item in labels if item.encode() in line), None)
        if not label:
            continue
        obj = re.search(rb"<([^>]+)>", line)
        index = objects.setdefault(obj[1], len(objects)) if obj else -1
        events.append([index, label])
    row["traceCounts"] = Counter(event[1] for event in events)
    if row.get("snapshots") or row["result"] is not True:
        row["timeline"] = events[-100:]
        # Allow only fixed diagnostic tokens, never raw candidate lines.
        row["events"] = [[word for word in ("webrtcbin","rice","checking","failed","connected",
                          "timeout","error","nominated","selected","disconnected","gathering","complete")
                          if word.encode() in line] for line in lines
                         if (b"webrtcbin" in line or b"rice" in line)
                         and any(k in line for k in (b"ice state",b"connection state",b"failed",b"timeout",b"error",b"nominated",b"selected"))][-40:]
    sys.stdout.write(json.dumps(dict(trial=trial, **row))+"\n")
    sys.stdout.flush()
    failures += int(row["result"] is not True or row.get("closed") != ["closed","closed"])
    if row.get("measurementError") or row.get("result") == "unavailable":
        break
sys.exit(bool(failures))
