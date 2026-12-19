---
title: HTML compositions
description: Write your own animated scenes in HTML, CSS, JavaScript or WebGL and put them on the Studio timeline — the page contract, helpers, assets and checks.
guide: user
version: 0.4.0
last_updated: 2026-12-12
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/studio/docs/compositions.md by just agent-catalogue. Edit that source, not this publication input. -->


# HTML compositions

Anything a browser can draw can be part of a Studio video: kinetic titles,
animated diagrams, particle backgrounds, WebGL scenes, charts. A
**composition** is an HTML page you write. Studio renders it frame by frame on
a private, invisible display and layers it into the video like any other clip.

## Add one

```sh
studio import launch intro.html --id intro --license own
```

Put it on a `composition` track with a duration and any parameters you want
the page to read:

```json
{ "id": "gfx", "kind": "composition", "clips": [
  { "id": "intro", "asset": "asset:intro", "at": 0, "duration": 4,
    "params": { "title": "AppMageOS", "tagline": "The AI-first operating system" } } ] }
```

Importing a changed file under the same id replaces it; the next render only
re-renders that composition. Fonts, images, SVG, JSON, 3D models, scripts and
styles the page uses are imported the same way (`--id logo` …) and loaded with
`studio.asset("logo")`.

## The page contract

Time is an input, not a clock. Studio seeks the page to each frame's time,
waits until it has drawn, and takes a snapshot. So:

- **CSS animations and transitions and the Web Animations API work as they
  are.** Studio pauses them and sets their time for every frame (use
  `animation-delay` for timing; times are seconds from the clip start).
- **Canvas and WebGL code draws in `studio.onSeek((t, info) => …)`**, where
  `t` is seconds from the clip start and `info` is
  `{ duration, progress, frame }`. Draw the frame for exactly that `t`.
- **Randomness comes from `studio.random(seed)`**, which returns a function
  giving the same sequence every render.
- **Timing to the narration:** a list item in `params` with a `cue` (a phrase
  of the narration, e.g. `"land": [{"cue": "seventeen hundred"}]`) gets an `at`,
  seconds from the clip start just before that phrase is said, as in the
  template library's feature reel.

`window.__studio` (also available as `studio` once you assign it) provides:

| Member | Meaning |
| --- | --- |
| `onSeek(fn)` | `fn(t, info)` runs for every frame before it is captured; may be `async` |
| `params` | the clip's `params` |
| `frame` | `{ width, height, fps, duration, locale, safe }` of the output; `safe` (`{top, bottom, left, right}`, fractions of the frame, absent sides 0) is how far the recorded desktop's panel reaches into the frame under this clip, through the take clip's framing and camera. Keep labels and badges inside it |
| `asset(id)` | URL of an imported asset |
| `random(seed)` | deterministic random number generator |
| `waitFor(promise)` | hold frames until something the page loads is ready |
| `time` | the time of the current frame |

Fonts and `<img>` elements are waited for automatically. A library template whose metadata says `"brand": true` also
gets the document's brand kit: a CSS variable per colour (`color: var(--brand-text)`,
`--brand-accent`, …), the font stacks `--brand-font-display`, `--brand-font-text` and
`--brand-font-mono` (`font: 700 2em var(--brand-font-display)`), `--brand-gradient`,
`--brand-logo`, the kit's fonts and `window.__STUDIO_BRAND__`.

A page may be a complete document or just a fragment (`<div>…</div>`); a
fragment is placed in a transparent page of the output size. Leave the
background transparent to lay the composition over video, or paint it for a
full-screen scene.

## Ready-made templates

Studio ships a library of polished templates written exactly this way. Use
them like any template (`"template": "callout"` with `params`); list them
with `studio plugins --kind template` and read each one's parameters
with `studio plugin <id>`:

| Template | What it does |
| --- | --- |
| `kinetic-title` | letter-by-letter title reveal with tagline over a WebGL aurora, dark or transparent background |
| `callout` | pulsing marker on a point, a connector that draws itself, a label that stays inside the frame |
| `spotlight` | dims everything except a region, draws an outline around it, optional label |
| `highlight-mark` | one director highlight (spotlight, a drawn-on mark in a highlight style, a tag); usually made by the `highlight` effect, which makes it follow the camera (see [usage](usage.md#director-highlights)) |
| `feature-list` | heading and up to 6 cards flying in with drawn check marks; adapts columns to the format |
| `stat-counter` | up to 4 numbers counting up with labels |
| `wipe` | slanted panels that fully cover the frame at the clip's midpoint; centre it on a cut |
| `light-sweep` | a soft band of brand light sweeps across and flashes at the clip's midpoint, hiding the cut; for chapter changes; centre it on a cut |
| `logo-wipe` | a night-violet disc with the brand's logo mark grows from a point to cover the frame at the midpoint, then opens as a ring; centre it on a cut |
| `diagram` | boxes, circles and notes sketched, labels written in, arrows drawn between them in list order, by a drawn hand holding a marker (`hand: none` for a bare pen); whiteboard, blackboard or over video |
| `handwriting` | lines written out by the same hand, then underlined or circled; for titles and key points |
| `brand-title`, `brand-chapter`, `brand-lower-third`, `brand-cards`, `brand-end-card`, `speed-badge` | title, chapter, lower third, icon cards, end card and speed badge in the document's brand kit ([usage](usage.md#brand-kit)) |
| `caption-clean`, `caption-karaoke`, `caption-bold`, `caption-minimal` | the caption styles; chosen with `presentation.captions.style`, not placed by hand |

For a whiteboard explainer, give each idea one `diagram` or `handwriting`
clip and place it so the narration describes each element as it is drawn:
keep diagram boxes above the bottom fifth of the frame, where the hand and the captions meet; set `pace` so the drawing finishes about when the line does, and end the clip
with `until: {clip: "<line>", offset: 2}` so the finished diagram stays up to
be read. Place the next scene `after` that narration line, not after the
diagram (a clip whose end comes from `until` cannot be an `after` anchor).
Never name a top-level variable `top`, `name`, `status` or another window
global in a page: it throws and nothing is drawn (`lint` reports it).

Per-format values (a callout aimed elsewhere in the vertical cut) go in
`presentation.overrides.<format>.clips.<clip>.params`. To change a template
beyond its parameters, copy its file from
`/usr/share/appmage/web-runtime/apps/studio/src/server/library/templates/`,
edit it and import it as your own composition.

## Checks

- `studio lint` warns when a composition reads the clock
  (`Date.now`, `performance.now`), uses `Math.random`, timers, or loads from
  the network. Each of these makes renders differ or fail offline.
- Every render reports **text that ends up outside the frame** in its
  `warnings`, with the text and its box, for example:
  `intro: text outside the vertical frame at 2.8s: "A" [-216,662,-40,1002]`.
  Size text relative to both dimensions (`min(13vh, 15vw)`), not the height
  alone, so it fits wide, vertical and square formats.

## Example

A complete intro with a WebGL background, particles and a letter-by-letter
title reveal:

```html
<!doctype html>
<html><head><meta charset="utf-8">
<style>
  html, body { margin: 0; width: 100vw; height: 100vh; overflow: hidden; background: #05060f; }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  .word { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
          font: 800 min(13vh, 15vw) "Inter", sans-serif; color: #fff; }
  .word span { opacity: 0; transform: translateY(.6em) scale(1.4); filter: blur(18px);
               animation: rise .9s cubic-bezier(.2,.9,.2,1.15) forwards;
               animation-delay: calc(.35s + var(--i) * .07s); }
  @keyframes rise { to { opacity: 1; transform: none; filter: blur(0); } }
</style></head>
<body><canvas id="fx"></canvas><div class="word" id="word"></div>
<script>
  const studio = window.__studio, { width, height } = studio.frame;
  [...studio.params.title].forEach((ch, i) => {
    const s = document.createElement("span"); s.textContent = ch; s.style.setProperty("--i", i);
    document.getElementById("word").append(s);
  });
  const fx = document.getElementById("fx").getContext("2d");
  fx.canvas.width = width; fx.canvas.height = height;
  const rnd = studio.random(42);
  const dots = Array.from({ length: 200 }, () => ({ x: rnd(), y: rnd(), v: 0.02 + rnd() * 0.06 }));
  studio.onSeek(t => {
    fx.clearRect(0, 0, width, height);
    fx.fillStyle = "rgba(160,225,255,.8)";
    for (const d of dots) {
      fx.beginPath();
      fx.arc(d.x * width, (((d.y - d.v * t) % 1) + 1) % 1 * height, 2, 0, 6.2832);
      fx.fill();
    }
  });
</script></body></html>
```
