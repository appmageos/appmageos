import { fileTypes } from "@appmage/app-sdk";
import { formatLength } from "../format-length.js";

// What Studio's jobs are called and what their failures mean, in words for a person. A failure's own text stays in
// the log and in the job (studio status).
export const ACTIVE = new Set(["queued", "running"]);

/** Whether Studio can put this file into a video, by its name: a video, a picture or a sound. */
export function mediaKind(file) {
  const kind = fileTypes.fileType(file)?.kind;
  return ["video", "image", "audio"].includes(kind) && !/\.(svgz?|midi?|psd|xcf|ico)$/iu.test(file) ? kind : null;
}

/** Why a file could not be added. */
export function importRefusal(code, t) {
  const said = {
    STUDIO_DISK_FULL: t("There is not enough free space for this file."),
    STUDIO_FILE_UNREADABLE: t("This file could not be read."),
    STUDIO_FILE_SLOW: t("This file took too long to read. If it is on a cloud drive, copy it to this computer first and try again."),
    STUDIO_UNSUPPORTED_MEDIA: t("Studio can't use this file. Add a video, a picture or a sound file."),
    STUDIO_FILE_NOT_FOUND: t("This file is no longer there."),
    STUDIO_PATH_OUTSIDE_HOME: t("Files can be added from your home folder and from connected drives."),
  };
  return said[code] ?? t("This file could not be added.");
}

/** Why a copy of a finished video could not be saved. */
function saveFailure(code, t) {
  const said = { STUDIO_DISK_FULL: t("There is not enough free space there."), STUDIO_FILE_UNREADABLE: t("The video could not be written there. Is the drive still connected, and may you write to it?") };
  return said[code] ?? t("The copy could not be saved.");
}

/** What a check found (qa/RuleSets.js), in words for a person; null for one that only a film's rules look at. */
export function checkWords(f, t) {
  const time = formatLength(f.at ?? 0), file = f.data?.file ?? "", text = f.data?.text ?? "";
  return {
    "file-missing": () => t("The file “{file}” is gone. Add it again, or take it off the timeline.", { file }),
    "file-unreadable": () => t("The file “{file}” is damaged or can't be read. Add it again, or take it off the timeline.", { file }),
    "text-outside": () => t("At {time}, part of “{text}” is outside the picture. Make it shorter.", { time, text }),
    "clipping-badly": () => t("The sound is distorted because it is far too loud."),
    clipping: () => t("The sound is a little too loud in places."),
    "music-lost": () => t("The music stops at {time}.", { time }),
    "music-starts-late": () => t("The music starts late."),
    "no-music": () => t("No music"),
    "heard-twice": () => t("At {time}, the same speech is heard twice.", { time }),
    "voice-cut": () => t("At {time}, a voice is cut off before its last word.", { time }),
    "voice-silent": () => t("At {time}, a voice recording has no sound.", { time }),
  }[f.code]?.() ?? null;
}

/** Whether the checks refused this final render, so the person may still want it as it is. A lost file leaves nothing to render. */
export const refusedByChecks = job => !job.type && job.status === "failed" && job.error?.code === "STUDIO_QA_FAILED" && !(job.error.details?.findings ?? []).some(f => f.check === "files");

/** Why a render or a check did not finish. What the checks found is said as they say it; the rest stays in the log. */
export function renderFailure(job, t) {
  const { code, details, problems } = job.error ?? {};
  if (code === "STUDIO_QA_FAILED" && details?.findings?.length && details.findings.every(f => checkWords(f, t))) return [...new Set(details.findings.map(f => checkWords(f, t)))].join(" ");
  if (code === "STUDIO_QA_FAILED") return `${t("The checks found something to look at first:")} ${(details?.blockers ?? []).join("; ")}`;
  if (code === "STUDIO_COMPILE_FAILED" || code === "STUDIO_INVALID_DOCUMENT") return `${t("Something in the video needs fixing first:")} ${(problems ?? details?.problems ?? []).slice(0, 3).join("; ")}`;
  if (["STUDIO_DISK_FULL", "ENOSPC"].includes(code)) return t("There is not enough free space for this video.");
  return t("The video could not be made. Try again; if it happens again, the reason is in the system log.");
}

/** What a render that goes on was warned about, in one line, or null. */
const renderNote = (job, t) => (job.status === "failed" || job.status === "cancelled" ? null : [...new Set((job.qa?.warnings ?? []).map(f => checkWords(f, t)).filter(Boolean))].join(" ") || null);

/** A job row's words: {title, state, error, note}. */
export function jobWords(job, t) {
  const states = { queued: t("Queued"), done: t("Done"), failed: t("Failed"), cancelled: t("Cancelled") };
  if (job.type === "import") return { title: job.file ?? t("File"), state: states[job.status] ?? t("Copying…"), error: job.status === "failed" ? importRefusal(job.error?.code, t) : null };
  if (job.type === "save") return { title: job.result?.name ?? job.file ?? t("File"), state: job.status === "done" ? t("Saved") : states[job.status] ?? t("Copying…"), error: job.status === "failed" ? saveFailure(job.error?.code, t) : null };
  const phases = { overlays: t("Rendering titles and captions"), encode: t("Encoding"), proxies: t("Encoding") };
  const titles = { "sound-music": t("Music"), qa: t("Checks"), benchmark: t("Speed test"), parity: t("Checks"), "speed-ramp": t("Speed") };
  return { title: titles[job.type] ?? job.format ?? t("default format"), state: states[job.status] ?? phases[job.phase] ?? (job.type ? t("Working") : t("Rendering")), error: job.status === "failed" ? renderFailure(job, t) : null, note: renderNote(job, t) };
}
