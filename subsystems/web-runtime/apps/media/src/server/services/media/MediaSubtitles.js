// Subtitle files of a film (docs/usage.md, "Subtitles"): which lie beside it, and their text as WebVTT, which the player reads.
import fs from "node:fs/promises";
import path from "node:path";
import { usingPlaces } from "../../../../../system-ui-server/src/server/helpers/open-places.js";
import { SUBTITLE_EXTENSIONS } from "../../../client/MediaFileTypes.js";

const LARGEST = 8 * 1024 * 1024;
const LANGUAGE = /^[a-z]{2,3}(?:[-_][a-z]{2,4})?$/iu;
const isSubtitle = (file) => SUBTITLE_EXTENSIONS.includes(path.extname(file).toLowerCase());

/** "film.srt", "film.en.srt" and "film.English.forced.srt" belong to "film.mkv": { path, language, label }. */
export async function subtitlesBeside(video) {
  const base = path.basename(video, path.extname(video));
  // The folder that the permission was given for, also when it is swapped for a link meanwhile (open-places.js).
  const names = await usingPlaces(async (places) => fs.readdir(`${(await places.entry(video)).folder}/.`))
    .catch((error) => { if (["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) return []; throw error; });
  return names.filter((name) => isSubtitle(name) && (path.parse(name).name === base || name.startsWith(`${base}.`))).sort().slice(0, 50).map((name) => {
    const words = path.parse(name).name.slice(base.length + 1).split(".").filter(Boolean);
    const language = LANGUAGE.test(words[0] || "") ? words.shift().replace("_", "-").toLowerCase() : "";
    return { path: path.join(path.dirname(video), name), language, label: words.join(" ") };
  });
}

/** Text in the encodings subtitle files come in: Unicode with or without a mark, else the Western one of old Windows. */
export function decodeSubtitle(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return new TextDecoder("windows-1252").decode(bytes); }
}

/** SubRip or WebVTT as WebVTT. Only the marks both have stay; anything else in angle brackets is dropped. */
export function toWebVtt(text) {
  const lines = text.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  if (lines.startsWith("WEBVTT")) return lines;
  const time = (value) => {
    const [, hours, minutes, seconds, rest] = /^(\d+):(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/u.exec(value);
    return `${hours.padStart(2, "0")}:${minutes.padStart(2, "0")}:${seconds.padStart(2, "0")}.${rest.padEnd(3, "0")}`;
  };
  const cues = [];
  for (const block of lines.split(/\n[ \t]*\n+/u)) {
    const rows = block.split("\n");
    const at = rows.findIndex((row) => /^\s*\d+:\d{1,2}:\d{1,2}[,.]\d{1,3}\s*-->\s*\d+:\d{1,2}:\d{1,2}[,.]\d{1,3}/u.test(row));
    if (at < 0) continue;
    const [start, end] = rows[at].match(/\d+:\d{1,2}:\d{1,2}[,.]\d{1,3}/gu).map(time);
    const words = rows.slice(at + 1).join("\n").replace(/<(?!\/?[ibu]>)[^>\n]*>/giu, "").replace(/\{\\[^}\n]*\}/gu, "").replaceAll("-->", "→").trim();
    if (words) cues.push(`${start} --> ${end}\n${words}`);
  }
  if (!cues.length) throw new Error("This file has no subtitles");
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

export async function readSubtitle(file) {
  if (!isSubtitle(file)) throw new Error("Not a subtitle file");
  return usingPlaces(async (places) => {
    const { handle } = await places.file(file);
    if ((await handle.stat()).size > LARGEST) throw new Error("Not a subtitle file");
    return toWebVtt(decodeSubtitle(await handle.readFile()));
  });
}
