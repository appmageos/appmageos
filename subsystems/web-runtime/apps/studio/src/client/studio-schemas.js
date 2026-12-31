// Command input schemas for OsStudioApp. Pure data so tests can check them
// against the keywords ApplicationContract supports.
export const empty = { type: "object", additionalProperties: false };

// The tab scope (UI spec §1): every command and state about a project names its tab by tab id or project id;
// without it, the active tab.
export const tab = { type: "string", maxLength: 1000 };
export const tabScope = { type: "object", properties: { tab }, additionalProperties: false };
export const modeSchema = {
  type: "object",
  properties: { mode: { type: "string", enum: ["edit", "media", "export"] }, tab },
  required: ["mode"],
  additionalProperties: false,
};
export const projectSchema = {
  type: "object",
  properties: { project: { type: "string", maxLength: 1000 } },
  required: ["project"],
  additionalProperties: false,
};
const project = { type: "string", maxLength: 1000 };
const title = { type: "string", maxLength: 300 };
export const deleteSchema = { type: "object", properties: { project, revision: { type: "string", maxLength: 128 } }, required: ["project", "revision"], additionalProperties: false };
export const renameSchema = { type: "object", properties: { project, title }, required: ["project", "title"], additionalProperties: false };
export const duplicateSchema = { type: "object", properties: { project, title }, required: ["project"], additionalProperties: false };
export const renderSchema = {
  type: "object",
  properties: { tab,
    format: { type: "string", maxLength: 64 },
    draft: { type: "boolean" },
    scene: { type: "string", maxLength: 128 },
    quality: { type: "string", enum: ["best", "standard", "small"] },
  },
  additionalProperties: false,
};
// The person's own files into a video; a job of a video, by id.
const soundRole = { type: "string", enum: ["narration", "dialogue", "music", "sfx", "ambient"] };
export const mediaAddSchema = {
  type: "object",
  properties: { tab, files: { type: "array", items: { type: "string", maxLength: 2000 }, maxItems: 100 }, place: { type: "boolean" }, role: soundRole },
  required: ["files"],
  additionalProperties: false,
};
export const jobSchema = {
  type: "object",
  properties: { tab, job: { type: "string", maxLength: 64 } },
  required: ["job"],
  additionalProperties: false,
};
// A copy of a finished render (key, default the newest) in a folder of the person's.
export const renderSaveSchema = {
  type: "object",
  properties: { tab, key: { type: "string", maxLength: 64 }, folder: { type: "string", maxLength: 2000 } },
  additionalProperties: false,
};
// A final render the checks refused (job), made as it is.
export const renderAnywaySchema = {
  type: "object",
  properties: { tab, job: { type: "string", maxLength: 64 }, reason: { type: "string", maxLength: 400 } },
  required: ["job"],
  additionalProperties: false,
};
export const cacheClearSchema = {
  type: "object",
  properties: { tab,
    kinds: { type: "array", items: { type: "string", enum: ["scenes", "audio", "proxies", "overlays"] }, maxItems: 4 },
    shared: { type: "boolean" },
  },
  additionalProperties: false,
};
export const playSchema = {
  type: "object",
  properties: { tab, key: { type: "string", maxLength: 64 } },
  required: ["key"],
  additionalProperties: false,
};
// A finished render, by key; without key the newest.
export const renderPickSchema = {
  type: "object",
  properties: { tab, key: { type: "string", maxLength: 64 } },
  additionalProperties: false,
};
// Switch the preview to another of the document's formats (wide, vertical, …).
export const previewFormatSchema = {
  type: "object",
  properties: { tab, format: { type: "string", maxLength: 64 } },
  required: ["format"],
  additionalProperties: false,
};
// A new document (UI spec §2.1 New video): a title, and one frame shape.
export const projectCreateSchema = {
  type: "object",
  properties: {
    title: { type: "string", maxLength: 300 },
    id: { type: "string", maxLength: 64 },
    format: { type: "string", enum: ["wide", "vertical", "square"] },
  },
  required: ["title"],
  additionalProperties: false,
};

// ── live preview (Studio UI spec §4.2) ──
const sceneIds = { type: "array", items: { type: "string", maxLength: 128 }, maxItems: 200 };
export const previewOpenSchema = {
  type: "object",
  properties: { tab,
    scenes: sceneIds,
    from: { type: "number", minimum: 0, maximum: 36000 },
    to: { type: "number", minimum: 0, maximum: 36000 },
    format: { type: "string", maxLength: 64 },
    draft: { type: "boolean" },
    project: { type: "string", maxLength: 1000 }, // open this document first (as studio.project.select does)
    play: { type: "boolean" },                   // start playing once loaded (as studio.preview.play does)
  },
  additionalProperties: false,
};
export const previewSeekSchema = {
  type: "object",
  properties: { tab,
    t: { type: "number", minimum: 0, maximum: 36000 },
    scene: { type: "string", maxLength: 128 },
    clip: { type: "string", maxLength: 200 },
    offset: { type: "number", minimum: -3600, maximum: 3600 },
  },
  additionalProperties: false,
};
export const previewStepSchema = {
  type: "object",
  properties: { tab, frames: { type: "number", minimum: -600, maximum: 600 } },
  required: ["frames"],
  additionalProperties: false,
};
export const previewRateSchema = {
  type: "object",
  properties: { tab, rate: { type: "number", minimum: 0.25, maximum: 2 } },
  required: ["rate"],
  additionalProperties: false,
};
export const previewRangeSchema = {
  type: "object",
  properties: { tab,
    scene: { type: "string", maxLength: 128 },
    from: { type: "number", minimum: 0, maximum: 36000 },
    to: { type: "number", minimum: 0, maximum: 36000 },
    loop: { type: "boolean" },
  },
  additionalProperties: false,
};
export const previewOnSchema = {
  type: "object",
  properties: { tab, on: { type: "boolean" } },
  required: ["on"],
  additionalProperties: false,
};
export const previewShareSchema = {
  type: "object",
  properties: { tab, lan: { type: "boolean" }, days: { type: "number", minimum: 0.05, maximum: 30 }, label: { type: "string", maxLength: 120 } },
  additionalProperties: false,
};

export const previewRevokeSchema = {
  type: "object",
  properties: { tab, id: { type: "string", maxLength: 12 } },
  required: ["id"],
  additionalProperties: false,
};

export const previewQualitySchema = {
  type: "object",
  properties: { tab, quality: { type: "string", enum: ["540p", "1080p"] } },
  required: ["quality"],
  additionalProperties: false,
};

export const previewAudioSchema = {
  type: "object",
  properties: { tab, mode: { type: "string", enum: ["live", "exact"] } },
  required: ["mode"],
  additionalProperties: false,
};

// The viewer's layer toggles (PreviewEngine.setLayers): each kind on or off, live; the document is not touched.
const layer = { type: "boolean" };
export const previewLayersSchema = {
  type: "object",
  properties: { tab, captions: layer, music: layer, voice: layer, sfx: layer, highlights: layer, spark: layer },
  additionalProperties: false,
};

export const previewGuidesSchema = {
  type: "object",
  properties: { tab, redactions: { type: "boolean" } },
  additionalProperties: false,
};
export const previewFrameSchema = {
  type: "object",
  properties: { tab, t: { type: "number", minimum: 0, maximum: 36000 } },
  additionalProperties: false,
};
export const previewControlsSchema = {
  type: "object",
  properties: { tab, autoHide: { type: "boolean" }, visible: { type: "boolean" }, scenes: { type: "boolean" } },
  additionalProperties: false,
};
// The read-only timeline v0 (UI spec §4.3, Phase 3)
export const timelineSelectSchema = {
  type: "object",
  properties: { tab,
    clips: { type: "array", items: { type: "string", maxLength: 200 }, maxItems: 500 },
    track: { type: "string", maxLength: 128 },
    scene: { type: "string", maxLength: 128 },
    none: { type: "boolean" },
  },
  additionalProperties: false,
};
// One timeline edit (StudioRpc.clipEdit): the same words as os-cfg studio clip-edit.
// A title's words and look: what each template takes (an empty one is taken out).
const words = { type: "string", maxLength: 300 };
const titleParams = {
  type: "object",
  properties: { title: words, kicker: words, subtitle: words, text: words, detail: words, headline: words, cta: words, url: words,
    background: { type: "string", enum: ["transparent", "brand"] }, position: { type: "string", enum: ["bottom", "upper-third"] } },
  additionalProperties: false,
};
export const timelineEditSchema = {
  type: "object",
  properties: { tab,
    op: { type: "string", enum: ["move", "trim", "split", "delete", "ripple-delete", "duplicate", "insert", "set", "anchor"] },
    clip: { type: "string", maxLength: 200 },
    to: { type: "number", minimum: 0, maximum: 36000 },
    by: { type: "number", minimum: -36000, maximum: 36000 },
    track: { type: "string", maxLength: 200 },
    edge: { type: "string", enum: ["in", "out"] },
    at: { type: "number", minimum: 0, maximum: 36000 },
    asset: { type: "string", maxLength: 200 },
    role: soundRole,
    template: { type: "string", enum: ["title-card", "lower-third", "captions", "end-card"] },
    params: titleParams,
    volume: { type: "number", minimum: 0, maximum: 4 },
    fadeIn: { type: "number", minimum: 0, maximum: 10 },
    fadeOut: { type: "number", minimum: 0, maximum: 10 },
    after: { type: "string", maxLength: 200 },
    with: { type: "string", maxLength: 200 },
    in: { type: "number", minimum: 0, maximum: 36000 },
    out: { type: "number", minimum: 0, maximum: 36000 },
    duration: { type: "number", minimum: 0, maximum: 36000 },
    snap: { type: "boolean" },
  },
  required: ["op"],
  additionalProperties: false,
};
// Undo or redo: this window's own latest change (default), or the latest change by anyone.
export const undoSchema = {
  type: "object",
  properties: { tab, scope: { type: "string", enum: ["mine", "latest"] } },
  additionalProperties: false,
};
export const timelineZoomSchema = {
  type: "object",
  properties: { tab,
    pxPerSecond: { type: "number", minimum: 0.01, maximum: 10000 },
    fit: { type: "string", enum: ["all", "selection", "scene"] },
    at: { type: "number", minimum: 0, maximum: 36000 },
  },
  additionalProperties: false,
};
