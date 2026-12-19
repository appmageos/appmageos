/// Generates the branded AppMageOS error page HTML that is loaded
/// directly into the WebView when the runtime cannot be reached.
/// No external resources — fully self-contained inline CSS + JS.
pub fn runtime_unavailable_html(mode: &str, retry_url: &str) -> String {
    let context = match mode {
        "login"    => "The login service is starting up.",
        "lock"     => "The lock screen service is restarting.",
        _          => "A core system service is restarting.",
    };

    format!(r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AppMageOS — System Unavailable</title>
<style>
  *,*::before,*::after{{box-sizing:border-box;margin:0;padding:0}}
  :root{{
    --bg:       #070a14;
    --surface:  rgba(255,255,255,0.05);
    --border:   rgba(255,255,255,0.08);
    --accent:   #6366f1;
    --accent2:  #8b5cf6;
    --text:     #e2e8f0;
    --muted:    #94a3b8;
    --danger:   rgba(239,68,68,0.18);
    --danger-b: rgba(239,68,68,0.35);
    --font:     -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
  }}
  html,body{{
    width:100%;height:100%;
    background:var(--bg);
    font-family:var(--font);
    color:var(--text);
    display:flex;align-items:center;justify-content:center;
    overflow:hidden;
  }}
  .card{{
    display:flex;flex-direction:column;align-items:center;
    gap:1.5rem;
    max-width:420px;width:90%;
    animation:fadeIn .5s ease both;
  }}
  @keyframes fadeIn{{from{{opacity:0;transform:translateY(8px)}}to{{opacity:1;transform:translateY(0)}}}}

  /* Icon */
  .icon{{
    width:72px;height:72px;border-radius:50%;
    background:var(--danger);
    border:1.5px solid var(--danger-b);
    display:flex;align-items:center;justify-content:center;
    animation:pulse 2.5s ease-in-out infinite;
  }}
  @keyframes pulse{{
    0%,100%{{box-shadow:0 0 0 0 rgba(239,68,68,.2)}}
    50%{{box-shadow:0 0 0 16px rgba(239,68,68,0)}}
  }}
  .icon svg{{width:32px;height:32px;stroke:#ef4444;fill:none;
    stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}}

  /* Wordmark */
  .wordmark{{font-size:1rem;font-weight:700;letter-spacing:.08em;
    color:var(--muted);text-transform:uppercase;}}

  /* Text */
  .title{{font-size:1.5rem;font-weight:700;text-align:center;line-height:1.3}}
  .subtitle{{font-size:.95rem;color:var(--muted);text-align:center;line-height:1.6}}

  /* Countdown ring */
  .ring-wrap{{position:relative;width:52px;height:52px}}
  .ring-wrap svg{{transform:rotate(-90deg)}}
  .ring-bg{{fill:none;stroke:rgba(255,255,255,.08);stroke-width:4}}
  .ring-prog{{fill:none;stroke:var(--accent);stroke-width:4;
    stroke-linecap:round;stroke-dasharray:135;stroke-dashoffset:135;
    transition:stroke-dashoffset 1s linear}}
  .ring-label{{position:absolute;inset:0;display:flex;align-items:center;
    justify-content:center;font-size:.85rem;font-weight:700;color:var(--muted)}}

  /* Button */
  .btn{{
    padding:.6rem 2rem;border-radius:50px;
    border:1px solid var(--border);
    background:var(--surface);
    color:var(--text);font-family:var(--font);
    font-size:.9rem;font-weight:600;cursor:pointer;
    backdrop-filter:blur(8px);
    transition:background .2s,border-color .2s,transform .15s;
  }}
  .btn:hover{{background:rgba(99,102,241,.15);border-color:var(--accent);transform:translateY(-1px)}}
  .btn:active{{transform:translateY(0)}}
</style>
</head>
<body>
<div class="card">
  <div class="wordmark">AppMageOS</div>
  <div class="icon">
    <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/>
      <line x1="12" y1="8" x2="12" y2="12"/>
      <line x1="12" y1="16" x2="12.01" y2="16"/></svg>
  </div>
  <div class="title">System Unavailable</div>
  <div class="subtitle">{context}<br>Your session will resume automatically.</div>
  <div class="ring-wrap">
    <svg width="52" height="52" viewBox="0 0 52 52">
      <circle class="ring-bg"   cx="26" cy="26" r="21.5"/>
      <circle class="ring-prog" cx="26" cy="26" r="21.5" id="arc"/>
    </svg>
    <div class="ring-label" id="lbl">10</div>
  </div>
  <button class="btn" onclick="retry()">Retry Now</button>
</div>
<script>
  var TOTAL = 10, remain = TOTAL;
  var arc = document.getElementById('arc');
  var lbl = document.getElementById('lbl');
  var C   = 135; // 2*pi*21.5 ≈ 135
  var url = {retry_url_js};

  function retry() {{
    window.location.href = url;
  }}

  function tick() {{
    remain--;
    lbl.textContent = remain;
    arc.style.strokeDashoffset = C * (remain / TOTAL);
    if (remain <= 0) {{ retry(); return; }}
    setTimeout(tick, 1000);
  }}

  // Start with full ring visible, then tick down
  arc.style.strokeDashoffset = '0';
  setTimeout(tick, 1000);
</script>
</body>
</html>"#,
        context = context,
        retry_url_js = serde_json::to_string(retry_url).unwrap_or_else(|_| format!("\"{}\"", retry_url)),
    )
}
