export const sites = [
  "https://www.wikipedia.org/",
  "https://www.google.com/",
  "https://news.ycombinator.com/",
  "https://www.ikea.com/",
  "https://developer.mozilla.org/en-US/",
  "https://github.com/login",
  "https://www.cloudflare.com/",
  "https://www.youtube.com/",
  "https://www.bing.com/",
  "https://www.theguardian.com/international",
  "https://www.samsung.com/",
  "https://docs.python.org/3/",
  "https://mastodon.social/auth/sign_in",
  "https://www.apple.com/",
  "https://archlinux.org/",
  "https://www.mozilla.org/",
  "https://www.microsoft.com/",
  "https://www.w3.org/",
  "https://arstechnica.com/",
  "https://www.google.com/maps",
];
export const plan = Array.from({ length: 10 }, (_, round) =>
  sites.flatMap((site, i) =>
    ((round + i) % 2 ? ["chromium", "browser"] : ["browser", "chromium"]).map((engine) => ({
      site,
      round,
      engine,
    })),
  ),
).flat();
export const measure = `(()=>{
 const n=performance.getEntriesByType("navigation")[0]
 if(location.protocol!=="https:"||!n?.loadEventEnd)return null
 let lcp=null
 if(PerformanceObserver.supportedEntryTypes.includes("largest-contentful-paint")){
  const key="__parityLCP"
  if(!window[key]){
   window[key]={}
   const o=new PerformanceObserver(rows=>{window[key].last=rows.getEntries().at(-1)?.startTime??null})
   o.observe({type:"largest-contentful-paint",buffered:true})
  }
  lcp=window[key].last??null
 }
 const origins={}
 for(const r of [n,...performance.getEntriesByType("resource")]){
  const origin=new URL(r.name).origin
  if(!origin.startsWith("https://"))continue
  const row=origins[origin]??={}
  const proto=r.nextHopProtocol||"unknown"
  row[proto]=(row[proto]||0)+1
 }
 return {origin:location.origin,w:innerWidth,h:innerHeight,dpr:devicePixelRatio,visible:document.visibilityState==="visible",
 type:n.type,start:performance.timeOrigin,load:n.loadEventEnd,dcl:n.domContentLoadedEventStart,
 fcp:performance.getEntriesByName("first-contentful-paint")[0]?.startTime??null,lcp,
 proto:n.nextHopProtocol,origins,connect:n.connectEnd-n.connectStart,tls:n.secureConnectionStart?n.connectEnd-n.secureConnectionStart:0,
 ttfb:n.responseStart,dns:n.domainLookupEnd-n.domainLookupStart,status:n.responseStatus||null,
 blocked:!!document.querySelector('iframe[src*="captcha"],#challenge-running')||/just a moment|access denied|captcha|robot check|unusual traffic|security check/i.test(document.title)}
})()`;
function origin(v) {
  try {
    return typeof v === "string" && v.length <= 253 && v.startsWith("https://") && new URL(v).origin === v;
  } catch {
    return false;
  }
}
export function clean(x) {
  if (
    !x ||
    !origin(x.origin) ||
    x.type !== "navigate" ||
    x.visible !== true ||
    !Number.isFinite(x.load) ||
    x.load <= 0 ||
    !Number.isFinite(x.dpr) ||
    Math.abs(x.dpr - 2) > 0.001
  )
    return null;
  const protocols = ["h2", "h3", "http/1.1", "http/1.0", "unknown"];
  const row = {
    origin: x.origin,
    blocked: x.blocked === true,
    proto: protocols.includes(x.proto) ? x.proto : "unknown",
    origins: {},
  };
  for (const k of ["w", "h", "dpr", "load", "dcl", "fcp", "lcp", "status", "connect", "dns", "tls", "ttfb"])
    row[k] = Number.isFinite(x[k]) ? Math.round(x[k] * 10) / 10 : null;
  for (const [o, counts] of Object.entries(x.origins || {}).slice(0, 300))
    if (origin(o))
      row.origins[o] = Object.fromEntries(
        protocols.filter((k) => Number.isInteger(counts?.[k])).map((k) => [k, counts[k]]),
      );
  return row;
}

export const chromePlan = plan.map((t) => ({ ...t, engine: t.engine === "chromium" ? "chrome" : t.engine }));
function schedule(baseline) {
  if (baseline === "chrome") return chromePlan;
  if (baseline === "chromium") return plan;
  throw new Error("Unknown comparison browser");
}
const metrics = ["fcp", "lcp", "dcl", "load"];
function median(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

function paired(rounds, stage, baseline) {
  const engines = ["browser", baseline];
  const valid = rounds
    .map((round) => engines.map((engine) => round[engine]?.[stage]))
    .filter(
      ([a, b]) =>
        a &&
        b &&
        !a.blocked &&
        !b.blocked &&
        a.origin === b.origin &&
        a.w === b.w &&
        a.h === b.h &&
        a.dpr === b.dpr &&
        !(a.status >= 400 || b.status >= 400),
    );
  const result = { pairs: valid.length, counts: {}, browser: {}, [baseline]: {} };
  for (const metric of metrics) {
    const pairs = valid.filter((pair) =>
      pair.every((row) => Number.isFinite(row[metric]) && row[metric] > 0),
    );
    result.counts[metric] = pairs.length;
    for (const [i, engine] of engines.entries())
      result[engine][metric] = median(pairs.map((pair) => pair[i][metric]));
  }
  return result;
}

export function summarize(rows, baseline = "chromium") {
  const plan = schedule(baseline);
  const seen = new Set();
  const groups = new Map(sites.map((site) => [site, Array.from({ length: 10 }, () => ({}))]));
  for (const row of rows) {
    const { i, engine, round, site } = row;
    if (
      !Number.isInteger(i) ||
      !plan[i] ||
      seen.has(i) ||
      plan[i].site !== site ||
      plan[i].engine !== engine ||
      plan[i].round !== round
    )
      throw new Error("Unexpected or repeated trial");
    seen.add(i);
    groups.get(site)[round][engine] = row;
  }
  return [...groups].map(([site, rounds]) => ({
    site,
    cold: paired(rounds, "cold", baseline),
    warm: paired(rounds, "warm", baseline),
  }));
}

export function batch(start, end, completed, baseline = "chromium") {
  const plan = schedule(baseline);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start !== completed ||
    start < 0 ||
    end <= start ||
    end > plan.length ||
    end - start > sites.length ||
    plan[start].round !== plan[end - 1].round
  ) {
    throw new Error("Invalid or repeated parity batch");
  }
  return plan.slice(start, end);
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export function ownedProfile({ id, name }, registeredName, handles) {
  return (
    typeof id === "string" &&
    uuid.test(id) &&
    typeof name === "string" &&
    name.startsWith("Bench-") &&
    uuid.test(name.slice(6)) &&
    registeredName === name &&
    handles === 0
  );
}

export function timingTable(rows, baseline = "chromium") {
  const engines = ["browser", baseline];
  const name = baseline === "chrome" ? "Google Chrome" : "Chromium";
  const columns = ["Load", "LCP", "FCP", "DCL"];
  const header = [
    "Site",
    "Visit",
    ...columns.flatMap((label) => {
      const metric = label === "Load" ? "load" : label;
      return [label + " pairs", "Browser " + metric + " (ms)", name + " " + metric + " (ms)"];
    }),
  ];
  const table = [header];
  for (const site of summarize(rows, baseline)) {
    for (const stage of ["cold", "warm"]) {
      const result = site[stage];
      table.push([
        site.site,
        stage,
        ...columns.flatMap((label) => {
          const key = label.toLowerCase();
          return [result.counts[key], ...engines.map((engine) => result[engine][key] ?? "-")];
        }),
      ]);
    }
  }
  return table.map((cells) => cells.join("\t")).join("\n") + "\n";
}

export function resumeBatch(log, start, end, baseline = "chromium") {
  const lines = log.split("\n");
  if (lines.pop() !== "") throw new Error("Incomplete trial");
  const rows = lines.map((line, i) => {
    const row = JSON.parse(line);
    if (row.i !== i || !("cold" in row && "warm" in row)) throw new Error("Missing or unordered trial");
    return row;
  });
  summarize(rows, baseline);
  return batch(start, end, rows.length, baseline);
}

export function excludedSites(rows) {
  return new Set(rows.filter(row => [row.cold, row.warm].some(sample =>
    sample?.blocked || sample?.status >= 400)).map(row => row.site));
}
