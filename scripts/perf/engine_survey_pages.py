"""Pages for `just engine-survey`: one web feature each, at a realistic and a large size, and public sites.

Every page is plain HTML without a library, so a difference between engines is the engine's.
PAGES: name -> (group, html body, css). SITES: name -> address. The "hog" pages run only when asked for: --pages 'hog-.*'."""
import struct, zlib

TEXT = "<p>The quick brown fox jumps over the lazy dog while the page is read from top to bottom, line by line, like any other page.</p>"
def many(n, html): return "".join(html.replace("#", str(i)) for i in range(n))
def cards(n, inner=""): return "<div class=grid>" + many(n, f"<div class=card>{inner}<b>Card #</b>{TEXT}</div>") + "</div>"
GRID = ".grid{display:grid;grid-template-columns:repeat(3,1fr);gap:24px}.card{padding:20px;min-height:180px;border-radius:16px;background:#ffffffcc}"
PHOTO = "body{background:linear-gradient(120deg,#f6d365,#fda085,#a18cd1,#84fab0) fixed}"
SPIN = "@keyframes mv{from{transform:translateX(0) rotate(0)}to{transform:translateX(240px) rotate(40deg)}}@keyframes fd{from{opacity:.2}to{opacity:1}}"
ORB = "<div class=orb></div>"
PLACES = ".orb:nth-child(1){left:0}.orb:nth-child(2){left:30%}.orb:nth-child(3){left:60%;top:300px}.orb:nth-child(4){left:80%}"
ENDLESS = "%s<div id=s style='position:absolute;inset:0;overflow:auto'><div style='height:6000px;padding:80px'>%s</div></div>"
ENDLESS_CSS = SPIN + ".e{display:block;width:120px;height:120px;background:#38f;border-radius:24px;animation:mv 2s linear infinite alternate}"
def canvas(js, w="innerWidth*devicePixelRatio", h="innerHeight*devicePixelRatio", kind="2d"):
    return f"<canvas id=c style='width:100vw;height:100vh;display:block'></canvas><script>const c=document.getElementById('c');c.width={w};c.height={h};const g=c.getContext('{kind}');{js}</script>"
def loop(js): return "let n=0;const f=()=>{n++;" + js + ";requestAnimationFrame(f)};f()"
GLSL = "const s=(t,q)=>{const o=g.createShader(t);g.shaderSource(o,q);g.compileShader(o);return o},p=g.createProgram();g.attachShader(p,s(g.VERTEX_SHADER,'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}'));g.attachShader(p,s(g.FRAGMENT_SHADER,'precision highp float;uniform float t;void main(){vec2 u=gl_FragCoord.xy/400.;gl_FragColor=vec4(.5+.5*sin(u.x+t),.5+.5*sin(u.y-t),.5+.5*sin(u.x*u.y+t),1.);}'));g.linkProgram(p);g.useProgram(p);g.bindBuffer(g.ARRAY_BUFFER,g.createBuffer());g.bufferData(g.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),g.STATIC_DRAW);g.enableVertexAttribArray(0);g.vertexAttribPointer(0,2,g.FLOAT,false,0,0);const t=g.getUniformLocation(p,'t');"
def svg(sd, r): return f"<svg viewBox='0 0 1200 700' width=100%><defs><filter id=f x=-20% y=-20% width=140% height=140%><feGaussianBlur stdDeviation={sd} /><feColorMatrix type=saturate values=2 /></filter></defs>" + "".join(f"<g filter='url(#f)'><circle cx={120+i%6*190} cy={120+i//6*220} r={r} fill='hsl({i*29} 80% 60%)'/></g>" for i in range(12)) + "</svg>"
ORB_LARGE = ".orb{position:absolute;top:-200px;width:900px;height:900px;border-radius:50%;background:#7c5cff88;filter:blur(90px)}" + PLACES
WALL = ".w{position:fixed;inset:0;background:url('/photo.png?w=2880&h=1800&n=5') center/cover;z-index:-1}"
PULSE = "@keyframes pu{to{opacity:.3;transform:scale(1.4)}}.pulse{display:inline-block;width:14px;height:14px;border-radius:50%;background:#0c8;animation:pu 1s infinite alternate}"
MOVE = SPIN + ".mv{position:relative;width:60px;height:60px;background:#f80;display:inline-block;animation:mv 3s infinite alternate}"
def glass(n, blur, inner="", move=0):
    """our panels: wallpaper, glass, a soft shadow and a gradient; optionally small endless animations"""
    body = "<div class=w></div><div class=grid>" + many(n, f"<div class='card glass'><b>Panel #</b>{inner}{TEXT}</div>") + "</div>" + many(move, "<i class=mv></i>")
    return body, WALL + GRID + PULSE + MOVE + f".glass{{background:linear-gradient(140deg,#fff8,#fff3);backdrop-filter:blur({blur}px) saturate(1.4);box-shadow:0 16px 48px #0015,inset 0 1px 0 #fff6}}"
def blurred(size, radius, n=1): return many(n, ORB), f".orb{{position:absolute;top:0;width:{size}px;height:{size}px;border-radius:50%;background:#7c5cff;filter:blur({radius}px)}}" + PLACES
PAGES = {
    "control": ("control", "<h1>Empty page</h1>", ""),
    "control-scroll": ("control", many(60, TEXT), ""),
    "blur-small": ("filter", many(4, ORB), ".orb{position:absolute;top:120px;width:180px;height:180px;border-radius:50%;background:#7c5cff;filter:blur(12px)}" + PLACES),
    "blur-large": ("filter", many(3, ORB), ORB_LARGE),
    "blur-large-moving": ("filter", many(3, ORB), SPIN + ORB_LARGE + ".orb{animation:mv 6s infinite alternate}body{overflow:hidden}"),
    "drop-shadow-24": ("filter", cards(24), GRID + ".card{filter:drop-shadow(0 18px 24px #2048)}"),
    "drop-shadow-moving": ("filter", cards(6), GRID + SPIN + ".card{background:#fda;filter:drop-shadow(0 24px 30px #2048);animation:fd 3s infinite alternate}"),
    "svg-filter-12": ("filter", svg(8, 80), ""),
    "svg-filter-large": ("filter", svg(40, 170), ""),
    "backdrop-1": ("backdrop", many(40, TEXT) + "<div class=bar>Bar</div>", PHOTO + ".bar{position:fixed;inset:0 0 auto 0;height:64px;background:#fff6;backdrop-filter:blur(12px)}"),
    "backdrop-10": ("backdrop", cards(10), PHOTO + GRID + ".card{background:#fff5;backdrop-filter:blur(12px)}"),
    "backdrop-30": ("backdrop", cards(30), PHOTO + GRID + ".card{background:#fff5;backdrop-filter:blur(20px)}"),
    "backdrop-nested-4": ("backdrop", "<div class=n>" * 4 + TEXT + "</div>" * 4, PHOTO + ".n{padding:28px;min-height:300px;border-radius:20px;background:#fff3;backdrop-filter:blur(10px)}"),
    "backdrop-nested-9": ("backdrop", "<div class=n>" * 9 + TEXT + "</div>" * 9, PHOTO + ".n{padding:22px;min-height:200px;border-radius:20px;background:#fff3;backdrop-filter:blur(10px)}"),
    "backdrop-moving": ("backdrop", ORB + cards(9), PHOTO + GRID + SPIN + ".card{background:#fff5;backdrop-filter:blur(16px)}.orb{position:absolute;width:300px;height:300px;background:#f06;border-radius:50%;animation:mv 3s infinite alternate}"),
    "box-shadow-60": ("paint", cards(60), GRID + ".card{box-shadow:0 20px 50px #2046,inset 0 1px 0 #fff}"),
    "mask-12": ("paint", cards(12), GRID + ".card{background:#84f;color:#fff;-webkit-mask-image:linear-gradient(#000,transparent);mask-image:linear-gradient(#000,transparent)}"),
    "mask-page": ("paint", "<div class=m>" + many(60, TEXT) + "</div>", ".m{-webkit-mask-image:linear-gradient(90deg,transparent,#000 10%,#000 90%,transparent);mask-image:linear-gradient(90deg,transparent,#000 10%,#000 90%,transparent)}"),
    "clip-path-24": ("paint", cards(24), GRID + ".card{background:#4cf;clip-path:polygon(50% 0,100% 25%,100% 75%,50% 100%,0 75%,0 25%)}"),
    "blend-mode-12": ("paint", cards(12), PHOTO + GRID + ".card{background:#39f;mix-blend-mode:multiply}"),
    "gradients-large": ("paint", many(8, "<section></section>"), "body{margin:0}section{height:100vh;background:radial-gradient(circle at 20% 30%,#f09a,transparent 60%),radial-gradient(circle at 80% 70%,#0cfa,transparent 60%),conic-gradient(from 90deg,#123,#456,#123)}"),
    "clipped-text-shimmer": ("paint", "<h1>Shimmering words</h1>" * 3, "@keyframes sh{to{background-position:200% 0}}h1{font-size:120px;background:linear-gradient(90deg,#f06,#60f,#0cf,#f06) 0/200%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:sh 4s linear infinite}"),
    "images-30": ("images", "<div class=grid>" + many(30, "<img src='/photo.png?w=1600&h=1200&n=#' width=100%>") + "</div>", GRID),
    "image-huge": ("images", "<img src='/photo.png?w=7000&h=5000&n=1' width=100%>" + many(20, TEXT), ""),
    "opacity-moving-40": ("animation", "<div class=grid>" + many(40, "<div class=card>#</div>") + "</div>", GRID + SPIN + ".card{min-height:60px;background:#39f;animation:fd 2s infinite alternate}"),
    "transform-moving-40": ("animation", "<div class=grid>" + many(40, "<div class=card>#</div>") + "</div>", GRID + SPIN + ".card{min-height:60px;background:#39f;animation:mv 2s infinite alternate}body{overflow-x:hidden}"),
    "layers-300": ("layers", "<div class=grid>" + many(300, "<div class=card>#</div>") + "</div>", GRID + ".card{will-change:transform;background:#cde}"),
    "layer-large-text": ("layers", many(4, "<div class=l>" + TEXT * 80 + "</div>"), ".l{will-change:transform;background:#fff}"),
    "sticky-20": ("scroll", many(20, "<h2>Part #</h2>" + TEXT * 10), "h2{position:sticky;top:0;background:#def;padding:12px}"),
    "parallax": ("scroll", many(8, "<section><div class=far></div><h1>Part #</h1></section>") + "<script>addEventListener('scroll',()=>document.querySelectorAll('.far').forEach(e=>e.style.transform=`translateY(${scrollY*.3%400}px)`),{passive:true})</script>", "section{height:90vh;position:relative;overflow:hidden}.far{position:absolute;inset:-400px 0;background:url('/photo.png?w=1600&h=1200&n=2') center/cover}h1{position:relative;font-size:80px;color:#fff}"),
    "fixed-background": ("scroll", cards(40), "body{background:url('/photo.png?w=1600&h=1200&n=3') center/cover fixed}" + GRID),
    "long-page": ("scroll", many(2500, TEXT + "<h3>Heading #</h3>"), ""),
    "long-table": ("scroll", "<table>" + many(4000, "<tr><td>#<td>Name #<td>Value<td>Some longer text in this cell</tr>") + "</table>", "td{border:1px solid #ccc;padding:4px 12px}tr:nth-child(even){background:#eef}"),
    "canvas-2d": ("canvas", canvas("g.lineWidth=4;" + loop("g.clearRect(0,0,c.width,c.height);for(let i=0;i<400;i++){g.strokeStyle=`hsl(${i} 80% 50%)`;g.beginPath();g.arc(c.width/2+Math.sin(n/40+i)*c.width/3,c.height/2+Math.cos(n/50+i*2)*c.height/3,20+i%40,0,5);g.stroke()}")), "body{margin:0}"),
    "canvas-large": ("canvas", canvas("for(let i=0;i<3000;i++){g.fillStyle=`hsl(${i} 80% 50%)`;g.fillRect(i*37%c.width,i*91%c.height,60,60)}", "6000", "4000"), "body{margin:0}"),
    "webgl": ("canvas", canvas(GLSL + loop("g.viewport(0,0,c.width,c.height);g.uniform1f(t,n/60);g.drawArrays(g.TRIANGLES,0,3)"), kind="webgl"), "body{margin:0}"),
    "video-1080p": ("video", "<video src=/video.webm width=100% autoplay muted loop playsinline></video>", "body{margin:0}"),
    "video-blurred-behind": ("video", "<video class=b src=/video.webm autoplay muted loop playsinline></video><video src=/video.webm width=70% autoplay muted loop playsinline></video>", "body{margin:0;overflow:hidden}.b{position:absolute;inset:0;width:100%;filter:blur(60px)}video:not(.b){position:relative;margin:5% 15%}"),
    "web-fonts": ("fonts", "".join(f"<div style='font-family:w{i}'>" + TEXT * 12 + "</div>" for i in range(6)), "".join("@font-face{font-family:w%d;src:url(/font/%d)}" % (i, i) for i in range(6))),
    # What our own apps use (static count, 2026-12-17), at their sizes and combined the way they combine them
    "app-glass-6": ("apps", *glass(6, 24)),
    "app-glass-6-pulsing": ("apps", *glass(6, 24, "<i class=pulse></i>")),
    "app-glass-12-strong": ("apps", *glass(12, 40, "<i class=pulse></i>")),
    "app-shadow-gradient-80": ("apps", cards(80), GRID + ".card{background:linear-gradient(140deg,#fff,#eef);box-shadow:0 1px 2px #2043,0 12px 32px #2043}"),
    "app-3d-transforms-24": ("apps", "<div class=grid>" + many(24, "<div class=card>#</div>") + "</div>", GRID + "@keyframes t3{from{transform:rotateY(-25deg)}to{transform:rotateY(25deg)}}.grid{perspective:900px}.card{background:#39f;transform-style:preserve-3d;animation:t3 3s infinite alternate}"),
    "app-blur-120px": ("apps", ORB, ".orb{position:absolute;left:10%;top:0;width:1100px;height:700px;background:#7c5cff;filter:blur(120px)}"),
    "app-idle-loop": ("apps", "<h1>Nothing moves</h1><script>const f=()=>requestAnimationFrame(f);f()</script>", ""),
    # Pages built to take all graphics memory: the desktop has to stay alive whatever a page does
    # one endless animation; only the first is on the screen, so only the first may keep drawing
    "endless-in-view-moving": ("animation", ENDLESS % ("", "<i class=e></i>"), ENDLESS_CSS),
    "endless-scrolled-away": ("animation", ENDLESS % ("<script>addEventListener('load',()=>setTimeout(()=>{document.getElementById('s').scrollTop=4000},600))</script>", "<i class=e></i>"), ENDLESS_CSS),
    "endless-outside-the-window": ("animation", ENDLESS % ("", "<i class=e style='position:absolute;left:-3000px'></i>"), ENDLESS_CSS),
    "endless-covered": ("animation", ENDLESS % ("<div style='position:fixed;inset:0;background:#fff'></div>", "<i class=e></i>"), ENDLESS_CSS),
    "endless-transparent": ("animation", ENDLESS % ("", "<div style='opacity:0'><i class=e></i></div>"), ENDLESS_CSS),
    "hog-canvases": ("hog", "<h1>Canvases</h1><script>const all=[];const t=setInterval(()=>{const c=document.createElement('canvas');c.width=c.height=4096;const g=c.getContext('2d');g.fillStyle='#f80';g.fillRect(0,0,4096,4096);document.body.append(c);c.style.width='60px';all.push(c);if(all.length>=150)clearInterval(t)},60)</script>", ""),
    "hog-webgl-textures": ("hog", "<h1>Textures</h1><canvas id=c></canvas><script>const g=document.getElementById('c').getContext('webgl'),all=[],data=new Uint8Array(4096*4096*4).fill(120);const t=setInterval(()=>{const x=g.createTexture();g.bindTexture(g.TEXTURE_2D,x);g.texImage2D(g.TEXTURE_2D,0,g.RGBA,4096,4096,0,g.RGBA,g.UNSIGNED_BYTE,data);g.flush();all.push(x);if(all.length>=150)clearInterval(t)},60)</script>", ""),
    "hog-layers": ("hog", many(120, "<div class=big></div>"), SPIN + ".big{position:absolute;inset:0;width:3000px;height:2000px;background:linear-gradient(#f801,#08f1);will-change:transform;filter:blur(60px);animation:mv 4s infinite alternate}body{overflow:hidden}"),
    # Rising amounts: where does each one start to hurt?
    "amount-glass-3-moving-16": ("amount", *glass(3, 12, move=16)), "amount-glass-10-moving-16": ("amount", *glass(10, 12, move=16)), "amount-glass-30-moving-16": ("amount", *glass(30, 12, move=16)),
    "amount-glass-3-moving-90": ("amount", *glass(3, 12, move=90)),
    "amount-blur-300-24": ("amount", *blurred(300, 24)), "amount-blur-600-60": ("amount", *blurred(600, 60)), "amount-blur-900-60": ("amount", *blurred(900, 60)), "amount-blur-900-120": ("amount", *blurred(900, 120)), "amount-blur-900-120-x4": ("amount", *blurred(900, 120, 4)),
}
SITES = {
    "wikipedia": "https://en.wikipedia.org/wiki/Linux", "bbc-news": "https://www.bbc.com/news", "guardian": "https://www.theguardian.com/international",
    "amazon": "https://www.amazon.com/", "youtube": "https://www.youtube.com/watch?v=aqz-KE-bpKQ", "openstreetmap": "https://www.openstreetmap.org/#map=13/48.8566/2.3522",
    "google-maps": "https://www.google.com/maps/@48.8566,2.3522,13z", "mdn": "https://developer.mozilla.org/en-US/docs/Web/CSS/filter", "reddit": "https://www.reddit.com/r/linux/",
    "github": "https://github.com/torvalds/linux", "apple": "https://www.apple.com/", "appmage": "https://os.appmage.online/",
}
def document(name):
    _, body, css = PAGES[name]
    return f"<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>survey {name}</title><style>body{{font:16px/1.5 sans-serif;margin:24px;color:#123}}{css}</style>{body}"
def photo(w, h, n):
    """a soft picture as PNG; only its decoded size matters here"""
    row = lambda y: b"\0" + b"".join(bytes(((x * 255 // w), (y * 255 // h), (n * 37 + (x ^ y) // 8) & 255)) * 8 for x in range(0, w, 8))[:w * 3]
    z = zlib.compressobj(1); data = b"".join(z.compress(r * min(16, h - y)) for y in range(0, h, 16) for r in (row(y),)) + z.flush()
    chunk = lambda k, d: struct.pack(">I", len(d)) + k + d + struct.pack(">I", zlib.crc32(k + d))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", data) + chunk(b"IEND", b"")
