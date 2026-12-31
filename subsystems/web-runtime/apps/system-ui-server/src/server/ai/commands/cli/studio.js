// `studio`: the Studio engine's commands, one definition for os-cfg and the Assistant's `os`
// tool (CliGroup.js). Each is a thin call onto StudioRpc (apps/studio); no logic lives here
// beyond turning CLI words into the RPC's parameters. How a result reads in a terminal (and a
// terminal's wait on a job) lives in os-cfg.js; the Assistant follows a job with `studio status`.
import { readFile } from "node:fs/promises";
import { defineCliGroup, defined, json, list, num, yes, asksAgain, covered } from "./CliGroup.js";

/** "wide:1920x1080,vertical:1080x1920" (or the same as a list) -> [{id, width, height}]. */
export function studioFormats(value) {
  if (!value) return undefined;
  if (Array.isArray(value) && value.every((v) => v && typeof v === "object")) return value;
  return list(value).map((entry) => {
    const match = /^([a-z0-9][a-z0-9._-]*):(\d+)x(\d+)$/iu.exec(String(entry).trim());
    if (!match) throw Object.assign(new Error(`invalid format '${entry}', expected id:WIDTHxHEIGHT`), { code: "INVALID_ARGS" });
    return { id: match[1], width: Number(match[2]), height: Number(match[3]) };
  });
}

const actor = { flag: "--actor <id>", description: "Who is making the change" };
const clip = { flag: "--clip <id>", description: "Clip id", required: true };
const apply = (what) => ({ flag: "--apply", description: what });
const fail = (message) => { throw Object.assign(new Error(message), { code: "INVALID_ARGS" }); };

/** "0.2,0.4" -> { x, y } fractions of the frame. */
function point(value, flag) {
  const [x, y] = String(value).split(",").map(Number);
  if (![x, y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) fail(`${flag} takes x,y fractions`);
  return { x, y };
}

/** A region bound: seconds, scene:<id> or clip:<id>[@start|@end][+offset] (engine/Regions.js). */
export function regionBound(value, flag) {
  if (value && typeof value === "object") return value;
  const s = String(value);
  if (/^-?[\d.]+$/u.test(s)) return { at: Number(s) };
  const m = /^(scene|clip):([^+@-][^+@]*?)(?:@(start|end))?([+-][\d.]+)?$/u.exec(s);
  if (!m) fail(`${flag}: seconds, scene:<id> or clip:<id>[@start|@end][+offset]`);
  return m[1] === "scene" ? { scene: m[2] } : defined({ clip: m[2], edge: m[3], offset: m[4] ? Number(m[4]) : undefined });
}

/** --set key=value (repeatable, or an object) -> { key: value }, numbers as numbers. */
export function regionSet(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "object" && !Array.isArray(value)) return value;
  const out = {};
  for (const kv of Array.isArray(value) ? value : [value]) {
    const [k, ...rest] = String(kv).split("=");
    const v = rest.join("=");
    if (!k || rest.length === 0) fail(`--set takes key=value (got ${kv})`);
    out[k] = /^-?\d+(\.\d+)?$/u.test(v) ? Number(v) : v;
  }
  return out;
}

const regionOptions = [
  { flag: "--kind <kind>", description: "Track kind: music, narration, sfx, captions, highlights, spark, cursor, overlays, video" },
  { flag: "--track <id>", description: "One track instead of a kind" },
  { flag: "--from <bound>", description: "seconds, scene:<id> or clip:<id>[@start|@end][+offset]" },
  { flag: "--to <bound>", description: "seconds, scene:<id> (its end) or clip:<id>[@start|@end][+offset]" },
  { flag: "--off", description: "Turn the track off there" },
  { flag: "--set <key=value...>", description: "Override a parameter (repeatable), e.g. level=-18 plate=none", type: "list" },
  { flag: "--note <text>", description: "Why" },
];
const regionFields = (a) => defined({ kind: a.kind, track: a.track, from: a.from ? regionBound(a.from, "--from") : undefined, to: a.to ? regionBound(a.to, "--to") : undefined,
  off: a.off ? true : undefined, set: a.set ? regionSet(a.set) : undefined, note: a.note });

/** The cameraPlan request from `studio camera` inputs. */
export function cameraParams(a) {
  const within = a.within ? (typeof a.within === "object" && !Array.isArray(a.within) ? [a.within.x, a.within.y, a.within.width, a.within.height] : list(a.within).map(Number)) : null;
  if (within && (within.length !== 4 || within.some((v) => !Number.isFinite(v)))) fail("--within takes x,y,width,height fractions");
  return defined({ project: a.project, clip: a.clip, match: a.follow, within: within ? { x: within[0], y: within[1], width: within[2], height: within[3] } : undefined, fit: a.fit,
    padding: num(a.padding), maxZoom: num(a.maxZoom), maxCrop: num(a.maxCrop), establish: num(a.establish), transition: num(a.transition),
    format: a.format, apply: a.apply ? true : undefined, actor: a.actor });
}
const ifRevision = { flag: "--if-revision <rev>", description: "Reject if the document changed since this revision" };
const project = "The Studio Document id (studio list)";

export const STUDIO_CLI = defineCliGroup({
  namespace: "studio",
  readAllowance: covered("reads the person's own video projects, between edits of them"),
  rpcClass: "StudioRpc",
  description: "Make videos with Studio: documents, media, narration, captions, sound, checks, preview and render",
  docs: "agent.studio",
  // In an agent's quick reference: the everyday commands (quick: true); the rest are `studio --help`.
  reference: "summary",
  // Example values for a command's required inputs, where it has no example of its own.
  samples: { project: "app-launch", id: "logo", job: "job-1", asset: "take1", clip: "take1-clip", state: "on", prompt: "soft airy UI whoosh",
    type: "crossfade", ranges: "12.5-31:6", at: "1,4.5", file: "~/Videos/Launch/logo.png", title: "Subscriptions launch", license: "own" },
  // One up-front approval covers the changes to a document this task creates (ResourceScopes).
  resource: { kind: "studio.document", noun: "video", param: "project" },
  subgroups: { sound: "Sound design: licence-clean library, music bed with ducking, sound effects from takes, clean voice, listen-check" },
  commands: {
    capabilities: { description: "What the engine implements today", risk: "read", rpc: "capabilities", params: () => ({}) },
    list: { description: "List Studio Documents", risk: "read", rpc: "libraryList", params: () => ({}), intents: ["my studio videos", "studio documents"] },
    create: { allowance: covered("a new video project in the person's own library; nothing is replaced"), quick: true,
      description: "Create a Studio Document (a video project in ~/Videos/Studio)", risk: "local-write",
      intents: ["make a video", "make a launch video", "make a promo video", "product video from these files", "create a video in studio", "edit a video with narration and music"],
      args: ["id"], argDescriptions: { id: "Document id, e.g. app-launch" },
      options: [
        { flag: "--title <title>", description: "Document title", required: true },
        { flag: "--kind <kind>", description: "video | deck | guide | live | mixed" },
        { flag: "--fps <fps>", description: "Frames per second", type: "number" },
        { flag: "--formats <list>", description: "Output formats as id:WxH,… (default wide:1920x1080)" },
        { flag: "--locale <locale>", description: "Language of the document text (e.g. en, ta, ar)" },
        actor,
      ],
      examples: [{ cmd: "studio create app-launch --title \"Subscriptions launch\" --formats wide:1920x1080" }],
      resource: { param: "id", creates: true },
      rpc: "projectCreate", params: (a) => defined({ id: a.id, title: a.title, kind: a.kind, fps: num(a.fps), formats: studioFormats(a.formats), locale: a.locale, actor: a.actor }),
    },
    rename: { allowance: covered("the title of the person's own video, kept in its history and undone with studio undo"), quick: true,
      description: "Rename a video (its title; the id stays)", risk: "local-write", intents: ["rename my video"],
      args: ["project", "title"], argDescriptions: { project, title: "The new title" }, options: [actor],
      rpc: "projectPatch", params: (a) => defined({ project: a.project, ops: [{ op: "replace", path: "/document/title", value: a.title }], note: "rename", actor: a.actor }) },
    duplicate: { allowance: covered("a copy beside the person's own video; nothing is replaced"),
      description: "Duplicate a video with its media under a new id (not its renders or history)", risk: "local-write", intents: ["duplicate my video", "make a copy of this video project"],
      args: ["project", "id"], argDescriptions: { project, id: "Id of the copy, e.g. app-launch-2" }, options: [{ flag: "--title <title>", description: "Title of the copy" }, actor],
      rpc: "projectDuplicate", params: (a) => defined({ project: a.project, id: a.id, title: a.title, actor: a.actor }) },
    delete: { allowance: asksAgain("takes a whole video away, with its media and renders"),
      description: "Move a whole video to the Trash (Files can restore it)", risk: "destructive", intents: ["delete my video project"],
      args: ["project"], argDescriptions: { project }, options: [{ flag: "--if-revision <revision>", description: "Only while it is still at this revision (studio state gives it)" }],
      rpc: "projectDelete", params: (a) => defined({ project: a.project, ifRevision: a.ifRevision }) },
    "render-delete": { allowance: asksAgain("takes a finished video file away"),
      description: "Move one finished render's video file to the Trash; the project stays", risk: "destructive",
      args: ["project", "key"], argDescriptions: { project, key: "Render key (studio renders)" },
      examples: [{ cmd: "studio render-delete app-launch wide-1080" }], rpc: "renderDelete", params: (a) => ({ project: a.project, key: a.key }) },
    state: { description: "The full document: every layer, revision, validation errors and warnings", risk: "read", args: ["project"], argDescriptions: { project },
      rpc: "projectState", params: (a) => ({ project: a.project }) },
    patch: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Edit the document with a JSON Patch (RFC 6902): all or nothing, validated, undoable", risk: "local-write",
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--file <path>", description: "File holding the JSON Patch array", assistant: false, path: "read" },
        { flag: "--ops <json>", description: "The JSON Patch array, e.g. [{\"op\":\"replace\",\"path\":\"/presentation\",\"value\":{...}}]", type: "json" },
        ifRevision, { flag: "--note <text>", description: "History note" }, actor,
      ],
      examples: [{ cmd: "studio patch app-launch", args: { ops: [{ op: "replace", path: "/document/title", value: "Subscriptions launch" }] } }],
      rpc: "projectPatch",
      params: (a, ctx) => {
        const build = (ops) => {
          if (!Array.isArray(ops)) throw Object.assign(new Error("give --ops (or --file) with a JSON Patch array"), { code: "INVALID_ARGS" });
          return defined({ project: a.project, ops, ifRevision: a.ifRevision, note: a.note, actor: a.actor });
        };
        return a.file ? readFile(ctx.path(a.file), "utf8").then((text) => build(JSON.parse(text))) : build(json(a.ops));
      },
    },
    undo: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"), description: "Undo the latest change", risk: "local-write", args: ["project"], options: [actor], rpc: "projectUndo", params: (a) => defined({ project: a.project, actor: a.actor }) },
    revert: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Take back one history entry, unless a later change touched the same places", risk: "local-write",
      args: ["project", "entry"], argDescriptions: { project, entry: "The history entry's seq (studio history)" }, options: [actor],
      examples: [{ cmd: "studio revert app-launch 14" }],
      rpc: "projectRevert", params: (a) => defined({ project: a.project, entry: num(a.entry), actor: a.actor }),
    },
    "clip-edit": { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "One timeline edit (move, trim, split, delete, duplicate, …), anchors kept; --apply writes it", risk: "local-write",
      args: ["project", "op"], argDescriptions: { project, op: "move | trim | split | delete | ripple-delete | duplicate | insert | set | anchor" },
      options: [
        { flag: "--clip <id>", description: "The clip to edit" },
        { flag: "--to <seconds>", description: "move: the new start", type: "number" },
        { flag: "--by <seconds>", description: "move: how far (+ later); trim: how far the edge moves (+ later)", type: "number" },
        { flag: "--track <id>", description: "move: to this track; insert: onto this track (default: the first that suits the asset, made when there is none)" },
        { flag: "--role <role>", description: "insert a sound: narration | dialogue | music (default) | sfx | ambient" },
        { flag: "--edge <edge>", description: "trim: in or out" },
        { flag: "--at <seconds>", description: "split: the cut; insert/anchor: the start", type: "number" },
        { flag: "--asset <id>", description: "insert: the document asset" },
        { flag: "--template <id>", description: "insert a title instead of an asset: title-card, lower-third, captions, end-card, … (studio plugins --kind template)" },
        { flag: "--params <json>", description: "insert/set: the template's words and settings, e.g. {\"title\":\"Our trip\"} (studio plugin <template>); set merges them, an empty value takes one out", type: "json" },
        { flag: "--volume <n>", description: "set: how loud the clip's own sound is: 0 silent, 1 as it is, up to 4", type: "number" },
        { flag: "--fade-in <seconds>", description: "set: fade in over this long (0 none); a video's own sound fades with its picture", type: "number" },
        { flag: "--fade-out <seconds>", description: "set: fade out over this long (0 none)", type: "number" },
        { flag: "--after <clip>", description: "insert/anchor: start when this clip ends (insert default: the end of the track)" },
        { flag: "--with <clip>", description: "anchor: start with this clip" },
        { flag: "--in <seconds>", description: "insert: source in-point", type: "number" },
        { flag: "--out <seconds>", description: "insert: source out-point", type: "number" },
        { flag: "--duration <seconds>", description: "insert: length", type: "number" },
        { flag: "--snap", description: "Snap to frames and nearby clip edges" },
        apply("Write the ops (otherwise they are only shown)"), ifRevision, actor,
      ],
      examples: [{ cmd: "studio clip-edit app-launch split --clip intro --at 4.5 --apply" }, { cmd: "studio clip-edit app-launch trim --clip intro --edge out --by -0.5" },
        { cmd: "studio clip-edit app-launch insert --template title-card --params '{\"title\":\"Our trip\",\"background\":\"transparent\"}' --at 1 --duration 3 --apply" }],
      rpc: "clipEdit",
      params: (a) => defined({ project: a.project, op: a.op, clip: a.clip, to: num(a.to), by: num(a.by), track: a.track, edge: a.edge, at: num(a.at), asset: a.asset, role: a.role, template: a.template, params: json(a.params), volume: num(a.volume), fadeIn: num(a.fadeIn), fadeOut: num(a.fadeOut),
        after: a.after, with: a.with, in: num(a.in), out: num(a.out), duration: num(a.duration), snap: yes(a.snap) || undefined, apply: yes(a.apply) || undefined, ifRevision: a.ifRevision, actor: a.actor }),
    },
    history: { description: "Change history", risk: "read", args: ["project"], options: [{ flag: "--limit <n>", description: "Entries (default 50)", type: "number" }],
      rpc: "projectHistory", params: (a) => ({ project: a.project, limit: num(a.limit) ?? 50 }) },
    import: { allowance: covered("copies a file of the person's into their own project"), quick: true,
      description: "Import a media file (video, audio, image) as an asset, with its licence", risk: "local-write",
      args: ["project", { name: "file", path: "read" }], argDescriptions: { project, file: "The file, e.g. ~/Videos/Launch/logo.png" },
      options: [
        { flag: "--license <id>", description: "Licence id: own, CC0, CC-BY-4.0, …", required: true },
        { flag: "--attribution <text>", description: "Required credit, if any" },
        { flag: "--id <assetId>", description: "Asset id (default: derived from the content hash)" },
        { flag: "--background", description: "Return the job at once (a large file): follow it with studio status <job>, stop it with studio cancel <job>" },
        actor,
      ],
      examples: [{ cmd: "studio import app-launch ~/Videos/Launch/logo.png --id logo --license own" }],
      rpc: "assetsImport",
      params: (a, ctx) => defined({ project: a.project, file: ctx.path(a.file), license: defined({ id: a.license, attribution: a.attribution }), id: a.id, background: a.background ? true : undefined, actor: a.actor }),
    },
    narrate: { allowance: asksAgain("sends the text to a speech service, and may be paid for"), quick: true,
      description: "Make one narration line (text to speech) as an asset; it listens back and reports a mismatch", risk: "local-write",
      intents: ["add narration", "voice over", "narrate the video"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--text <text>", description: "Narration text" },
        { flag: "--beat <beatId>", description: "Use this beat's narration" },
        { flag: "--id <assetId>", description: "Asset id, e.g. n1" },
        { flag: "--voice <voice>", description: "Voice override" },
        { flag: "--provider <id>", description: "AI provider for this narration (e.g. gemini)" },
        { flag: "--model <id>", description: "TTS model" },
        { flag: "--style <direction>", description: "Delivery direction, e.g. \"Warm, confident product narrator\"" },
        { flag: "--no-tighten", description: "Keep the voice as generated (default: trim silence, shorten long pauses, time captions from the phrases)" },
        { flag: "--max-pause <seconds>", description: "Longest pause kept between phrases (default 0.32)", type: "number" },
        { flag: "--caption <text>", description: "Caption wording when it differs from the spoken words (e.g. a URL)" },
        { flag: "--no-verify", description: "Skip listening back (default: transcribe and compare with the script)" },
        actor,
      ],
      examples: [{ cmd: "studio narrate app-launch --id n1 --text \"Meet Subscriptions.\" --style \"Warm, upbeat product launch narrator\"" }],
      rpc: "generateNarration",
      params: (a) => defined({ verify: a.verify === false ? false : undefined, caption: a.caption, tighten: a.tighten === false ? false : undefined, maxPause: num(a.maxPause),
        project: a.project, text: a.text, beat: a.beat, id: a.id, voice: a.voice, style: a.style, provider: a.provider, model: a.model, actor: a.actor }),
    },
    plugins: { description: "List plugins (templates, effects, transitions, audio)", risk: "read", options: [{ flag: "--kind <kind>", description: "template | effect | transition | audio | exporter …" }],
      rpc: "pluginsList", params: (a) => defined({ kind: a.kind }) },
    plugin: { description: "Describe one plugin and its parameters", risk: "read", args: ["id"], argDescriptions: { id: "Plugin id, e.g. handwriting" }, rpc: "pluginsDescribe", params: (a) => ({ id: a.id }) },
    brand: { description: "Brand kits (colours, fonts, logo from the OS theme), brand templates and caption styles", risk: "read", rpc: "brandKits", params: () => ({}) },
    lint: { description: "Check the document: validation errors, unsourced claims, and whether every format compiles", risk: "read", args: ["project"], argDescriptions: { project },
      rpc: "lint", params: (a) => ({ project: a.project }) },
    captions: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Caption style (clean, karaoke, bold, minimal), word-timed; --preview shows the cues, changes nothing", risk: "local-write",
      intents: ["add captions", "subtitles on the video"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--style <style>", description: "clean | karaoke | bold | minimal" },
        { flag: "--from <source>", description: "narration (default) | takes | all" },
        { flag: "--position <where>", description: "bottom (default) or upper-third, for every format" },
        { flag: "--format <id>", description: "Format to preview (default: the first)" },
        { flag: "--preview", description: "Show the cues the style would make; change nothing" },
        ifRevision, actor,
      ],
      rpc: (a) => (a.preview ? "captionsPreview" : "captionsStyle"), rpcs: ["captionsPreview", "captionsStyle"],
      examples: [{ cmd: "studio captions app-launch --style bold" }],
      params: (a) => {
        if (!a.preview && !a.style) throw Object.assign(new Error("give --style (or --preview to see the current cues)"), { code: "INVALID_ARGS" });
        return a.preview ? defined({ project: a.project, style: a.style, from: a.from, format: a.format })
          : defined({ project: a.project, style: a.style, from: a.from, position: a.position, ifRevision: a.ifRevision, actor: a.actor });
      },
    },
    "captions-set": { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Captions switch: cues from narration, takes, all or none, and whether burned in", risk: "local-write",
      args: ["project"], options: [{ flag: "--from <source>", description: "narration | takes | all | none" }, { flag: "--burn-in <yes|no>", description: "Burn captions into the picture" }, ifRevision, actor],
      rpc: "captionsSet", params: (a) => defined({ project: a.project, from: a.from, burnIn: yes(a.burnIn), ifRevision: a.ifRevision, actor: a.actor }),
    },
    "sound library": {
      description: "Licence-clean sounds: built-in effects and beds (CC0) and your own library", risk: "read",
      rpc: "soundLibrary", params: () => ({}),
    },
    "sound music": { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Music bed from a library sound or an asset: levelled, ducked under narration; --apply places it", risk: "local-write",
      intents: ["add music", "background music", "music bed"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--sound <id>", description: "Library id, e.g. calm-pad or soft-pulse" }, { flag: "--asset <id>", description: "Audio asset already in the document" },
        { flag: "--clip <id>", description: "Clip id (default music-bed)" }, { flag: "--at <seconds>", description: "Start time", type: "number" },
        { flag: "--with <clip>", description: "Start with this clip" }, { flag: "--until <clip>", description: "End when this clip ends" },
        { flag: "--in <seconds>", description: "Start this far into the music (a looped bed wraps)", type: "number" },
        { flag: "--level <lufs>", description: "Bed loudness before ducking (default -24)", type: "number" }, { flag: "--duck <dB>", description: "How far it goes down under speech (default 12)", type: "number" },
        { flag: "--attack <seconds>", description: "Down-ramp before a line (default 0.35)", type: "number" }, { flag: "--release <seconds>", description: "Up-ramp after a line (default 0.9)", type: "number" },
        { flag: "--hold <seconds>", description: "Gaps shorter than this stay ducked (default 1.2)", type: "number" },
        { flag: "--sections <mode>", description: "swell | breath | none at chapter cards (default swell)" }, { flag: "--swell <dB>", description: "Lift at a chapter card (default 4)", type: "number" },
        { flag: "--fade-in <seconds>", description: "Default 1.5", type: "number" }, { flag: "--fade-out <seconds>", description: "Default 3", type: "number" },
        { flag: "--apply", description: "Import and place the bed" }, ifRevision, actor,
      ],
      examples: [{ cmd: "studio sound music app-launch --asset music --apply" }],
      rpc: "soundMusic",
      params: (a) => {
        const bed = defined({ duckDb: num(a.duck), attack: num(a.attack), release: num(a.release), hold: num(a.hold), sections: a.sections, swellDb: num(a.swell), fadeIn: num(a.fadeIn), fadeOut: num(a.fadeOut) });
        return defined({ project: a.project, sound: a.sound, asset: a.asset, clip: a.clip, at: num(a.at), with: a.with, until: a.until, in: num(a.in), level: num(a.level),
          bed: Object.keys(bed).length ? bed : undefined, apply: a.apply ? true : undefined, ifRevision: a.ifRevision, actor: a.actor });
      },
    },
    "sound sfx": { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Sound effects: clicks from take clicks, whooshes on transitions, pops on cards; --apply places them", risk: "local-write",
      intents: ["add sound effects", "whoosh and pop sounds"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--no-clicks", description: "No clicks" }, { flag: "--no-transitions", description: "No whooshes" }, { flag: "--no-cards", description: "No pops" },
        { flag: "--clips <ids>", description: "Only these take clips get clicks (comma-separated)", type: "list" },
        { flag: "--click-volume <v>", description: "Default 0.3", type: "number" }, { flag: "--whoosh-volume <v>", description: "Default 0.35", type: "number" }, { flag: "--pop-volume <v>", description: "Default 0.32", type: "number" },
        { flag: "--click-sound <id>", description: "Default click-soft" }, { flag: "--whoosh-sound <id>", description: "Default whoosh-soft" }, { flag: "--pop-sound <id>", description: "Default pop-soft" },
        { flag: "--apply", description: "Place them" }, ifRevision, actor,
      ],
      examples: [{ cmd: "studio sound sfx app-launch --apply" }],
      rpc: "soundSfx",
      params: (a) => {
        const kind = (sound, volume) => defined({ sound, volume: num(volume) });
        const sounds = Object.fromEntries(Object.entries({ click: kind(a.clickSound, a.clickVolume), transition: kind(a.whooshSound, a.whooshVolume), card: kind(a.popSound, a.popVolume) })
          .filter(([, v]) => Object.keys(v).length));
        return defined({ project: a.project, clicks: a.clicks === false ? false : undefined, transitions: a.transitions === false ? false : undefined, cards: a.cards === false ? false : undefined,
          clips: list(a.clips), sounds: Object.keys(sounds).length ? sounds : undefined, apply: a.apply ? true : undefined, ifRevision: a.ifRevision, actor: a.actor });
      },
    },
    "sound voice": { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Clean narration: match each line to -18 LUFS, de-ess, compress; --apply sets it", risk: "local-write",
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--target <lufs>", description: "Narration loudness before the master (default -18)", type: "number" },
        { flag: "--deess <0-1>", description: "De-esser intensity (default 0.45)", type: "number" }, { flag: "--highpass <hz>", description: "Default 80", type: "number" },
        { flag: "--apply", description: "Set the voice chain on the clips" }, ifRevision, actor,
      ],
      examples: [{ cmd: "studio sound voice app-launch --apply" }],
      rpc: "soundVoice",
      params: (a) => {
        const voice = defined({ deess: num(a.deess), highpass: num(a.highpass) });
        return defined({ project: a.project, target: num(a.target), voice: Object.keys(voice).length ? voice : undefined, apply: a.apply ? true : undefined, ifRevision: a.ifRevision, actor: a.actor });
      },
    },
    "preview-live": {
      description: "The live preview served from the document (no render): URL, revision, compile error", risk: "read",
      args: ["project"], argDescriptions: { project }, options: [{ flag: "--format <id>", description: "Format id" }, { flag: "--draft", description: "The 540p draft plan" }],
      rpc: "previewLive", params: (a) => defined({ project: a.project, format: a.format, tier: a.draft ? "draft" : undefined }),
    },
    qa: { allowance: covered("makes or checks files of the person's own project, again after every edit"),
      description: "Run the checks on a format (plan, files, latest render) by the project's rules; a job: studio status", risk: "local-write",
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--format <id>", description: "Format id (default: the first)" }, { flag: "--render <key>", path: "read-or-key", description: "Render key or file to measure (default the latest of the format)" },
        { flag: "--only <checks>", description: "Only these checks (comma-separated)", type: "list" }, { flag: "--skip <checks>", description: "Skip these checks (comma-separated)", type: "list" },
        { flag: "--wait", description: "Wait for the report", assistant: false },
      ],
      rpc: "qaRun", params: (a) => defined({ project: a.project, format: a.format, render: a.render, only: list(a.only), skip: list(a.skip) }),
    },
    render: { allowance: covered("makes or checks files of the person's own project, again after every edit"), quick: true,
      description: "Render a format to MP4 (+ captions); a job (studio status <job>); --play opens it in Media", risk: "local-write",
      intents: ["render the video", "export the video to mp4"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--format <id>", description: "Format id (default: the first)" }, { flag: "--force", description: "Ignore cached overlays, scenes and renders" },
        { flag: "--draft", description: "Fast 540p draft from proxies of the takes, labelled DRAFT (check timing; the final reads full-quality sources)" },
        { flag: "--scene <id>", description: "Render only this timeline scene (presentation.scenes), with its transitions" },
        { flag: "--quality <level>", description: "best (larger, slower) | standard (default) | small (a smaller file)" },
        { flag: "--exporter <json>", description: "MP4 exporter parameters, e.g. {\"crf\":20,\"preset\":\"fast\"}", type: "json" },
        { flag: "--no-motion-blur", description: "Render camera moves sharp (the clips' motion blur off for this render)" },
        { flag: "--ducking <mode>", description: "Music under speech: envelope (default) or sidechain" },
        { flag: "--master <mode>", description: "two-pass (default), loudnorm or off" },
        { flag: "--play", description: "Open and play it in Media once it is written" },
        { flag: "--wait", description: "Wait for the job to finish, printing progress", assistant: false }, { flag: "--actor <id>", description: "Who started it" },
      ],
      rpc: "renderStart",
      params: (a) => {
        // the render settings (motion blur, ducking, master) ride in the exporter parameters, over --exporter
        const exporter = defined({ ...(json(a.exporter) ?? {}), motionBlur: a.motionBlur === false ? false : undefined, ducking: a.ducking, master: a.master });
        return defined({ project: a.project, format: a.format, force: a.force ? true : undefined, draft: a.draft ? true : undefined, scene: a.scene, quality: a.quality,
          exporter: Object.keys(exporter).length ? exporter : undefined, play: a.play ? true : undefined, actor: a.actor });
      },
    },
    status: { description: "Status of a Studio job (render, QA, music, ramp): phase, progress, result or error", risk: "read", args: ["job"], argDescriptions: { job: "The job id a call returned" },
      rpc: "renderStatus", params: (a) => ({ job: a.job }) },
    jobs: { description: "Studio jobs in this session (renders, QA, music beds, ramps), with status", risk: "read",
      options: [{ flag: "--project <project>", description: "Only this document" }], rpc: "renderJobs", params: (a) => defined({ project: a.project }) },
    cancel: { allowance: covered("stops a job of the person's own project; it can be started again"), description: "Cancel a Studio job; one still waiting changes nothing", risk: "local-write", resource: false, args: ["job"], argDescriptions: { job: "The job id" },
      rpc: "renderCancel", params: (a) => ({ job: a.job }) },
    "render-anyway": { allowance: asksAgain("makes the final video although its checks found problems"),
      description: "Make the final video although the checks refuse it; only when the person knows what they found", risk: "local-write",
      examples: [{ cmd: "studio render-anyway app-launch --reason \"The still frame at the end is meant\"" }],
      args: ["project"], argDescriptions: { project },
      options: [{ flag: "--reason <text>", description: "Why it is fine as it is, in the person's words (8 characters or more)", required: true }, { flag: "--format <id>", description: "Format id (default: the first)" },
        { flag: "--quality <level>", description: "best | standard (default) | small" }, actor],
      examples: [{ cmd: "studio render-anyway app-launch --reason \"The pause before the title is wanted\"" }],
      rpc: "renderStart", params: (a) => defined({ project: a.project, format: a.format, quality: a.quality, qaOverride: { reason: a.reason }, actor: a.actor }) },
    "render-save": { allowance: covered("a copy of the person's own video into a folder they named; nothing is replaced"), quick: true,
      description: "Save a copy of a finished render into a folder, named after the video (never over another file)", risk: "local-write",
      intents: ["save the video to a folder", "copy the finished video to the usb drive"],
      args: ["project"], argDescriptions: { project },
      options: [{ flag: "--render <key>", description: "Render key (default: latest)" }, { flag: "--folder <folder>", description: "Where to (default ~/Videos)", path: "write" }, actor],
      examples: [{ cmd: "studio render-save app-launch --folder ~/Desktop" }],
      rpc: "renderSave", params: (a, ctx) => defined({ project: a.project, key: a.render, folder: a.folder ? ctx.path(a.folder) : undefined, actor: a.actor }) },
    renders: { description: "Finished renders, newest first", risk: "read", args: ["project"], rpc: "renderList", params: (a) => ({ project: a.project }) },
    frames: { allowance: covered("makes or checks files of the person's own project, again after every edit"),
      description: "Extract PNG frames from a finished render for review", risk: "local-write", args: ["project"],
      options: [{ flag: "--at <times>", description: "Comma-separated seconds, e.g. 1,4.5,9", required: true, type: "list" }, { flag: "--render <key>", description: "Render key (default: latest)" }],
      rpc: "renderFrames",
      params: (a) => {
        const at = list(a.at).map(Number);
        if (at.some((t) => !Number.isFinite(t) || t < 0)) throw Object.assign(new Error("--at takes non-negative seconds"), { code: "INVALID_ARGS" });
        return defined({ project: a.project, at, render: a.render });
      },
    },

    // --- paid generation (central AI service): a job, followed with `studio status <job>` ---
    music: { allowance: asksAgain("sends the prompt to an AI service and is paid per request"),
      description: "Generate music (bed, loop or song) with AI as an asset; paid per request; a job (studio status)", risk: "local-write",
      intents: ["generate music for the video", "make a song", "compose a music bed", "custom background music"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--prompt <text>", description: "Style, mood, instruments, tempo", required: true }, { flag: "--id <assetId>", description: "Asset id" },
        { flag: "--duration <seconds>", description: "Target length (steered by prompt)", type: "number" }, { flag: "--vocals", description: "Allow singing (default instrumental)" },
        { flag: "--lyrics <text>", description: "Exact lyrics to sing" }, { flag: "--lyrics-file <path>", description: "File with the exact lyrics to sing", path: "read" },
        { flag: "--structure <plan>", description: "Section plan, e.g. \"[0:00-0:08] intro, [0:08-0:40] build\"" },
        { flag: "--format <fmt>", description: "mp3 | wav" }, { flag: "--provider <id>", description: "AI provider" }, { flag: "--model <id>", description: "Model, e.g. lyria-3.5 or lyria-3-clip-preview" }, actor,
      ],
      examples: [{ cmd: "studio music app-launch --prompt \"warm upbeat synth pop, 110 bpm\" --duration 60 --id music" }],
      rpc: "generateMusic",
      params: (a, ctx) => {
        const build = (lyrics) => defined({ project: a.project, prompt: a.prompt, id: a.id, durationSeconds: num(a.duration), instrumental: a.vocals || lyrics ? false : undefined, lyrics,
          structure: a.structure, format: a.format, provider: a.provider, model: a.model, actor: a.actor });
        return a.lyricsFile ? readFile(ctx.path(a.lyricsFile), "utf8").then(build) : build(a.lyrics);
      },
    },
    sfx: { allowance: asksAgain("sends the prompt to an AI service and is paid per request"),
      description: "Generate a sound effect with AI, trimmed, as an asset; paid per request; a job (studio status)", risk: "local-write",
      intents: ["generate a sound effect", "make a whoosh sound"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--prompt <text>", description: "The sound, e.g. \"soft airy UI whoosh\"", required: true }, { flag: "--id <assetId>", description: "Asset id" },
        { flag: "--duration <seconds>", description: "Cap the length (with a short fade)", type: "number" }, { flag: "--no-trim", description: "Keep the full generated clip" },
        { flag: "--provider <id>", description: "AI provider" }, { flag: "--model <id>", description: "Model" }, actor,
      ],
      rpc: "generateSoundEffect",
      params: (a) => defined({ project: a.project, prompt: a.prompt, id: a.id, durationSeconds: num(a.duration), trim: a.trim === false ? false : undefined, provider: a.provider, model: a.model, actor: a.actor }),
    },
    why: { description: "Explain where an asset came from", risk: "read", args: ["project", "asset"], argDescriptions: { project, asset: "Asset id" },
      rpc: "assetsWhy", params: (a) => ({ project: a.project, asset: a.asset }) },
    benchmark: { allowance: asksAgain("long, heavy work that nobody repeats many times in a row"),
      description: "Benchmark the renderer on a generated 1080p slice (no document touched), timed per phase; a job", risk: "local-write", resource: false,
      options: [
        { flag: "--seconds <n>", description: "Slice length in seconds (default 30)", type: "number" }, { flag: "--no-overlays", description: "Skip the overlay pass (WebKit)" },
        { flag: "--encoder <id>", description: "auto (default: a hardware encoder a test encode proves, else libx264), cpu, vaapi, nvenc, qsv or amf" },
        { flag: "--actor <id>", description: "Who started it" },
      ],
      rpc: "renderBenchmark", params: (a) => defined({ seconds: num(a.seconds), overlays: a.overlays === false ? false : undefined, encoder: a.encoder, actor: a.actor }),
    },
    parity: { allowance: covered("makes or checks files of the person's own project, again after every edit"),
      description: "Compare a finished render with the preview (frames, sound): pass, fail or inconclusive; a job", risk: "local-write",
      args: ["project"], argDescriptions: { project },
      options: [{ flag: "--render <key>", path: "read-or-key", description: "Render key or file (default the latest final render)" }, { flag: "--samples <n>", description: "Frames compared (default 24)", type: "number" }, { flag: "--actor <id>", description: "Who started it" }],
      rpc: "parityCheck", params: (a) => defined({ project: a.project, render: a.render, samples: num(a.samples), actor: a.actor }),
    },
    // --- live preview and shared links ---
    preview: { allowance: covered("makes or checks files of the person's own project, again after every edit"),
      description: "Prepare a live preview bundle (no render): plan, overlays, proxies, mix; a job with its URL", risk: "local-write",
      intents: ["preview the video", "watch the video before rendering"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--format <id>", description: "Format id (default: the first)" }, { flag: "--draft", description: "The 540p draft plan (to compare with a draft render)" },
        { flag: "--scenes <ids>", description: "Only these timeline scenes, comma-separated", type: "list" }, { flag: "--from <s>", description: "Start (seconds)", type: "number" },
        { flag: "--to <s>", description: "End (seconds)", type: "number" }, { flag: "--approximate", description: "Do not make the render's mix when it is missing; play an approximate mix" },
        { flag: "--actor <id>", description: "Who asked" },
      ],
      rpc: "previewPrepare",
      params: (a) => defined({ project: a.project, format: a.format, tier: a.draft ? "draft" : undefined, scenes: list(a.scenes), from: num(a.from), to: num(a.to), exactMix: a.approximate ? false : undefined, actor: a.actor }),
    },
    "preview-share": {
      // Outward: the link lets others watch (never covered by a video's up-front approval).
      description: "Share the live preview as a read-only, expiring, revocable link; --lan also serves it on the LAN", risk: "outward",
      intents: ["share the preview link", "send a link to the video preview"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--lan", description: "Also serve it on the LAN (another computer on this network can open it)" }, { flag: "--days <n>", description: "Days until it expires", type: "number" },
        { flag: "--label <text>", description: "Who or what it is for" }, { flag: "--format <id>", description: "Format id" }, { flag: "--draft", description: "The 540p draft plan" },
        { flag: "--quality <q>", description: "Picture the link starts with: 540p (default) or 1080p (made on first request)" }, { flag: "--actor <id>", description: "Who asked" },
      ],
      rpc: "previewShare",
      params: (a) => defined({ quality: a.quality, project: a.project, lan: a.lan ? true : undefined, days: num(a.days), label: a.label, format: a.format, tier: a.draft ? "draft" : undefined, actor: a.actor }),
    },
    "preview-links": { description: "Shared preview links (never their tokens): document, LAN, expiry, state; and the LAN listener", risk: "read",
      args: ["[project]"], argDescriptions: { project }, rpc: "previewLinks", params: (a) => defined({ project: a.project }) },
    "preview-revoke": { allowance: asksAgain("takes a shared link away from the people who have it"), description: "Revoke a shared preview link (its id from preview-links): it stops working at once", risk: "local-write", resource: false,
      args: ["id"], argDescriptions: { id: "Link id from preview-links" }, options: [{ flag: "--actor <id>", description: "Who asked" }],
      rpc: "previewRevoke", params: (a) => defined({ id: a.id, actor: a.actor }) },
    "preview-lan": {
      description: "Preview LAN setting: on serves every live shared link on the LAN, off only --lan links", risk: "outward", resource: false,
      args: ["state"], argDescriptions: { state: "on or off" },
      options: [{ flag: "--port <n>", description: "Listener port (default 47900)", type: "number" }, { flag: "--actor <id>", description: "Who asked" }],
      rpc: "previewLanSet",
      params: (a) => (["on", "off"].includes(a.state) ? defined({ on: a.state === "on", port: num(a.port), actor: a.actor }) : fail("state is on or off")),
    },
    "preview-plan": {
      description: "The compiled plan a preview plays (nothing rendered): scenes, overlays, proxies, mix, approximations", risk: "read",
      args: ["project"], argDescriptions: { project },
      options: [{ flag: "--format <id>", description: "Format id" }, { flag: "--draft", description: "The 540p draft plan" }, { flag: "--scenes <ids>", description: "Only these timeline scenes", type: "list" },
        { flag: "--from <s>", description: "Start (s)", type: "number" }, { flag: "--to <s>", description: "End (s)", type: "number" }],
      rpc: "previewPlan", params: (a) => defined({ project: a.project, format: a.format, tier: a.draft ? "draft" : undefined, scenes: list(a.scenes), from: num(a.from), to: num(a.to) }),
    },
    // --- caches and review ---
    "cache stats": { description: "A document's cache sizes and the shared scene cache (shared only without a project)", risk: "read", args: ["[project]"], argDescriptions: { project },
      rpc: "cacheStats", params: (a) => defined({ project: a.project }) },
    "cache clear": { allowance: asksAgain("deletes cached work"),
      description: "Delete cached render work (it is made again on the next render); finished renders are kept", risk: "local-write", resource: false,
      args: ["[project]"], argDescriptions: { project },
      options: [{ flag: "--kinds <list>", description: "scenes,audio,proxies,overlays (default all)", type: "list" }, { flag: "--shared", description: "Also empty the shared scene cache" }, { flag: "--actor <id>", description: "Who is clearing it" }],
      rpc: "cacheClear", params: (a) => defined({ project: a.project, kinds: list(a.kinds), shared: a.shared ? true : undefined, actor: a.actor }),
    },
    review: {
      description: "Review a finished render: contact sheet and findings (black, frozen, silent); pending: ask again", risk: "read",
      intents: ["review the render", "check the finished video"],
      args: ["project"], argDescriptions: { project },
      options: [{ flag: "--render <key>", description: "Render key (default: latest)" }, { flag: "--no-sheet", description: "Skip the contact sheet" }],
      rpc: "review", params: (a) => defined({ project: a.project, render: a.render, sheet: a.sheet === false ? false : undefined }),
    },
    "sound check": {
      description: "Listen-check a render: loudness, true peak, clipping, clicks, ducking depth, waveform plot", risk: "read",
      args: ["project"], argDescriptions: { project },
      options: [{ flag: "--render <key>", path: "read-or-key", description: "Render key or file (default latest)" }, { flag: "--no-plot", description: "No waveform plot" }],
      rpc: "soundCheck", params: (a) => defined({ project: a.project, render: a.render, plot: a.plot === false ? false : undefined }),
    },
    // --- recording takes (screen, window, webcam, sound) ---
    "capture start": {
      // Recording the screen is not "a change to the video": asked each time, never covered by its grant.
      description: "Record a take (screen, window, webcam or sound only) into a document; studio capture stop ends it", risk: "outward", resource: false,
      intents: ["record the screen", "screen recording", "record a take", "record the webcam", "record my voice"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--id <takeId>", description: "Take id, also the asset id" }, { flag: "--label <text>", description: "What this take shows" },
        { flag: "--video <spec>", description: "screen (default), screen:<output>, window:<id>, camera:<dev> (webcam), none (sound only)" },
        { flag: "--audio <spec...>", description: "Audio tracks: mic, mic:<source>, desktop", type: "list" }, { flag: "--cursor <mode>", description: "embedded (default), hidden, metadata" },
        { flag: "--fps <n>", description: "Frame rate (default 60)", type: "number" }, { flag: "--max-seconds <n>", description: "Stop automatically after this long", type: "number" },
        { flag: "--actor <id>", description: "Who is recording" },
      ],
      examples: [{ cmd: "studio capture start app-launch --id take1 --video screen --audio mic" }],
      rpc: "captureStart",
      params: (a) => defined({ project: a.project, id: a.id, label: a.label, video: a.video, audio: list(a.audio), cursor: a.cursor, fps: num(a.fps), maxSeconds: num(a.maxSeconds), actor: a.actor }),
    },
    "capture mark": { allowance: asksAgain("belongs to a screen recording, which the person controls"),
      description: "Add a director mark to the running take", risk: "local-write", resource: false,
      options: [
        { flag: "--kind <kind>", description: "scene | beat | caption | zoom-hint | note | sync | say | spark | reply | cursor (reply: the Assistant's spoken answer, --data {\"text\":..,\"mark\":\"reply-1\"})", default: "note" },
        { flag: "--label <text>", description: "Label" },
        { flag: "--data <json>", description: "Extra facts, e.g. a zoom-hint target: {\"rect\":{\"x\":..,\"y\":..,\"width\":..,\"height\":..}} in screen (logical) pixels", type: "json" },
      ],
      rpc: "captureMark", params: (a) => defined({ kind: a.kind || "note", label: a.label, data: json(a.data) }),
    },
    "capture status": { description: "Current or last take", risk: "read", rpc: "captureStatus", params: () => ({}) },
    "capture stop": { allowance: asksAgain("belongs to a screen recording, which the person controls"),
      description: "Stop the take and add it to its document as an asset; a job (studio status <job>)", risk: "local-write", resource: false,
      intents: ["stop recording", "stop the screen recording"],
      options: [{ flag: "--timeout <seconds>", description: "Longest wait for the take to be finalized and added (default 900)", assistant: false }],
      rpc: "captureStop", params: () => ({}),
    },
    "capture events": {
      description: "A take's event log with video times", risk: "read", args: ["project", "asset"], argDescriptions: { project, asset: "The take's asset id" },
      options: [{ flag: "--types <list>", description: "Comma list: pointer,button,scroll,key,window,windows,director,sync", type: "list" }, { flag: "--limit <n>", description: "Maximum events", type: "number" }],
      rpc: "captureEvents", params: (a) => defined({ project: a.project, asset: a.asset, types: list(a.types), limit: num(a.limit) }),
    },
    "capture index": { allowance: covered("makes or checks files of the person's own project, again after every edit"),
      description: "Index a document's takes that lack an index (marks, heard times, output geometry)", risk: "local-write",
      args: ["project"], argDescriptions: { project },
      options: [{ flag: "--asset <id>", description: "Index this take only" }, { flag: "--all", description: "Re-index every take" }, actor],
      rpc: "captureIndex", params: (a) => defined({ project: a.project, actor: a.actor, asset: a.asset, all: a.all ? true : undefined }),
    },
    // --- camera, cursor, stage, zoom, regions, transitions, speed ---
    camera: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Camera keys for a take clip from its recorded windows and zoom-hint marks: propose or --apply", risk: "local-write",
      intents: ["follow the window with the camera", "frame the app in the recording", "zoom into the window"],
      args: ["project"], argDescriptions: { project },
      options: [
        clip, { flag: "--follow <match>", description: "Window title or app id to follow (default: the focused window)" },
        { flag: "--within <x,y,w,h>", description: "Frame only this part of the window, as fractions (e.g. 0,0,1,0.55 = top 55%)" },
        { flag: "--fit <mode>", description: "contain (show all of it, default) or cover (fill the frame, crop the longer side within --max-crop)" },
        { flag: "--max-crop <f>", description: "Most of the target cut off per side (default 0.04); raise only for a deliberate close-up", type: "number" },
        { flag: "--padding <f>", description: "Margin around the target, fraction of the frame (default 0.05)", type: "number" }, { flag: "--max-zoom <z>", description: "Zoom limit (default 1.8)", type: "number" },
        { flag: "--establish <seconds>", description: "Start wide and push in", type: "number" }, { flag: "--transition <seconds>", description: "Move time between shots (default 0.6)", type: "number" },
        { flag: "--format <id>", description: "Write to this format's override (e.g. a vertical cut)" }, apply("Write the keys to the clip"), { flag: "--actor <id>", description: "Who is editing" },
        { flag: "--keys", description: "Print only the camera keys as JSON (without --apply nothing is written): keep them in a script, e.g. a scene clip's camera", assistant: false },
      ],
      rpc: "cameraPlan", params: (a) => cameraParams(a),
    },
    cursor: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Smooth synthetic cursor for a take clip from its pointer log: propose, --apply or --remove", risk: "local-write",
      intents: ["smooth the mouse cursor", "bigger cursor in the video"],
      args: ["project"], argDescriptions: { project },
      options: [
        clip, { flag: "--size <n>", description: "Multiple of the native cursor size (default 1.6)", type: "number" }, { flag: "--theme <theme>", description: "dark (default) or light" },
        { flag: "--no-ripple", description: "No ripple on clicks" }, { flag: "--no-hide-while-typing", description: "Keep the cursor visible while typing" }, { flag: "--fixed-size", description: "Do not grow with the camera zoom" },
        { flag: "--samples <n>", description: "Motion-blur samples per frame (1 = none)", type: "number" }, { flag: "--shutter <f>", description: "Shutter, fraction of a frame (default 0.5)", type: "number" },
        { flag: "--smoothing <n>", description: "Spring stiffness for real pointer paths (default 14; lower is smoother)", type: "number" }, { flag: "--travel <seconds>", description: "Glide time to a scripted click (default 0.65)", type: "number" },
        { flag: "--marks <json>", description: "Cursor marks the take did not log, a JSON array of {v, label, data, source} (kept in the clip)", type: "json" },
        { flag: "--only <pattern>", description: "Only marks whose label matches click; the rest are waypoints (kept)" }, { flag: "--show <when>", description: "always (default) or clicks: drawn only around its clicks (kept)" },
        apply("Add the cursor clip"), { flag: "--remove", description: "Remove the cursor clip" }, { flag: "--actor <id>", description: "Who is editing" },
      ],
      rpc: "cursorTrack",
      params: (a) => {
        const style = defined({ size: num(a.size), theme: a.theme, ripple: a.ripple === false ? false : undefined, hideWhileTyping: a.hideWhileTyping === false ? false : undefined,
          scaleWithZoom: a.fixedSize ? false : undefined, samples: num(a.samples), shutter: num(a.shutter) });
        let marks;
        try { marks = json(a.marks); } catch { fail("--marks takes a JSON array"); }
        return defined({ project: a.project, clip: a.clip, style: Object.keys(style).length ? style : undefined, smoothing: num(a.smoothing), travel: num(a.travel), marks,
          only: a.only, show: a.show, apply: a.apply ? true : undefined, remove: a.remove ? true : undefined, actor: a.actor });
      },
    },
    stage: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Put a clip on a backdrop, in a laptop, phone or TV frame, tilted in 3D: propose, --apply, --remove", risk: "local-write",
      intents: ["put the recording in a laptop frame", "nice backdrop behind the screen recording", "3d tilt the video"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--clip <id>", description: "Clip id (on a video track)", required: true },
        { flag: "--backdrop <kind>", description: "mesh (default), gradient, blur (the recording itself), image, solid" }, { flag: "--palette <name>", description: "midnight (default), aurora, sunset, ember, graphite, daylight" },
        { flag: "--colors <hex...>", description: "Own colours instead of a palette: base first, then glows or gradient stops", type: "list" }, { flag: "--image <asset>", description: "asset:<id> of an image backdrop" },
        { flag: "--still", description: "Backdrop does not drift" }, { flag: "--device <device>", description: "none (default), laptop, phone, tv" }, { flag: "--silver", description: "Light device finish" },
        { flag: "--notch", description: "Phone camera island" },
        { flag: "--padding <n>", description: "Space around the window, fraction of the short side (default 0.08)", type: "number" }, { flag: "--shadow <n>", description: "Shadow strength 0-1 (default 0.65)", type: "number" },
        { flag: "--tilt <x,y,z>", description: "Resting tilt in degrees: x leans the top away, y turns the right side away, z rotates" }, { flag: "--motion <preset>", description: "none, drift, tilt-in, hero, float, push-in" },
        { flag: "--keys <json>", description: "Explicit keys: JSON array of {t, tiltX, tiltY, rotate, scale, x, y, ease}", type: "json" },
        apply("Write the stage to the clip"), { flag: "--remove", description: "Take the stage off the clip" }, { flag: "--actor <id>", description: "Who is editing" },
      ],
      rpc: "stage",
      params: (a) => {
        const backdrop = defined({ kind: a.backdrop ?? (a.image ? "image" : undefined), palette: a.palette, colors: list(a.colors), image: a.image, drift: a.still ? false : undefined });
        const [x = 0, y = 0, z = 0] = a.tilt ? String(a.tilt).split(",").map(Number) : [];
        const stage = defined({ backdrop: Object.keys(backdrop).length ? backdrop : undefined, device: a.device, deviceColor: a.silver ? "silver" : undefined, notch: a.notch ? true : undefined,
          padding: num(a.padding), shadow: num(a.shadow), tilt: a.tilt ? { x, y, z } : undefined, motion: a.motion, keys: json(a.keys) });
        return defined({ project: a.project, clip: a.clip, stage, apply: a.apply ? true : undefined, remove: a.remove ? true : undefined, actor: a.actor });
      },
    },
    autozoom: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Click and typing auto-zoom camera keys for a take clip, with motion blur: propose or --apply", risk: "local-write",
      intents: ["zoom in on clicks", "auto zoom the screen recording"],
      args: ["project"], argDescriptions: { project },
      options: [
        clip, { flag: "--zoom <z>", description: "Zoom for a single click (default 1.6)", type: "number" }, { flag: "--max-zoom <z>", description: "Zoom limit (default 1.8)", type: "number" },
        { flag: "--off <ranges>", description: "Clip seconds that stay wide, e.g. 3-5.5,8-9 (replaces the saved list; \"none\" clears it)" },
        { flag: "--linger <seconds>", description: "Hold after the last action (default 1.2)", type: "number" }, { flag: "--transition <seconds>", description: "Shortest move (default 0.9)", type: "number" },
        { flag: "--blur-samples <n>", description: "Motion-blur samples per frame (default 8)", type: "number" }, { flag: "--shutter <f>", description: "Shutter, fraction of a frame (default 0.5)", type: "number" },
        { flag: "--no-blur", description: "Remove the motion-blur effect" }, apply("Write the keys to the clip"), { flag: "--actor <id>", description: "Who is editing" },
      ],
      rpc: "autoZoom",
      params: (a) => {
        let off;
        if (a.off === "none") off = [];
        else if (a.off) {
          off = list(a.off).map((part) => {
            const m = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/u.exec(String(part).trim());
            return m ? { from: Number(m[1]), to: Number(m[2]) } : fail(`--off: '${part}' is not a range like 3-5.5`);
          });
        }
        const blur = a.blur === false ? false : (a.blurSamples || a.shutter) ? defined({ samples: num(a.blurSamples), shutter: num(a.shutter) }) : undefined;
        return defined({ project: a.project, clip: a.clip, zoom: num(a.zoom), maxZoom: num(a.maxZoom), off, linger: num(a.linger), transition: num(a.transition),
          motionBlur: blur, apply: a.apply ? true : undefined, actor: a.actor });
      },
    },
    "region list": { description: "Regions, what each kind can set, and their seconds per format", risk: "read", args: ["project"], argDescriptions: { project },
      rpc: "regionList", params: (a) => ({ project: a.project }) },
    "region add": { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Add a region: from here to there, a track kind or one track is off or set differently", risk: "local-write",
      intents: ["no music during this part", "turn the music off from here to there", "quieter music in the intro"],
      args: ["project", "id"], argDescriptions: { project, id: "Region id" },
      options: [...regionOptions, ifRevision, { flag: "--actor <id>", description: "Who is editing" }],
      examples: [{ cmd: "studio region add app-launch quiet-intro --kind music --from 0 --to scene:intro --set level=-30" }],
      rpc: "regionAdd", params: (a) => defined({ project: a.project, region: { id: a.id, ...regionFields(a) }, ifRevision: a.ifRevision, actor: a.actor }),
    },
    "region change": { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Change a region (fields given replace its own; --on clears off)", risk: "local-write",
      args: ["project", "id"], argDescriptions: { project, id: "Region id" },
      options: [...regionOptions, ifRevision, { flag: "--actor <id>", description: "Who is editing" }, { flag: "--on", description: "Clear off" }],
      rpc: "regionChange", params: (a) => defined({ project: a.project, id: a.id, change: { ...regionFields(a), ...(a.on ? { off: false } : {}) }, ifRevision: a.ifRevision, actor: a.actor }),
    },
    "region remove": { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"), description: "Remove a region", risk: "local-write", args: ["project", "id"], argDescriptions: { project, id: "Region id" },
      options: [ifRevision, { flag: "--actor <id>", description: "Who is editing" }], rpc: "regionRemove", params: (a) => defined({ project: a.project, id: a.id, ifRevision: a.ifRevision, actor: a.actor }) },
    "region migrate": { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"), description: "Rewrite older per-scene music settings as music regions (the sound is unchanged)", risk: "local-write", args: ["project"], argDescriptions: { project },
      options: [ifRevision, { flag: "--actor <id>", description: "Who is editing" }], rpc: "regionMigrate", params: (a) => defined({ project: a.project, ifRevision: a.ifRevision, actor: a.actor }) },
    transition: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Transition into a clip: crossfade, push, slide, zoom-through, match-cut, or none to remove", risk: "local-write",
      intents: ["crossfade between clips", "add a transition"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--clip <id>", description: "The incoming clip", required: true }, { flag: "--type <plugin>", description: "crossfade | push | slide | zoom-through | match-cut | none", required: true },
        { flag: "--duration <seconds>", description: "Length (default per type, 0.5-0.6)", type: "number" }, { flag: "--direction <dir>", description: "left | right | up | down (push, slide)" },
        { flag: "--ease <ease>", description: "linear | in | out | in-out" }, { flag: "--zoom <z>", description: "Zoom (zoom-through, match-cut)", type: "number" },
        { flag: "--at <x,y>", description: "zoom-through: point to zoom into, fractions of the frame" }, { flag: "--from <x,y>", description: "match-cut: point in the outgoing clip" },
        { flag: "--to <x,y>", description: "match-cut: matching point in the incoming clip" }, ifRevision, { flag: "--actor <id>", description: "Who is editing" },
      ],
      rpc: "transitionSet",
      params: (a) => {
        const params = defined({ duration: num(a.duration), direction: a.direction, ease: a.ease, zoom: num(a.zoom), ...(a.at ? point(a.at, "--at") : {}),
          from: a.from ? point(a.from, "--from") : undefined, to: a.to ? point(a.to, "--to") : undefined });
        return defined({ project: a.project, clip: a.clip, plugin: a.type, params, ifRevision: a.ifRevision, actor: a.actor });
      },
    },
    ramp: { allowance: covered("an edit of the person's own video project, kept in its history and undone with studio undo"),
      description: "Speed up stretches of a take (typing, waiting) with eased ramps, into a ramped copy", risk: "local-write",
      intents: ["speed up the typing part", "fast forward the waiting", "speed ramp"],
      args: ["project"], argDescriptions: { project },
      options: [
        { flag: "--asset <id>", description: "Video asset (a take)", required: true },
        { flag: "--ranges <list>", description: "from-to:rate, comma separated, in source seconds or mark labels, e.g. 12.5-31:6,40-52:4", required: true },
        { flag: "--ease <seconds>", description: "Time to reach and leave the top speed (default 0.6)", type: "number" }, { flag: "--audio <mode>", description: "mute (default) | duck | keep" },
        { flag: "--id <id>", description: "Id of the ramped asset (default <asset>-ramped)" }, { flag: "--clip <id>", description: "Switch this clip to the ramped copy" },
        { flag: "--badge", description: "Speed badge over each ramp (with --clip)" },
        { flag: "--background", description: "Return the job at once and follow it with studio status <job> (an encode can outlast the request deadline)" },
        { flag: "--actor <id>", description: "Who is editing" },
      ],
      rpc: "speedRamp",
      params: (a) => {
        const at = (v) => (/^\d+(\.\d+)?$/u.test(v) ? Number(v) : { mark: v });
        const ramps = list(a.ranges).map((part) => {
          const m = /^(.+?)-(.+?)(?::(\d+(?:\.\d+)?))?$/u.exec(String(part).trim());
          if (!m) fail(`--ranges: '${part}' is not like 12.5-31:6`);
          return defined({ from: at(m[1]), to: at(m[2]), rate: m[3] ? Number(m[3]) : undefined, ease: num(a.ease) });
        });
        return defined({ project: a.project, asset: a.asset, ramps, audio: a.audio, id: a.id, clip: a.clip, badge: a.badge ? true : undefined, background: a.background ? true : undefined, actor: a.actor });
      },
    },
    // --- terminal tools: os-cfg only ---
    shoot: {
      description: "Record takes from a shot list (JSON): setup, capture, UI and Spark steps, marks; black takes are retaken", risk: "local-write",
      surface: "cli-only", reason: "Drives a whole recording session from the terminal (UI batches, the host's auth prompt, event waits); the Assistant records takes step by step with studio capture start/mark/stop.",
      args: [{ name: "file", path: "read" }], argDescriptions: { file: "Shot list JSON file" },
      options: [{ flag: "--only <ids>", description: "Comma list of take ids to (re)shoot" }, { flag: "--dry", description: "Run the steps without recording (rehearsal)" },
        { flag: "--replace", description: "Reshoot takes that already exist (keeps their ids, so the edit picks up the new recordings)" }, { flag: "--actor <id>", description: "Who is recording" }],
    },
    prep: {
      description: "Prepare this machine for recording: Do Not Disturb on, the Assistant at a set size and place, optionally only new Assistant conversations listed; checks the desktop for empty widget frames. Undo with studio restore", risk: "local-write",
      surface: "cli-only", reason: "Moves and resizes the Assistant's own window and hides its conversation list: meaningless (and self-disrupting) from inside an Assistant thread.",
      options: [{ flag: "--assistant <WxH>", description: "Assistant window size (default 1100x760)" }, { flag: "--align <anchor>", description: "Where: center (default), middle-right, top-left, ..." },
        { flag: "--margin <px>", description: "Pixels in from the edges it touches" }, { flag: "--no-assistant", description: "Leave the Assistant window alone" },
        { flag: "--clean-chats", description: "List only conversations started from now on (earlier chats are hidden, never deleted)" }, { flag: "--no-dnd", description: "Leave Do Not Disturb as it is" }],
    },
    restore: {
      description: "Put back what studio prep changed (Do Not Disturb, the Assistant window and its conversation list)", risk: "local-write",
      surface: "cli-only", reason: "Undoes studio prep, which is cli-only; its saved state lives with the terminal user.",
    },
    commands: {
      description: "The os-cfg studio commands and their metadata", risk: "read",
      surface: "cli-only", reason: "Lists os-cfg's own command tree; in the os tool the same is `studio --help` and `caps studio`.",
    },
  },
});
