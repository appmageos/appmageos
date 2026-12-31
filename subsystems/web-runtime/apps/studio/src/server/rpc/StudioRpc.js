import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { actorAlias, formatAlias, licenseAlias } from "./argAliases.js";
import { CLIP_EDIT_OPS } from "../engine/ClipEdit.js";

// One RPC per Studio operation (spec §10.1). `os-cfg studio`, the Studio UI,
// the Assistant and external agents all use these; responses use the stable
// envelope {schemaVersion, ok, operation, data | error{code,message,details}}.
const Project = z.string().min(1).max(1000).describe("Library id (e.g. 'release-teaser') or an absolute .amstudio path in your home");
const Actor = z.preprocess(actorAlias, z.string().min(1).max(200).optional()).describe("Who made the change (audit history), e.g. 'claude-code' or 'assistant'");
const Format = z.preprocess(formatAlias, z.object({ id: z.string().min(1).max(64), width: z.number().int().min(16).max(7680), height: z.number().int().min(16).max(4320) }).strict());
const PatchOp = z.object({ op: z.enum(["add", "remove", "replace", "move", "copy", "test"]), path: z.string(), from: z.string().optional(), value: z.unknown().optional() }).strict();
const LicenseObject = z.preprocess(licenseAlias, z.object({ id: z.string().min(1).max(100), attribution: z.string().max(500).nullable().optional(), source: z.string().max(500).optional() }).strict());
// a bare id ("own", "CC0-1.0") is the license with that id (s09d on a test VM, 2026-12-11: `license: "own"` was refused and
// the import retried twice on camera); StudioService.assetsImport makes it { id }
const License = z.union([z.string().min(1).max(100).describe("A license id, e.g. 'own' for your own media"), LicenseObject]);

export default class StudioRpc extends BaseRpc {
  static agentScope = "global";

  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Studio";
  }

  async service() { return this.appServer.getService("StudioService"); }

  async envelope(operation, callback) {
    try {
      return { schemaVersion: 1, ok: true, operation, data: await callback(await this.service()) };
    } catch (error) {
      if (!error.code) this.log.warn("studio operation failed", { operation, error: error.message });
      return {
        schemaVersion: 1, ok: false, operation,
        error: { code: error.code || "STUDIO_OPERATION_FAILED", message: error.message, ...(error.details ? { details: error.details } : {}) },
      };
    }
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Report what the Studio engine implements today (executors, exporters, AI, gaps).", schema: z.object({}).optional() })
  capabilities() { return this.envelope("studio.capabilities", s => s.capabilities()); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List Studio Documents in the library (~/Videos/Studio), last edited first: id, title, kind, updatedAt, path, renders (count), duration (seconds, of the newest finished render; null before one), lastRender ({key, format, duration, draft, renderedAt}) and poster (a small JPEG: a frame of the newest render, else of the first scene; null when there is none).", schema: z.object({}).optional() })
  libraryList() { return this.envelope("studio.library.list", s => s.libraryList()); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.projectState",
    description: "Create a Studio Document (video, deck, guide, live or mixed) in the library.",
    schema: z.object({
      id: z.string().min(1).max(64), title: z.string().min(1).max(300),
      kind: z.enum(["video", "deck", "guide", "live", "mixed"]).optional(), fps: z.number().int().min(1).max(120).optional(),
      formats: z.array(Format).max(8).optional(), locale: z.string().max(20).optional(),
      links: z.object({ projectRef: z.string().optional(), taskRef: z.string().optional() }).strict().optional(), actor: Actor,
    }).strict(),
  })
  projectCreate(params) { return this.envelope("studio.project.create", s => s.projectCreate(params)); }

  @rpcMethod({ permission: "system-only", risk: "local-write", evidence: "result",
    description: "Duplicate a video under a new id (and title), with its media, without its renders and history. A job (type duplicate): a quick copy answers {project}, a longer one or background: true answers {job}, stopped by renderCancel, which leaves nothing behind.",
    schema: z.object({ project: Project, id: z.string().min(1).max(64), title: z.string().min(1).max(300).optional(), background: z.boolean().optional(), actor: Actor }).strict() })
  projectDuplicate(params) { return this.envelope("studio.project.duplicate", s => s.projectDuplicate(params)); }

  @rpcMethod({ permission: "system-only", risk: "destructive", evidence: "result",
    description: "Move a whole video (its media, history and renders) to the person's Trash, from where Files can restore it. Refused while a job of it runs, and with ifRevision when it changed since that revision was read.",
    schema: z.object({ project: Project, ifRevision: z.string().min(1).max(128).optional(), actor: Actor }).strict() })
  projectDelete(params) { return this.envelope("studio.project.delete", s => s.projectDelete(params)); }

  @rpcMethod({ permission: "system-only", risk: "destructive", evidence: "result",
    description: "Move one finished render's video file (key, from renderList) to the person's Trash; the video project stays.",
    schema: z.object({ project: Project, key: z.string().min(1).max(64), actor: Actor }).strict() })
  renderDelete(params) { return this.envelope("studio.render.delete", s => s.renderDelete(params)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Read a Studio Document: all layers, revision, validation errors and warnings.", schema: z.object({ project: Project }).strict() })
  projectState(params) { return this.envelope("studio.project.state", s => s.projectState(params)); }

  @rpcMethod({ destinations: { "ops[].value": "fetch" }, paths: { "ops[].path": "none" }, permission: "system-only", check: "StudioRpc.projectState",
    risk: "local-write",
    description: "Apply an RFC 6902 JSON Patch to {document, assets, structure, presentation}; all-or-nothing, validated, recorded in history. Tracks are video, audio or composition; a title or end card is a template clip on a composition track. A clip names its media as \"asset:<id>\" and follows another with after: {clip: \"<id>\"} (a bare asset id or clip id is read that way). A clip's asset may name a sound from Studio's sound library as \"library:<id>\" (ids from soundLibrary); it is imported into the document with its licence (librarySounds in the result).",
    schema: z.object({ project: Project, ops: z.array(PatchOp).min(1).max(500), ifRevision: z.string().max(80).optional(), note: z.string().max(500).optional(), actor: Actor }).strict(),
  })
  projectPatch(params) { return this.envelope("studio.project.patch", s => s.projectPatch(params)); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.projectState", description: "Undo the latest change to a Studio Document (recorded as a new history entry).", schema: z.object({ project: Project, actor: Actor }).strict() })
  projectUndo(params) { return this.envelope("studio.project.undo", s => s.projectUndo(params)); }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "StudioRpc.projectHistory",
    description: "Selective undo: put back what one history entry (projectHistory seq) changed, if nothing changed those places since; otherwise STUDIO_REVERT_CONFLICT lists the later entries (seq, actor) that did, and nothing is written. The revert is a new entry (action revert, reverts: seq): reverting it redoes the change.",
    schema: z.object({ project: Project, entry: z.number().int().min(1).describe("The history entry's seq (projectHistory)"), actor: Actor }).strict() })
  projectRevert(params) { return this.envelope("studio.project.revert", s => s.projectRevert(params)); }

  @rpcMethod({ destinations: { params: "fetch" }, permission: "system-only", risk: "local-write", check: "StudioRpc.projectState",
    description: "The one timeline editing primitive: op move {clip, to | by, track?}, trim {clip, edge: in|out, by}, split {clip, at}, delete {clip}, ripple-delete {clip}, duplicate {clip}, insert {asset, track?, role?, at? | after?, in?, out?, duration?} (without a track: the first that suits the asset, made when there is none; role picks the kind of audio track, default music; without at or after: at the end of the track), insert {template, params, track?, at? | after?, duration?} (a title over the pictures: pluginsList kind template names them, pluginsDescribe their params), set {clip, params?, volume?, fadeIn?, fadeOut?} (params change a title: merged, an empty value takes one out; volume 0 silences a clip's own sound, 1 is as it is; fades in seconds, 0 for none: the picture of a video or picture, the sound of a sound) or anchor {clip, after | with | at}. Anchors are kept: moving or trimming a clip placed after/with another changes its gap/offset, and clips placed from it follow. snap rounds to frames and nearby clip edges. Returns the JSON Patch ops and the clip it leaves selected; only apply writes them (through projectPatch: validated, recorded, undoable; ifRevision refuses a document that moved on).",
    schema: z.object({
      project: Project, op: z.enum(CLIP_EDIT_OPS), clip: z.string().min(1).max(200).optional(),
      to: z.number().min(0).max(36000).optional(), by: z.number().min(-36000).max(36000).optional(), track: z.string().min(1).max(200).optional(),
      edge: z.enum(["in", "out"]).optional(), at: z.number().min(0).max(36000).optional(), asset: z.string().min(1).max(200).optional(),
      template: z.string().min(1).max(100).optional(), params: z.record(z.unknown()).optional(),
      volume: z.number().min(0).max(4).optional(), fadeIn: z.number().min(0).max(10).optional(), fadeOut: z.number().min(0).max(10).optional(),
      after: z.string().min(1).max(200).optional(), with: z.string().min(1).max(200).optional(), id: z.string().min(1).max(200).optional(),
      role: z.enum(["narration", "dialogue", "music", "sfx", "ambient"]).optional(),
      in: z.number().min(0).optional(), out: z.number().min(0).optional(), duration: z.number().positive().optional(),
      snap: z.boolean().optional(), apply: z.boolean().optional(), ifRevision: z.string().max(80).optional(), actor: Actor,
    }).strict() })
  clipEdit(params) { return this.envelope("studio.clip.edit", s => s.clipEdit(params)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List a Studio Document's change history (who, what, when).", schema: z.object({ project: Project, limit: z.number().int().min(1).max(500).optional() }).strict() })
  projectHistory(params) { return this.envelope("studio.project.history", s => s.projectHistory(params)); }

  @rpcMethod({ paths: { file: "read", "license.source": "none" }, permission: "system-only", evidence: "result",
    description: "Import a media file (video, audio, image; from the home folder, a connected drive or /usr/share) into a document: copied by content hash, probed, registered with its license. It is a job (type import) with progress, listed by renderJobs and stopped by renderCancel, which leaves the document unchanged. A quick copy answers with the asset; a longer one, or background: true, answers {job}: follow it with renderStatus.",
    schema: z.object({ project: Project, file: z.string().min(1).max(2000), id: z.string().min(1).max(128).optional(), license: License,
      background: z.boolean().optional().describe("Answer {job} at once instead of waiting for the copy"), actor: Actor }).strict(),
  })
  assetsImport(params) { return this.envelope("studio.assets.import", s => s.assetsImport(params)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Explain where an asset came from: its generator, model, inputs and source assets, recursively.", schema: z.object({ project: Project, asset: z.string().min(1).max(128) }).strict() })
  assetsWhy(params) { return this.envelope("studio.assets.why", s => s.assetsWhy(params)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List Studio plugins (templates, effects, transitions, audio, exporters…).", schema: z.object({ kind: z.string().max(40).optional() }).strict().optional() })
  pluginsList(params) { return this.envelope("studio.plugins.list", s => s.pluginsList(params ?? {})); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Describe one plugin, including its parameters, defaults and limits.", schema: z.object({ id: z.string().min(1).max(100) }).strict() })
  pluginsDescribe(params) { return this.envelope("studio.plugins.describe", s => s.pluginsDescribe(params)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Check a document: validation errors, unsourced claims, and whether each format compiles (duration, layers, captions).", schema: z.object({ project: Project }).strict() })
  lint(params) { return this.envelope("studio.lint", s => s.lint(params)); }

  @rpcMethod({ destinations: { exporter: "none" }, permission: "system-only",
    description: "Queue an offline render of one format to MP4 (+ SRT captions). Returns a job; poll render.status or listen for studio:render. Scenes whose content is unchanged are reused from the scene cache (the result reports scenesRendered/scenesReused). draft renders 540p from cached proxies with a DRAFT label, to check timing fast; scene renders one timeline scene alone (with its transitions).",
    schema: z.object({ project: Project, format: z.string().max(64).optional(), exporter: z.record(z.unknown()).optional(), force: z.boolean().optional().describe("Re-encode everything, ignoring cached overlays, scenes and renders"),
      draft: z.boolean().optional().describe("Fast 540p draft from low-resolution proxies of the takes, watermarked DRAFT; same timeline and audio as the final"),
      scene: z.string().min(1).max(128).optional().describe("Render only this timeline scene (presentation.scenes id), with the transitions into and out of it"),
      play: z.boolean().optional().describe("Open and play the video in Media as soon as it is finished and its file is written (\"make a video and play it\"); nothing needs to watch the job. The finished job reports played"),
      qaOverride: z.object({ reason: z.string().min(8).max(500) }).strict().optional().describe("Render a final video although the QA gate fails: the reason is logged with the failing checks (renders/qa/overrides.jsonl). Only when a person decided so"),
      expectEngine: z.string().max(64).optional().describe("The committed Studio engine fingerprint; a final render refuses when this machine's differs"),
      quality: z.enum(["best", "standard", "small"]).optional().describe("best: larger and slower; standard (default); small: a smaller file, a little less sharp. exporter wins over it"),
      actor: Actor }).strict(),
  })
  renderStart(params) { return this.envelope("studio.render.start", s => s.renderStart(params)); }

  @rpcMethod({ destinations: { "expect.looks": "none", "expect.catalogue": "none", "expect.options": "none" }, permission: "system-only", risk: "local-write", evidence: "result",
    description: "Run the QA gate on a document format (engine spec §10.3): captions against heard speech, narration voiced, replies shown whole, highlights from the take's recorded targets, camera cap/continuity/framing, takes in the scene's look, engine version, black/frozen frames, sound (own music, clipping, loudness) and privacy OCR over the latest render. Returns a job (type qa; poll renderStatus); its result is the report {pass, summary, checks: [{id, status pass|note|warn|fail|skip|error, reason?, findings: [{severity, code?, message, at, clip, scene}]}], ai}. Judged by the project's rule set (presentation.qa.rules): everyday (default) stops a final render only for a broken file (missing or unreadable media, text outside the picture, badly clipped sound), warns of likely mistakes and notes the rest; film is strict in every check. ai runs the optional vision review (off by default; capped per run and per chapter, cached by input hash).",
    schema: z.object({ project: Project, format: z.string().max(64).optional(), render: z.string().max(300).optional().describe("Render key or file to measure (default the latest of the format)"),
      only: z.array(z.string().max(30)).max(12).optional(), skip: z.array(z.string().max(30)).max(12).optional(),
      expect: z.object({ engine: z.string().max(64).optional(), looks: z.record(z.unknown()).optional(), catalogue: z.record(z.unknown()).optional(),
        narration: z.array(z.object({ id: z.string().max(200), text: z.string().max(2000).optional(), scene: z.string().max(200).optional() }).passthrough()).max(500).optional(),
        capture: z.object({ width: z.number().int().optional(), height: z.number().int().optional(), fps: z.number().optional() }).strict().optional(),
        trims: z.array(z.object({ clip: z.string().max(200), kind: z.enum(["repeat"]), reason: z.string().max(500) }).strict()).max(100).optional(),
        options: z.record(z.unknown()).optional() }).strict().optional().describe("What the document should be: the committed engine fingerprint, the expected look per take ({byTake, default}), the look catalogue, the script's narration lines, rule overrides"),
      names: z.array(z.string().max(100)).max(10).optional().describe("Private names the privacy OCR looks for (never stored in the report)"),
      ai: z.boolean().optional().describe("Also run the AI review after the deterministic checks (costs a few cents at most; default the Studio setting, off)"),
      aiCaps: z.object({ perRunUsd: z.number().min(0).max(1).optional(), perChapterUsd: z.number().min(0).max(1).optional(), framesPerBeat: z.number().int().min(1).max(2).optional(), frameWidth: z.number().int().min(256).max(1024).optional() }).strict().optional(),
      actor: Actor }).strict(),
  })
  qaRun(params) { return this.envelope("studio.qa.run", s => s.qaStart(params)); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The latest QA gate report of a document format, and whether it is of the current revision (current: false means run the gate again).",
    schema: z.object({ project: Project, format: z.string().max(64).optional() }).strict(),
  })
  qaReport(params) { return this.envelope("studio.qa.report", s => s.qaReport(params)); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Sizes of a document's render caches (encoded scene parts, audio mixes, draft proxies, overlays) and of the shared scene cache; without project only the shared cache.",
    schema: z.object({ project: Project.optional() }).strict().optional(),
  })
  cacheStats(params) { return this.envelope("studio.cache.stats", s => s.cacheStats(params ?? {})); }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "StudioRpc.cacheStats",
    description: "Delete cached render work so it is made again on the next render: a document's scenes, audio, proxies and/or overlays (default all), and/or the shared scene cache. Finished renders are kept. Refused while a render of that document is queued or running.",
    schema: z.object({ project: Project.optional(), kinds: z.array(z.enum(["scenes", "audio", "proxies", "overlays"])).min(1).max(4).optional(), shared: z.boolean().optional().describe("Also empty the shared scene cache (intros, outros… reused across documents)"), actor: Actor }).strict(),
  })
  cacheClear(params) { return this.envelope("studio.cache.clear", s => s.cacheClear(params)); }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "StudioRpc.renderStatus",
    description: "Benchmark this machine's renderer: a fixed, generated 1080p slice of a film (camera moves with motion blur, captions, lower thirds, highlights, a light sweep, a ducked bed) rendered from scratch in a temporary folder, no document touched. Returns a job (type benchmark; poll renderStatus); its result is the render record with timings per phase (overlays, encode, audio, join), per part and per overlay, the encoder used, the machine and speed (film seconds per second). Two machines, or two runs, compare.",
    schema: z.object({ seconds: z.number().int().min(9).max(120).optional().describe("Slice length (default 30)"), overlays: z.boolean().optional().describe("Include the overlay pass (default true; WebKit on a private headless display)"),
      encoder: z.enum(["auto", "cpu", "vaapi", "nvenc", "qsv", "amf"]).optional().describe("Video encoder (default auto: the hardware encoder a test encode proves, else libx264)"), actor: Actor }).strict().optional(),
  })
  renderBenchmark(params) { return this.envelope("studio.render.benchmark", s => s.renderBenchmark(params ?? {})); }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "StudioRpc.renderStatus",
    description: "Check that a finished render (latest final by default) looks and sounds like the preview: frames of the render against the preview player seeked to the same times (WebKit on a private display, every scene's middle and evenly over the film), SSIM per frame at the preview's picture size, and the render's sound against the preview's mix (offset, loudness). Returns a job (type parity; poll renderStatus); its result is {status pass|fail|inconclusive, failures, frames: [{t, scene, ssim, psnr, sideBySide?}], audio, notes}, kept as renders/parity/<render>.json. Inconclusive on a machine whose WebKit paints no video (a VM).",
    schema: z.object({ project: Project, render: z.string().max(300).optional().describe("Render key or file (default the latest final render)"), samples: z.number().int().min(4).max(96).optional().describe("Frames compared (default 24)"), actor: Actor }).strict(),
  })
  parityCheck(params) { return this.envelope("studio.render.parity", s => s.parityCheck(params)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Status of a render job: phase, progress fraction, result or error. A done job's result.path is the written video; a render whose file is gone has no path (missing: true).", schema: z.object({ job: z.string().uuid().optional().describe("The job's id (renderStart's id)"), id: z.string().uuid().optional().describe("Same as job"), jobId: z.string().uuid().optional().describe("Same as job") }).strict().refine(p => p.job || p.id || p.jobId, { message: "job is required" }) })
  // id and jobId: renderStart answers {id}, and a sub-agent polling it wrote jobId twice (showcase s09d 2026-12-11)
  renderStatus(params) { return this.envelope("studio.render.status", s => s.renderStatusChecked({ job: params.job ?? params.id ?? params.jobId })); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Render jobs in this session, optionally for one project.", schema: z.object({ project: Project.optional() }).strict().optional() })
  renderJobs(params) { return this.envelope("studio.render.jobs", s => s.renderJobsChecked(params ?? {})); }

  @rpcMethod({ permission: "system-only", description: "Cancel a queued or running Studio job (render, import, music bed, ramp, checks). A cancelled import adds nothing to the document; a cancelled render keeps earlier renders.", schema: z.object({ job: z.string().uuid() }).strict() })
  renderCancel(params) { return this.envelope("studio.render.cancel", s => s.renderCancel(params)); }

  @rpcMethod({ paths: { folder: "write, own names" }, permission: "system-only", risk: "local-write", evidence: "result",
    description: "Save a copy of a finished render (key, default the newest) into a folder of the person's (default Videos), named after the video; never over another file (it gets a number). A job (type save): a quick copy answers {path}, a longer one or background: true answers {job}, stopped by renderCancel.",
    schema: z.object({ project: Project, key: z.string().min(1).max(64).optional(), folder: z.string().min(1).max(2000).optional(), background: z.boolean().optional(), actor: Actor }).strict() })
  renderSave(params) { return this.envelope("studio.render.save", s => s.renderSave(params)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "Finished renders of a document, newest first, with file paths and timings.", schema: z.object({ project: Project }).strict() })
  renderList(params) { return this.envelope("studio.render.list", s => s.renderList(params)); }

  @rpcMethod({ permission: "system-only",
    description: "Extract PNG frames at given times from a finished render (latest by default) for visual review.",
    schema: z.object({ project: Project, render: z.string().max(200).optional(), at: z.array(z.number().min(0)).min(1).max(48) }).strict(),
  })
  renderFrames(params) { return this.envelope("studio.render.frames", s => s.renderFrames(params)); }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "Review a finished render (latest by default): a timestamped contact-sheet PNG plus measured findings — black or frozen picture, silence, overlays on screen together, long stretches without narration — each naming the clip on screen.",
    schema: z.object({ project: Project, render: z.string().max(200).optional(), sheet: z.boolean().optional().describe("Write the contact sheet (default true)") }).strict(),
  })
  review(params) { return this.envelope("studio.review", s => s.review(params)); }

  @rpcMethod({ permission: "system-only",
    description: "Generate narration audio through the central AI service (tts) from text or a beat's narration, and add it as a derived asset.",
    schema: z.object({ project: Project, id: z.string().min(1).max(128).optional(), text: z.string().min(1).max(5000).optional(), beat: z.string().max(128).optional(), voice: z.string().max(100).optional(), style: z.string().min(1).max(300).optional(), provider: z.string().min(1).max(64).optional().describe("AI provider for this narration, e.g. 'gemini'; default: Studio settings, then the TTS route"), model: z.string().min(1).max(128).optional(), tighten: z.boolean().optional().describe("Trim silence and shorten pauses between phrases (default true); also times captions from the measured phrases"), maxPause: z.number().min(0.1).max(2).optional().describe("Longest pause kept between phrases, seconds (default 0.32)"), verify: z.boolean().optional().describe("Transcribe the result and compare it with the script (default true); a mismatch comes back in warnings"), caption: z.string().min(1).max(5000).optional().describe("Caption wording when it differs from the spoken words, e.g. a URL spoken as 'os dot appmage dot online'"), actor: Actor }).strict(),
  })
  generateNarration(params) { return this.envelope("studio.generate.narration", s => s.generateNarration(params)); }

  @rpcMethod({ permission: "system-only",
    description: "Generate music (bed, loop or song) through the central AI service (Lyria) and add it as a derived asset. Returns a job (poll renderStatus); the finished job's result is the asset. Paid per request (~$0.08 per song).",
    schema: z.object({ project: Project, id: z.string().min(1).max(128).optional(), prompt: z.string().min(1).max(4000),
      durationSeconds: z.number().min(1).max(600).optional(), instrumental: z.boolean().optional(), lyrics: z.string().max(8000).optional(),
      structure: z.string().max(2000).optional(), format: z.enum(["mp3", "wav"]).optional(), provider: z.string().min(1).max(64).optional(),
      model: z.string().min(1).max(128).optional(), trim: z.boolean().optional(), actor: Actor }).strict(),
  })
  generateMusic(params) { return this.envelope("studio.generate.music", s => s.generateStart({ ...params, kind: "music" })); }

  @rpcMethod({ permission: "system-only",
    description: "Generate a sound effect through the central AI service (Lyria clip model), trimmed to the sound, and add it as a derived asset. Returns a job (poll renderStatus). Paid per request (~$0.04).",
    schema: z.object({ project: Project, id: z.string().min(1).max(128).optional(), prompt: z.string().min(1).max(2000),
      durationSeconds: z.number().min(0.1).max(30).optional(), format: z.enum(["mp3", "wav"]).optional(), provider: z.string().min(1).max(64).optional(),
      model: z.string().min(1).max(128).optional(), trim: z.boolean().optional(), actor: Actor }).strict(),
  })
  generateSoundEffect(params) { return this.envelope("studio.generate.sfx", s => s.generateStart({ ...params, kind: "sfx" })); }

  // Outward: recording the screen is not a change to the video; it is approved each time.
  @rpcMethod({ permission: "system-only", risk: "outward",
    description: "Start recording a take into a Studio Document: the screen (default), one output, a window or the webcam (camera), with microphone (voice) or desktop sound, or sound only (video none), with an event log (pointer, clicks, scroll, keys as names only, windows, director marks) on the video clock. One take at a time.",
    schema: z.object({ project: Project, id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(), label: z.string().max(200).optional(),
      video: z.string().min(1).max(300).optional().describe("Source spec from DesktopWindowRpc.listCaptureSources: screen, screen:<output>, window:<id>, camera:<dev> (webcam), or none for sound only"),
      audio: z.array(z.string().min(1).max(300)).max(4).optional().describe("Audio specs: mic, mic:<source>, desktop"),
      cursor: z.enum(["embedded", "hidden", "metadata"]).optional(), fps: z.number().int().min(1).max(120).optional(),
      maxSeconds: z.number().int().min(1).max(7200).optional(), actor: Actor,
      replace: z.boolean().optional().describe("Reshoot: replace the existing take asset of this id (clips using it get the new recording)"),
      pipeline: z.enum(["auto", "gpu", "memory"]).optional().describe("Frame path: gpu (dma-buf to the encoder), memory (copied through system memory), auto") }).strict(),
  })
  captureStart(params) { return this.envelope("studio.capture.start", s => s.captureStart(params)); }

  @rpcMethod({ destinations: { data: "none" }, permission: "system-only",
    description: "Add a director mark to the running take at this moment: scene, beat, caption, zoom-hint, note, sync, say (a line spoken to the OS, data.text), spark (a line Spark says as itself, data.text; captioned the same way), reply (the Assistant's spoken answer: data.text, and where it starts: data.mark, the label of a mark at its start, else this moment; captioned from where it is heard) or cursor (a scripted click/type target: data.rect and data.viewport of the surface, or data.screen), with a label.",
    schema: z.object({ kind: z.enum(["scene", "beat", "caption", "zoom-hint", "note", "sync", "say", "spark", "reply", "cursor", "attempt", "retry"]).optional(), label: z.string().max(500).optional(), data: z.record(z.unknown()).optional() }).strict(),
  })
  captureMark(params) { return this.envelope("studio.capture.mark", s => s.captureMark(params)); }

  @rpcMethod({ permission: "system-only", risk: "read", description: "State of the current or last capture take (recording, finalizing, done, idle) with elapsed time and event counts.", schema: z.object({}).optional() })
  captureStatus() { return this.envelope("studio.capture.status", s => s.captureStatus()); }

  @rpcMethod({ permission: "system-only", description: "Stop the running take and return a job at once (poll renderStatus with its id, or listen for studio:render): the job rewrites the take compact (index at the front) and at its requested constant frame rate (take.json video.finalize; a rewrite that does not verify keeps the original and warns), verifies the video and adds it to its document as a video asset (named after the take) with its event log. The finished job's result is {take, asset}; take.quality.ok false means a black take, or a video that stopped short of the take (quality.short). A stop while one is finishing returns the same job.", schema: z.object({}).optional() })
  captureStop() { return this.envelope("studio.capture.stop", s => s.captureStop()); }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "Read a take's event log with each event's time on the video in seconds (v), optionally filtered by type (pointer, button, scroll, key, window, windows, director, sync).",
    schema: z.object({ project: Project, asset: z.string().min(1).max(128), types: z.array(z.enum(["pointer", "button", "scroll", "key", "window", "windows", "director", "sync"])).max(8).optional(), limit: z.number().int().min(1).max(50000).optional() }).strict(),
  })
  captureEvents(params) { return this.envelope("studio.capture.events", s => s.captureEvents(params)); }

  @rpcMethod({ permission: "system-only",
    description: "Index the takes in a document that lack an index: director marks on the video clock (so clips can cut at a mark with in/out {mark, offset}), heard times of spoken lines and the recorded output geometry. Takes already indexed are kept; asset indexes one take, all re-indexes every take.",
    schema: z.object({ project: Project, actor: Actor, asset: z.string().min(1).max(128).optional(), all: z.boolean().optional() }).strict(),
  })
  captureIndex(params) { return this.envelope("studio.capture.index", s => s.captureIndex(params)); }

  @rpcMethod({ risk: "local-write", check: "StudioRpc.projectState", permission: "system-only",
    description: "Propose camera keys for a clip of a capture take from what it recorded: follow a window (match its title or app id; default the focused one), optionally only part of it (within, fractions of the window), re-framing when it moves or maximizes; zoom-hint marks with data.rect take over while they hold. Returns keys plus each shot's reason; apply writes them (to a format override with format).",
    schema: z.object({ project: Project, clip: z.string().min(1).max(128), match: z.string().min(1).max(200).optional(),
      within: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), width: z.number().min(0.01).max(1), height: z.number().min(0.01).max(1) }).strict().optional(),
      fit: z.enum(["contain", "cover"]).optional().describe("contain: show all of the target; cover: fill the frame with it, cropping its longer side within maxCrop"),
      maxCrop: z.number().min(0).max(0.5).optional().describe("Most of the target that may be cut off per side (default 0.04); raise only for a deliberate close-up"),
      padding: z.number().min(0).max(0.3).optional(), maxZoom: z.number().min(1).max(8).optional(), establish: z.number().min(0).max(5).optional().describe("Start wide and push in over this many seconds"),
      transition: z.number().min(0.1).max(3).optional(), format: z.string().min(1).max(64).optional(), apply: z.boolean().optional(), actor: Actor }).strict(),
  })
  cameraPlan(params) { return this.envelope("studio.camera.plan", s => s.cameraPlan(params)); }

  @rpcMethod({ destinations: { "marks[].data": "none", "marks[].source": "none" }, permission: "system-only", check: "StudioRpc.projectState",
    description: "Synthetic cursor for a clip of a capture take: a smooth, spring-eased cursor drawn from the take's pointer and click log (or, for shot-list takes, from the cursor marks of each UI click/type), at a chosen size, with click ripples and motion blur, through the clip's camera. Proposes (mode, clicks, problems); apply adds composition asset and clip '<clip>-cursor' on the 'cursor' track; remove takes it out. Record takes with the cursor hidden (shot lists do) so only the smooth cursor shows.",
    schema: z.object({ project: Project, clip: z.string().min(1).max(128),
      style: z.object({ size: z.number().min(0.5).max(4).optional().describe("Multiple of the native cursor size (default 1.6)"),
        theme: z.enum(["dark", "light"]).optional(), ripple: z.boolean().optional().describe("Ripple on clicks (default true)"),
        hideWhileTyping: z.boolean().optional(), scaleWithZoom: z.boolean().optional().describe("Grow with the camera zoom like part of the screen (default true)"),
        samples: z.number().int().min(1).max(16).optional().describe("Motion-blur samples per frame (1 = none; default from the clip's motion-blur effect, else 8)"),
        shutter: z.number().min(0.1).max(1).optional() }).strict().optional(),
      smoothing: z.number().min(2).max(60).optional().describe("Spring stiffness for real pointer paths (default 14; lower is smoother)"),
      travel: z.number().min(0.15).max(2).optional().describe("Seconds a scripted glide takes to reach its click (default 0.65)"),
      marks: z.array(z.object({ v: z.number().min(0).describe("Take video seconds of the click"), label: z.string().max(200).optional(),
        data: z.record(z.unknown()).describe("As a take's cursor mark: {action, surface, rect, viewport} or {action, screen: {x, y}} in logical pixels"),
        source: z.record(z.unknown()).optional().describe("Where the mark comes from (what measured it)") }).strict()).max(200).optional()
        .describe("Cursor marks the take did not log (a press made without a mark), joined to its own; kept in the clip's params"),
      only: z.string().max(300).optional().describe("Pattern over mark labels: only matching marks click, the others are waypoints; kept"),
      show: z.enum(["always", "clicks"]).optional().describe("clicks: the cursor is drawn only around its clicks (fades in before the glide, out after); kept"),
      apply: z.boolean().optional(), remove: z.boolean().optional(), actor: Actor }).strict(),
  })
  cursorTrack(params) { return this.envelope("studio.cursor.track", s => s.cursorTrack(params)); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.projectState",
    description: "Click and typing auto-zoom for a clip of a capture take: camera keys that ease in on each click or typing burst, hold while the action goes on, pan to the next one when it is close, and ease out (zoom at most maxZoom). Returns keys and segments; apply writes the keys to the clip (editable like any camera keys), keeps the settings in the clip's params, adds the motion-blur effect (motionBlur false removes it) and redraws the clip's synthetic cursor. off: clip-time ranges that stay wide (turn a segment off).",
    schema: z.object({ project: Project, clip: z.string().min(1).max(128),
      zoom: z.number().min(1.1).max(3).optional().describe("Zoom for a single click (default 1.6)"), maxZoom: z.number().min(1.1).max(3).optional().describe("Zoom limit (default 1.8)"),
      off: z.array(z.object({ from: z.number().min(0), to: z.number().min(0) }).strict()).max(100).optional().describe("Clip-time ranges with no zoom; replaces the saved list ([] clears it)"),
      linger: z.number().min(0).max(5).optional().describe("Seconds a shot holds after its last action (default 1.2)"),
      transition: z.number().min(0.4).max(3).optional().describe("Shortest move time (default 0.9)"),
      motionBlur: z.union([z.boolean(), z.object({ samples: z.number().int().min(2).max(16).optional(), shutter: z.number().min(0.1).max(1).optional() }).strict()]).optional(),
      apply: z.boolean().optional(), actor: Actor }).strict(),
  })
  autoZoom(params) { return this.envelope("studio.camera.autozoom", s => s.autoZoom(params)); }

  @rpcMethod({ destinations: { stage: "fetch" }, permission: "system-only", check: "StudioRpc.projectState",
    description: "Stage a video or image clip: the recording as a window with rounded corners and a soft shadow on a backdrop (mesh glows, gradient, its own blur, an image asset or a solid colour), optionally in a laptop, phone or TV frame, with a resting 3D tilt and a motion preset (drift, tilt-in, hero, float, push-in) or explicit keys (tiltX, tiltY, rotate, scale, x, y over time). The clip's camera still zooms inside the screen. stage is merged over the clip's current stage; proposes the validated stage and its geometry per format; apply writes clip.stage; remove takes it off.",
    schema: z.object({ project: Project, clip: z.string().min(1).max(128), stage: z.record(z.any()).optional().describe("Partial stage (see engine/StageSchema.js): backdrop {kind, palette, colors, image, blur, angle, drift, vignette}, padding, device, deviceColor, notch, radius, shadow, tilt {x,y,z}, motion, perspective, keys"),
      apply: z.boolean().optional(), remove: z.boolean().optional(), actor: Actor }).strict(),
  })
  stage(params) { return this.envelope("studio.stage", s => s.stage(params)); }

  // ── presentation layer: brand kit, caption styles, transitions, speed ramps ──
  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The brand kits (colours, fonts, logo, tagline; AppMageOS tokens come from the OS theme), the brand templates (brand-title, brand-chapter, brand-lower-third, brand-end-card, speed-badge) and the caption styles. A document picks a kit with document.style.brandKit and overrides tokens with document.style.brand.",
    schema: z.object({}).optional() })
  brandKits() { return this.envelope("studio.brand.kits", s => s.brandKits()); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Preview burned-in caption cues for a caption style (clean, karaoke, bold, minimal) in one format without changing the document: each cue's start, end and text, plus a report (shortest cue, flicker gaps, cues too fast to read).",
    schema: z.object({ project: Project, style: z.enum(["clean", "karaoke", "bold", "minimal"]).optional(), from: z.enum(["narration", "takes", "all"]).optional(), format: z.string().min(1).max(64).optional() }).strict() })
  captionsPreview(params) { return this.envelope("studio.captions.preview", s => s.captionsPreview(params)); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.captionsPreview", risk: "local-write",
    description: "Choose the caption style for a document (clean lower third, karaoke highlight, bold social, minimal): word-timed cues from the narration (or the takes' spoken lines), re-cut for phone reading in each format, inside the safe area. Optional position (bottom or upper-third) for every format. Returns the new cues and their report.",
    schema: z.object({ project: Project, style: z.enum(["clean", "karaoke", "bold", "minimal"]), from: z.enum(["narration", "takes", "all"]).optional(),
      position: z.enum(["bottom", "upper-third"]).optional(), ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  captionsStyle(params) { return this.envelope("studio.captions.style", s => s.captionsStyle(params)); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Track regions of a document: from here to there, one track kind (music, narration, sfx, captions, highlights, spark, cursor, overlays, video) or one track is off or set differently (music level/duck/fade/asset, narration and sfx level, caption plate/position, highlight style, Spark position). Returns the regions, what each kind can set, and their seconds on each format's compiled timeline.",
    schema: z.object({ project: Project }).strict() })
  regionList(params) { return this.envelope("studio.region.list", s => s.regionList(params)); }

  @rpcMethod({ destinations: { region: "fetch" }, permission: "system-only", check: "StudioRpc.regionList", risk: "local-write",
    description: "Add a track region: {id, kind or track, from, to, off or set}. from/to are {at: seconds}, {scene: id} (its start; as to, its end) or {clip: id, edge?, offset?}. Off hides a visual track or silences a sound track there; set overrides the kind's parameters (regionList lists them). Returns the regions resolved per format.",
    schema: z.object({ project: Project, region: z.record(z.unknown()), ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  regionAdd(params) { return this.envelope("studio.region.add", s => s.regionAdd(params)); }

  @rpcMethod({ destinations: { change: "fetch" }, permission: "system-only", check: "StudioRpc.regionList", risk: "local-write",
    description: "Change a track region: the fields given (kind, track, from, to, off, set, note) replace its own; set is replaced whole; off: false turns it back on.",
    schema: z.object({ project: Project, id: z.string().min(1).max(128), change: z.record(z.unknown()), ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  regionChange(params) { return this.envelope("studio.region.change", s => s.regionChange(params)); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.regionList", risk: "local-write",
    description: "Remove a track region; the track's own settings apply there again.",
    schema: z.object({ project: Project, id: z.string().min(1).max(128), ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  regionRemove(params) { return this.envelope("studio.region.remove", s => s.regionRemove(params)); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.regionList", risk: "local-write",
    description: "Rewrite a document's older per-scene music settings (scenes[].music: mute, duck, {db, fade}) as music regions. The sound is unchanged; documents that are not migrated still compile the same.",
    schema: z.object({ project: Project, ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  regionMigrate(params) { return this.envelope("studio.region.migrate", s => s.regionMigrate(params)); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.captionsPreview", risk: "local-write",
    description: "The captions switch of a document: where cues come from (narration, takes, all, or none for no captions) and whether they are burned into the picture. Every render also writes them as SRT and WebVTT files beside the video. For ranges without captions or with another plate, use a captions region.",
    schema: z.object({ project: Project, from: z.enum(["narration", "takes", "all", "none"]).optional(), burnIn: z.boolean().optional(), ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  captionsSet(params) { return this.envelope("studio.captions.set", s => s.captionsSet(params)); }

  @rpcMethod({ destinations: { params: "none" }, permission: "system-only", check: "StudioRpc.projectState", risk: "local-write",
    description: "Put a transition on the join into a video clip from the clip before it on its track: crossfade, push, slide, zoom-through or match-cut (plugin 'none' removes it), with its parameters (duration, direction, ease, zoom, from/to points). Clips that meet at a cut transition around the cut using the media beyond their in/out points; neither clip is re-encoded, only the span. Returns where it runs in each format.",
    schema: z.object({ project: Project, clip: z.string().min(1).max(128), plugin: z.string().min(1).max(64), params: z.record(z.unknown()).optional(),
      ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  transitionSet(params) { return this.envelope("studio.transition.set", s => s.transitionSet(params)); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.projectState", risk: "local-write", evidence: "result",
    description: "Speed up dull stretches of a video asset (typing, waiting) with eased speed ramps: each ramp {from, to, rate, ease} in source seconds or take marks ({mark, offset}). Writes a ramped copy as a derived asset (marks moved, ramp marks added); audio over the ramps muted, ducked or kept (time-stretched). With clip, switches that clip to it (in/out moved) and with badge places a speed badge over each ramp.",
    schema: z.object({ project: Project, asset: z.string().min(1).max(128), id: z.string().min(1).max(128).optional(),
      ramps: z.array(z.object({
        from: z.union([z.number().min(0), z.object({ mark: z.string().min(1).max(200), offset: z.number().optional() }).strict()]),
        to: z.union([z.number().min(0), z.object({ mark: z.string().min(1).max(200), offset: z.number().optional() }).strict()]),
        rate: z.number().min(1.1).max(20).optional().describe("Top speed (default 4)"), ease: z.number().min(0).max(5).optional().describe("Seconds to reach and leave the top speed (default 0.6)"),
      }).strict()).min(1).max(50),
      audio: z.enum(["mute", "duck", "keep"]).optional(), clip: z.string().min(1).max(128).optional(), badge: z.boolean().optional(),
      background: z.boolean().optional().describe("Return the job at once; follow it with renderStatus (a ramp encode can outlast the request deadline)"), actor: Actor }).strict() })
  speedRamp(params) { return this.envelope("studio.speed.ramp", s => s.speedRamp(params)); }

  // ── sound design (StudioSound): licence-clean library, music bed, sound effects, voice chain, listen-check ──
  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Studio's licence-clean sounds: built-in UI effects (click-soft, click-tap, pop-soft, whoosh-soft) and ambient music beds (calm-pad, soft-pulse) synthesised on the machine (CC0-1.0, recipes in the manifest), plus the person's own library (<library>/sound-library/manifest.json; only CC0-1.0, CC-BY-4.0 with attribution, own-recording or generated) and the entries rejected for an unclear licence.",
    schema: z.object({}).optional() })
  soundLibrary() { return this.envelope("studio.sound.library", s => s.soundLibrary()); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.projectState", risk: "local-write", evidence: "result",
    description: "Put a music bed on the music track: a library sound (synthesised or the local library, imported with its licence; outside tracks are de-clicked and limited) or a clean-licensed audio asset already in the document, looped, levelled to `level` LUFS (default -24) and given the bed processor: ducked under narration by a smooth envelope from where the lines are, swelling (or breathing) at chapter cards, faded in and out; `in` starts it part-way into the music. Without apply only measures and proposes.",
    schema: z.object({ project: Project, sound: z.string().min(1).max(64).optional().describe("Library id, e.g. calm-pad"), asset: z.string().min(1).max(128).optional().describe("Audio asset already in the document (licence must be clean)"),
      clip: z.string().min(1).max(128).optional().describe("Clip id (default music-bed); an existing clip of this id is replaced"), track: z.string().min(1).max(64).optional(),
      at: z.number().min(0).optional(), with: z.string().min(1).max(128).optional().describe("Start with this clip"), until: z.string().min(1).max(128).optional().describe("End when this clip ends (a chapter's bed)"),
      in: z.number().min(0).max(36000).optional().describe("Start this many seconds into the music (a looped bed wraps to the file's start): lay a chosen section of a score under part of the film"),
      level: z.number().min(-40).max(-10).optional().describe("Bed loudness before ducking, LUFS (default -24)"),
      bed: z.object({ duckDb: z.number().min(0).max(40).optional(), attack: z.number().min(0.05).max(3).optional(), release: z.number().min(0.1).max(6).optional(), hold: z.number().min(0).max(6).optional(),
        sections: z.enum(["swell", "breath", "none"]).optional(), swellDb: z.number().min(0).max(12).optional(), swellIn: z.number().min(0.2).max(4).optional(), swellOut: z.number().min(0.2).max(6).optional(),
        breathDb: z.number().min(0).max(40).optional(), breathLength: z.number().min(0.3).max(4).optional(), fadeIn: z.number().min(0).max(10).optional(), fadeOut: z.number().min(0).max(15).optional() }).strict().optional(),
      apply: z.boolean().optional(), ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  soundMusic(params) { return this.envelope("studio.sound.music", s => s.soundMusic(params)); }

  @rpcMethod({ destinations: { sounds: "fetch" }, permission: "system-only", check: "StudioRpc.projectState", risk: "local-write",
    description: "Sound effects placed from what happens on screen: a click for every button press in the take event logs (or the shot list's click/type cursor marks), a whoosh peaking on every transition's cut and a pop on every chapter card and graphic, at tasteful levels, anchored to their clips so they follow edits. Replaces the whole sfx-auto track (safe to re-run after an edit). Without apply only proposes.",
    schema: z.object({ project: Project, clicks: z.boolean().optional(), transitions: z.boolean().optional(), cards: z.boolean().optional(),
      clips: z.array(z.string().min(1).max(128)).max(200).optional().describe("Only these take clips get clicks (default all)"),
      sounds: z.object(Object.fromEntries(["click", "transition", "card"].map(k => [k, z.object({ sound: z.string().min(1).max(64).optional(), volume: z.number().min(0).max(2).optional(), minGap: z.number().min(0).max(5).optional(), peak: z.number().min(0).max(3).optional() }).strict().optional()]))).strict().optional(),
      apply: z.boolean().optional(), ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  soundSfx(params) { return this.envelope("studio.sound.sfx", s => s.soundSfx(params)); }

  @rpcMethod({ permission: "system-only", check: "StudioRpc.projectState", risk: "local-write",
    description: "Clean narration: measure every narration/dialogue clip's source (EBU R128 loudness, true peak, clipped runs) and give it the voice processor: a gain matching it to `target` LUFS (default -18, held so no line peaks over -1 dBTP), 80 Hz high-pass, presence, de-esser and gentle compression. Reports lines whose recording clipped. Without apply only measures.",
    schema: z.object({ project: Project, target: z.number().min(-30).max(-12).optional(),
      voice: z.object({ highpass: z.number().min(0).max(300).optional(), deess: z.number().min(0).max(1).optional(), presenceDb: z.number().min(-6).max(6).optional(), compress: z.boolean().optional() }).strict().optional(),
      apply: z.boolean().optional(), ifRevision: z.string().max(80).optional(), actor: Actor }).strict() })
  soundVoice(params) { return this.envelope("studio.sound.voice", s => s.soundVoice(params)); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Listen-check a finished render (latest by default) by measurement: integrated loudness and true peak against the exporter's targets (-14 LUFS / -1 dBTP), clipped samples and clicking frames in the mix, how many dB the music bed goes down under speech (the music stem rendered alone), and a waveform plot (mix above, bed below) beside the render. ok is false with warnings to fix.",
    schema: z.object({ project: Project, render: z.string().max(200).optional(), plot: z.boolean().optional() }).strict() })
  soundCheck(params) { return this.envelope("studio.sound.check", s => s.soundCheck(params)); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The compiled plan a live preview plays, from the same compile and OfflineRenderer.prepare() the render runs (identical plan, overlay pages and keys), without rendering anything: planKey, audioKey, the plan, its overlays, the media with whether each take's proxy is ready, whether the render's master mix is cached, and what the preview only approximates (fidelity). A document that does not compile answers ok false with problems naming the clips. scenes or from/to narrow it to a range.",
    schema: z.object({ project: Project, format: z.string().max(64).optional(), tier: z.enum(["final", "draft"]).optional().describe("final: the document's format; draft: the 540p draft plan, to compare with a draft render"),
      scenes: z.array(z.string().min(1).max(128)).max(200).optional().describe("Timeline scene ids (presentation.scenes) the preview covers"),
      from: z.number().min(0).max(36000).optional(), to: z.number().min(0).max(36000).optional() }).strict() })
  previewPlan(params) { return this.envelope("studio.preview.plan", s => s.previewPlan(params)); }

  @rpcMethod({ permission: "system-only", risk: "local-write", evidence: "result",
    description: "Prepare a live preview: a job (poll renderStatus, or studio:render events with type preview) that writes the preview bundle under the document's renders/preview/: the plan, overlay pages, the takes' draft proxies (made when missing), the images the pages use, the render's master mix (made with the audio pass alone when missing, unless exactMix is false) and the player. No video is rendered. The finished job gives the bundle folder and, in this session, its scoped URL (/api/studio/preview/<grant>/index.html) for the Studio window; `just studio-preview` serves the same bundle on the workstation.",
    schema: z.object({ project: Project, format: z.string().max(64).optional(), tier: z.enum(["final", "draft"]).optional(),
      scenes: z.array(z.string().min(1).max(128)).max(200).optional().describe("Timeline scene ids the preview covers (default the whole timeline)"),
      from: z.number().min(0).max(36000).optional(), to: z.number().min(0).max(36000).optional(),
      exactMix: z.boolean().optional().describe("Make the render's master mix when it is not cached (default true); false plays an approximate mix"),
      actor: Actor }).strict() })
  previewPrepare(params) { return this.envelope("studio.preview.prepare", s => s.previewPrepare(params)); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Open the live preview of a document: Studio compiles its plan on demand from the live document and serves it, with the takes' proxies and the overlay pages, at a link in this session (/api/studio/preview/<link>/index.html). No bundle and no render: an edit is in the next plan the page fetches (it checks every few seconds). Answers the link's URL, the plan's revision and key, how long the compile took, what is still being made (proxies, take sound; shown as Loading… meanwhile), and the error of a newer revision that did not compile (the link keeps the last good plan).",
    schema: z.object({ project: Project, format: z.string().max(64).optional(), tier: z.enum(["final", "draft"]).optional() }).strict() })
  previewLive(params) { return this.envelope("studio.preview.live", s => s.previewLive(params)); }

  @rpcMethod({ permission: "system-only", risk: "outward", localWhen: { lan: "not on" }, evidence: "result",
    description: "Share a document's live preview as a link: a new random token scoped to this one document, read-only (it plays the preview, nothing else), expiring after `days` (default 7, at most 30) and revocable (previewRevoke). url plays it in this session's own windows (a Browser tab does not open it); to watch it in a browser, share it with lan: it is then also served on this machine's LAN address (lanUrl) for another computer on the same network, by a listener that serves preview files of live links only and stops when no LAN link is left. The token is shown once.",
    schema: z.object({ project: Project, format: z.string().max(64).optional(), tier: z.enum(["final", "draft"]).optional(),
      days: z.number().min(0.05).max(30).optional(), lan: z.boolean().optional().describe("Also serve it on the LAN (off by default)"),
      label: z.string().max(120).optional().describe("Who or what the link is for"),
      quality: z.enum(["540p", "1080p"]).optional().describe("The picture the link starts with: 540p proxies (default, fast) or 1080p proxies (for judging sharpness; made on first request). The page can switch."), actor: Actor }).strict() })
  previewShare(params) { return this.envelope("studio.preview.share", s => s.previewShare(params)); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The shared preview links (without their tokens): document, format, LAN or not, made, expires, revoked, active; and where the LAN listener is (null when off).",
    schema: z.object({ project: Project.optional() }).strict() })
  previewLinks(params) { return this.envelope("studio.preview.links", s => s.previewLinks(params)); }

  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true, evidence: "result",
    description: "Revoke a shared preview link by its id (previewLinks): its token stops working at once, in this session and on the LAN.",
    schema: z.object({ id: z.string().regex(/^[0-9a-f]{12}$/), actor: Actor }).strict() })
  previewRevoke(params) { return this.envelope("studio.preview.revoke", s => s.previewRevoke(params)); }

  @rpcMethod({ permission: "system-only", risk: "outward", evidence: "result",
    description: "The preview LAN setting (off by default): on serves every live shared link on this machine's LAN address, not only links made with lan; port is the listener's port (default 47900). Off keeps only links made with lan.",
    schema: z.object({ on: z.boolean().optional(), port: z.number().int().min(1024).max(65535).optional(), actor: Actor }).strict() })
  previewLanSet(params) { return this.envelope("studio.preview.lan", s => s.previewLanSet(params)); }
}
