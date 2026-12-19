// Built-in composition templates (spec §5 `template`). Each renders a
// self-contained, seekable HTML page for one clip. Text comes from params
// (authored in the document's locale); layout mirrors for RTL locales.
import { z } from "@appmage/app-sdk/server";
import { compositionPage, escapeHtml } from "../compositions/runtime.js";

const BRAND = { accent: "#19c3ff", ink: "#0b1220", panel: "rgba(11,18,32,.78)", text: "#ffffff" };

function animCss(duration, inS = 0.6, outS = 0.5) {
  // Keyframes expressed in absolute clip time: in-animation, hold, out-animation.
  const d = Math.max(duration, inS + outS + 0.01);
  const a = (inS / d) * 100, b = ((d - outS) / d) * 100;
  return { d, a: a.toFixed(3), b: b.toFixed(3) };
}

export function registerTemplates(registry) {
  registry.register({
    id: "title-card", kind: "template", title: "Title card",
    description: "Large centered title with optional kicker and subtitle; slides and fades in, fades out.",
  }, z.object({
    title: z.string().min(1).describe("Main title text"),
    kicker: z.string().optional().describe("Small label above the title"),
    subtitle: z.string().optional().describe("Line under the title"),
    background: z.enum(["transparent", "brand"]).default("brand"),
  }), {
    defaultDuration: 3,
    html({ params, width, height, duration, locale }) {
      const { d, a, b } = animCss(duration, 0.7, 0.5);
      return compositionPage({
        width, height, locale, params,
        css: `
.bg { position:absolute; inset:0; background:${params.background === "brand" ? `radial-gradient(120% 120% at 20% 10%, #12305a 0%, ${BRAND.ink} 60%)` : "transparent"};
      animation: bgf ${d}s linear both; }
@keyframes bgf { 0% { opacity:0 } ${a}% { opacity:1 } ${b}% { opacity:1 } 100% { opacity:0 } }
.wrap { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; gap: calc(24*var(--u));
        animation: rise ${d}s cubic-bezier(.2,.8,.2,1) both; color:${BRAND.text}; padding: 0 calc(120*var(--u)); }
@keyframes rise { 0% { opacity:0; transform: translateY(calc(60*var(--u))) } ${a}% { opacity:1; transform:none } ${b}% { opacity:1; transform:none } 100% { opacity:0; transform: translateY(calc(-30*var(--u))) } }
.kicker { font-weight:700; letter-spacing:.14em; text-transform:uppercase; color:${BRAND.accent}; font-size: calc(34*var(--u)); }
.title { font-weight:800; font-size: calc(110*var(--u)); line-height:1.05; }
.subtitle { font-weight:500; font-size: calc(44*var(--u)); opacity:.85; }`,
        body: `<div class="bg"></div><div class="wrap">${params.kicker ? `<div class="kicker">${escapeHtml(params.kicker)}</div>` : ""}<div class="title">${escapeHtml(params.title)}</div>${params.subtitle ? `<div class="subtitle">${escapeHtml(params.subtitle)}</div>` : ""}</div>`,
      });
    },
  });

  registry.register({
    id: "lower-third", kind: "template", title: "Lower third",
    description: "Name/label bar in the lower start corner, above the caption zone; slides in from the start edge.",
  }, z.object({
    text: z.string().min(1).describe("Primary label"),
    detail: z.string().optional().describe("Secondary line"),
  }), {
    defaultDuration: 3,
    html({ params, width, height, duration, locale }) {
      const { d, a, b } = animCss(duration, 0.5, 0.4);
      return compositionPage({
        width, height, locale, params,
        css: `
.bar { position:absolute; inset-inline-start: calc(80*var(--u)); bottom: calc(210*var(--u)); padding: calc(20*var(--u)) calc(36*var(--u));
       background:${BRAND.panel}; border-inline-start: calc(10*var(--u)) solid ${BRAND.accent}; border-radius: calc(14*var(--u)); color:${BRAND.text};
       animation: slide ${d}s cubic-bezier(.2,.8,.2,1) both; }
:root[dir=ltr] .bar { --from: calc(-120*var(--u)); } :root[dir=rtl] .bar { --from: calc(120*var(--u)); }
@keyframes slide { 0% { opacity:0; transform: translateX(var(--from)) } ${a}% { opacity:1; transform:none } ${b}% { opacity:1; transform:none } 100% { opacity:0; transform:none } }
.t { font-weight:800; font-size: calc(52*var(--u)); } .dd { font-weight:500; font-size: calc(32*var(--u)); opacity:.85; margin-top: calc(6*var(--u)); }`,
        body: `<div class="bar"><div class="t">${escapeHtml(params.text)}</div>${params.detail ? `<div class="dd">${escapeHtml(params.detail)}</div>` : ""}</div>`,
      });
    },
  });

  registry.register({
    id: "captions", kind: "template", title: "Captions",
    description: "Burned-in caption cue with a word-by-word highlight when word timings are given; otherwise the whole cue fades in.",
  }, z.object({
    text: z.string().min(1).describe("Cue text"),
    words: z.array(z.object({ w: z.string(), s: z.number(), e: z.number() })).optional().describe("Word timings relative to the cue start (seconds)"),
    position: z.enum(["bottom", "upper-third"]).default("bottom"),
  }), {
    defaultDuration: 2,
    html({ params, width, height, duration, locale }) {
      const words = params.words?.length ? params.words : null;
      const spans = words
        ? words.map((w, i) => `<span class="w" data-i="${i}">${escapeHtml(w.w)}</span>`).join(" ")
        : escapeHtml(params.text);
      const wordCss = words ? words.map((w, i) => {
        const s = Math.max(0, Math.min(1, w.s / duration)) * 100, e = Math.max(0, Math.min(1, w.e / duration)) * 100;
        return `.w[data-i="${i}"] { animation: w${i} ${duration}s linear both; } @keyframes w${i} { 0%, ${s.toFixed(3)}% { color: rgba(255,255,255,.55) } ${Math.min(100, s + 0.01).toFixed(3)}%, ${e.toFixed(3)}% { color: ${BRAND.accent} } ${Math.min(100, e + 0.01).toFixed(3)}%, 100% { color: #fff } }`;
      }).join("\n") : "";
      return compositionPage({
        width, height, locale, params,
        css: `
.cap { position:absolute; inset-inline: calc(140*var(--u)); ${params.position === "upper-third" ? "top: 28%;" : "bottom: calc(70*var(--u));"} text-align:center;
       font-weight:800; font-size: calc(54*var(--u)); line-height:1.25; color:#fff;
       text-shadow: 0 calc(3*var(--u)) calc(12*var(--u)) rgba(0,0,0,.65); animation: cf ${duration}s linear both; }
.cap > span.box { background: rgba(0,0,0,.42); padding: calc(8*var(--u)) calc(18*var(--u)); border-radius: calc(12*var(--u)); box-decoration-break: clone; -webkit-box-decoration-break: clone; }
@keyframes cf { 0% { opacity:0 } ${Math.min(50, (0.12 / duration) * 100).toFixed(3)}% { opacity:1 } 100% { opacity:1 } }
${wordCss}`,
        body: `<div class="cap"><span class="box">${spans}</span></div>`,
      });
    },
  });

  registry.register({
    id: "end-card", kind: "template", title: "End card",
    description: "Closing card with headline, call to action and URL.",
  }, z.object({
    headline: z.string().min(1),
    cta: z.string().optional(),
    url: z.string().optional(),
  }), {
    defaultDuration: 3.5,
    html({ params, width, height, duration, locale }) {
      const { d, a } = animCss(duration, 0.6, 0.01);
      return compositionPage({
        width, height, locale, params,
        css: `
.bg { position:absolute; inset:0; background: radial-gradient(120% 120% at 80% 90%, #12305a 0%, ${BRAND.ink} 60%); }
.wrap { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap: calc(28*var(--u)); color:#fff; text-align:center;
        animation: pop ${d}s cubic-bezier(.2,.8,.2,1) both; padding: 0 calc(120*var(--u)); }
@keyframes pop { 0% { opacity:0; transform: scale(.92) } ${a}% { opacity:1; transform:none } 100% { opacity:1; transform:none } }
.h { font-weight:800; font-size: calc(96*var(--u)); } .c { font-size: calc(44*var(--u)); opacity:.9 }
.u { font-weight:700; font-size: calc(40*var(--u)); color:${BRAND.accent}; direction:ltr; }`,
        body: `<div class="bg"></div><div class="wrap"><div class="h">${escapeHtml(params.headline)}</div>${params.cta ? `<div class="c">${escapeHtml(params.cta)}</div>` : ""}${params.url ? `<div class="u">${escapeHtml(params.url)}</div>` : ""}</div>`,
      });
    },
  });
}
