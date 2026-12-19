import os,sys,subprocess,json,tempfile,time,signal
from pathlib import Path
assert os.getuid()
root=Path.cwd()
url, baseline,*benchmark=sys.argv[1:]
trace = benchmark == ["trace"]
if trace:
    import runpy
    benchmark = []
    phase = runpy.run_path(str(Path(__file__).with_name("webkit-phases.py")))
    if baseline != "chrome" or url not in phase["TRACE_SITES"]:
        raise ValueError("Invalid diagnostic target")
    binary = Path(os.environ["WEBKIT_BENCH_CHROME"])
    events = []
    complete = False
elif benchmark:
    import re,runpy
    suite,=benchmark
    if baseline!="chrome" or not re.fullmatch(r"http://127\.0\.0\.1:[0-9]+/",url):
        raise ValueError("Expected local benchmark")
    bench=runpy.run_path(str(Path(__file__).with_name("webkit-bench.py")))
    if suite not in bench["SUITES"]:
        raise ValueError("Unknown benchmark")
    binary=Path(os.environ["WEBKIT_BENCH_CHROME"])
else:
    binary=root/{"chrome":"official/opt/google/chrome/chrome", "chromium":"usr/lib/chromium/chromium"}[baseline]
    expr=sys.stdin.read()
    assert url.startswith("https://")
with tempfile.TemporaryDirectory(prefix="browser-parity-") as private:
    env={**os.environ,"HOME":private,"XDG_CONFIG_HOME":private+"/config","XDG_CACHE_HOME":private+"/cache","XDG_DATA_HOME":private+"/data"}
    if baseline=="chromium":env["LD_LIBRARY_PATH"]=str(root/"usr/lib")
    read,writer=os.pipe()
    reader,write=os.pipe()
    def setup():
        os.dup2(read,3,inheritable=True)
        os.dup2(write,4,inheritable=True)
        os.set_inheritable(3,True);os.set_inheritable(4,True)
    cmd=[str(binary),"--user-data-dir="+private+"/profile","--no-first-run","--no-default-browser-check","--disable-sync","--password-store=basic","--disable-background-networking","--ozone-platform=wayland","--force-device-scale-factor=2","--remote-debugging-pipe","about:blank"]
    if benchmark:cmd.insert(-1,"--start-fullscreen")
    proc=subprocess.Popen(cmd,env=env,cwd=private,preexec_fn=setup,close_fds=False,start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    os.close(read);os.close(write)
    seq=0
    buf=b""
    def call(method,args=None,sid=None):
        global seq,buf,complete
        seq+=1
        req=dict(id=seq,method=method,params=args or {})
        if sid:req["sessionId"]=sid
        os.write(writer,json.dumps(req).encode()+b"\0")
        while True:
            while b"\0" not in buf:
                part=os.read(reader,65536)
                if not part:raise RuntimeError("Browser pipe closed")
                buf+=part
            raw,buf=buf.split(b"\0",1)
            reply=json.loads(raw)
            if trace and reply.get("method") == "Tracing.dataCollected":
                events.extend(reply["params"]["value"])
            if trace and reply.get("method") == "Tracing.tracingComplete":
                if reply["params"].get("dataLossOccurred"):
                    raise ValueError("Incomplete trace")
                complete = True
            if reply.get('id')==seq:
                if 'error' in reply:raise RuntimeError(method)
                return reply['result']
    def timeout(*args):raise TimeoutError()
    signal.signal(signal.SIGALRM,timeout)
    signal.alarm(1820 if benchmark else 70)
    try:
        targets=call("Target.getTargets")["targetInfos"]
        target,=[t for t in targets if t["type"]=="page"]
        sid=call("Target.attachToTarget",dict(targetId=target["targetId"],flatten=True))["sessionId"]
        def run(method,**kwargs):return call(method,kwargs,sid)
        if not benchmark:
            run("Emulation.setDeviceMetricsOverride",width=1198,height=685,deviceScaleFactor=2,mobile=False)
        def evaluate(code):
            return run("Runtime.evaluate",expression=code,returnByValue=True,timeout=2500)["result"].get("value")
        for _ in range(50):
            if evaluate('location.href==="about:blank" && document.readyState==="complete"'):break
            time.sleep(.1)
        else:raise RuntimeError("initial blank")
        time.sleep(2)
        if trace:
            expr = Path(__file__).with_name("webkit-navigation.js").read_text()
            call("Tracing.start", dict(categories="devtools.timeline,blink.user_timing,loading",
                                       transferMode="ReportEvents"))
            nav = run("Page.navigate", url=url)
            for _ in range(100):
                time.sleep(.25)
                if evaluate("document.readyState==='complete' && location.protocol==='https:'"):
                    break
            time.sleep(1.2)
            timing = json.loads(evaluate(expr))
            call("Tracing.end")
            while not complete:
                time.sleep(.05)
                call("Browser.getVersion")
            spans = phase["chrome_spans"](events, nav["frameId"])
            sys.stdout.write(json.dumps(dict(timing=timing, events=spans))+"\n")
            call("Browser.close")
            sys.exit(0)
        if benchmark:
            if run("Page.navigate",url=url).get("errorText"):
                raise RuntimeError("Benchmark navigation failed")
            status=bench["measure_chrome"](suite,evaluate)
            call("Browser.close")
            sys.exit(status)
        out=[]
        for stage in range(2):
            if stage:
                run("Page.navigate",url="about:blank")
                for _ in range(30):
                    if evaluate('location.href==="about:blank"'):break
                    time.sleep(.1)
                else:raise RuntimeError("blank")
            nav=run("Page.navigate",url=url)
            value=None
            if not nav.get("errorText"):
                for _ in range(80):
                    time.sleep(.25)
                    value=evaluate(expr)
                    if value:
                        time.sleep(1.5)
                        value=evaluate(expr)
                        break
            out.append(value)
            if not value or value.get('blocked'):break
        sys.stdout.write(json.dumps(out)+"\n")
        call("Browser.close")
    finally:
        signal.alarm(0)
        try:proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid,signal.SIGTERM)
            proc.wait(timeout=5)
