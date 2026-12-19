"""Isolated WebKitGTK mock camera test. No external navigation or saved consent."""
import json
import os
import sys
import gi

gi.require_version("Gtk", "4.0")
gi.require_version("WebKit", "6.0")
from gi.repository import Gtk, WebKit, GLib

if not os.getuid():
    raise SystemExit("Run as the desktop user")
Gtk.init()
# Independent of ICE. Use exactly the same fixture on stock.
page = """<!doctype html><title>loading</title><body>
<video muted playsinline width="320" height="240"></video>
<script>
(async()=>{
  let stream, stage="capture", outcome;
  const video=document.querySelector("video");
  function waitFor(task) {
    let timer;
    return Promise.race([task,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new DOMException(stage+" timed out","TimeoutError")),5000);
    })]).finally(()=>clearTimeout(timer));
  }
  try {
    stream=await waitFor(navigator.mediaDevices.getUserMedia({video:true,audio:false}));
    const track=stream.getVideoTracks()[0], live=track.readyState;
    video.muted=true;
    video.playsInline=true;
    stage="loadedmetadata";
    const metadata=new Promise(resolve=>video.addEventListener("loadedmetadata",resolve,{once:true}));
    video.srcObject=stream;
    if (video.readyState<1) await waitFor(metadata);
    stage="play";
    await waitFor(video.play());
    stage="frame";
    const frames=await waitFor(new Promise(resolve=>{
      video.requestVideoFrameCallback((_,meta)=>resolve(meta.presentedFrames));
    }));
    track.stop();
    outcome={stage:"stop",frames,capture:live+"-"+track.readyState};
  }catch(e){
    outcome={stage,error:e.name,reason:e.name==="TimeoutError"?stage+" timed out":e.name,
      ready:video.readyState,paused:video.paused,visibility:document.visibilityState};
  }finally{
    stream?.getTracks().forEach(t=>t.stop());
    video.srcObject=null;
  }
  document.title=JSON.stringify(outcome);
})();
</script>"""
failures=0
for allow in (False, True) * 5:
    loop = GLib.MainLoop()
    view = WebKit.WebView(network_session=WebKit.NetworkSession.new_ephemeral())
    settings = view.get_settings()
    settings.set_enable_media_stream(True)
    settings.set_enable_mock_capture_devices(True)
    if not settings.get_enable_mock_capture_devices():
        raise SystemExit("No mock camera")
    window = Gtk.Window()
    window.set_default_size(640, 480)
    window.set_child(view)
    requests = []

    def permission(webview, request):
        if (isinstance(request, WebKit.UserMediaPermissionRequest)
                and settings.get_enable_mock_capture_devices()
                and WebKit.user_media_permission_is_for_video_device(request) and not WebKit.user_media_permission_is_for_audio_device(request)):
            requests.append("mock-video")
            if allow:
                request.allow()
            else:
                request.deny()
        else:
            request.deny()
        return True

    def title(webview, _):
        if (webview.get_title() or "").startswith("{"):
            loop.quit()

    view.connect("permission-request", permission)
    view.connect("notify::title", title)
    window.present()
    timeout = GLib.timeout_add_seconds(25, lambda: (loop.quit(),False)[1])
    view.load_html(page, "https://fixture.invalid/")
    loop.run()
    result = view.get_title()
    window.destroy()
    row=json.loads(result) if (result or "").startswith("{") else {"stage":"view","error":"timeout"}
    ok=(row.get("capture")=="live-ended" and row.get("frames",0)>0 if allow else
        row.get("stage")=="capture" and row.get("error")=="NotAllowedError")
    passed=bool(ok and requests==["mock-video"])
    failures+=int(not passed)
    sys.stdout.write(json.dumps(dict(allow=allow,passed=passed,**row))+"\n")
    if row["stage"]!="view":
        GLib.source_remove(timeout)
if failures:
    raise SystemExit(f"{failures} mock capture checks failed")
