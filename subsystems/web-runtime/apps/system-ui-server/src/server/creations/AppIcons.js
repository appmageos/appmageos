// An installed app's own icon (2026-12-07: every third-party app showed a generic icon, because
// a manifest could only name a Bootstrap Icons glyph, which the dock, launcher and the native
// window frame cannot draw; they draw image files).
//
// app.json "icon" may name a file in the package: "icon.svg" or "assets/icon.png". The package
// carries it in its signed envelope (`body.icon`: type, sha256, base64 data), so it is readable
// without mounting the image, by the installer and by the store (listing icon) alike. The
// installer writes it next to app.json as icon.svg / icon.png; the registry points the dock, the
// launcher and the window frame at that file.
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export const MAX_ICON_BYTES = 64 * 1024;
export const ICON_FILE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_/-]{1,100}\.(svg|png)$/u;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TYPES = { svg: "image/svg+xml", png: "image/png" };
const EXT = { "image/svg+xml": "svg", "image/png": "png" };
const problem = (code, error) => Object.assign(new Error(error), { code });

export const isIconFile = (value) => typeof value === "string" && ICON_FILE.test(value);

/**
 * Is this a safe icon image? PNG by its signature; SVG as plain markup with no script, event
 * handlers, foreign objects or references outside the file. Returns an error string or null.
 */
export function iconProblem(bytes, type) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) return "the icon file is empty.";
  if (bytes.length > MAX_ICON_BYTES) return `the icon is larger than ${MAX_ICON_BYTES / 1024} KiB.`;
  if (type === "image/png") return bytes.subarray(0, 8).equals(PNG) ? null : "the .png icon is not a PNG image.";
  if (type !== "image/svg+xml") return "the icon must be an .svg or .png file.";
  const text = bytes.toString("utf8");
  if (!/<svg[\s>]/iu.test(text)) return "the .svg icon has no <svg> element.";
  if (/<script|<foreignObject|<iframe|<!ENTITY|\bon[a-z]+\s*=|javascript:/iu.test(text)) return "the .svg icon has script, event handlers or embedded documents; an icon is a plain picture.";
  for (const m of text.matchAll(/(?:xlink:)?href\s*=\s*["']([^"']*)["']|url\(\s*["']?([^"')]*)/giu)) {
    const ref = (m[1] ?? m[2] ?? "").trim();
    if (ref && !ref.startsWith("#") && !/^data:image\/(png|jpeg|gif|webp);base64,/iu.test(ref)) return "the .svg icon refers to something outside itself; keep everything inside the file.";
  }
  return null;
}

/** The envelope's icon for a package built from `folder`, or null when app.json names none. */
export async function readPackageIcon(folder, manifest) {
  const name = manifest?.icon;
  if (!isIconFile(name)) return null;
  const file = path.join(folder, name);
  const bytes = await readFile(file).catch(() => null);
  if (!bytes) throw problem("INVALID_PACKAGE", `icon: ${name} is not in the package.`);
  const type = TYPES[path.extname(name).slice(1)];
  const error = iconProblem(bytes, type);
  if (error) throw problem("INVALID_PACKAGE", `icon: ${error}`);
  return { type, sha256: createHash("sha256").update(bytes).digest("hex"), data: bytes.toString("base64") };
}

/** The bytes of an envelope icon, checked; null when absent or not acceptable. */
export function envelopeIconBytes(icon) {
  if (!icon || typeof icon !== "object" || !EXT[icon.type] || typeof icon.data !== "string") return null;
  const bytes = Buffer.from(icon.data, "base64");
  if (createHash("sha256").update(bytes).digest("hex") !== icon.sha256) return null;
  return iconProblem(bytes, icon.type) ? null : bytes;
}

/** Write a signed package's icon into its installed version folder (icon.svg / icon.png). */
export async function writeInstalledIcon(dir, icon) {
  const bytes = envelopeIconBytes(icon);
  if (!bytes) return null;
  const file = path.join(dir, `icon.${EXT[icon.type]}`);
  await writeFile(file, bytes, { mode: 0o600 });
  return file;
}

/**
 * Where an installed version's own icon is: icon.svg/png written from a signed package, or the
 * file app.json names in a folder install. Null when it has none.
 */
export async function installedIconFile(versionDir, manifest) {
  if (!isIconFile(manifest?.icon)) return null;
  const candidates = [path.join(versionDir, `icon.${path.extname(manifest.icon).slice(1)}`), path.join(versionDir, manifest.icon)];
  for (const file of candidates) {
    if (!file.startsWith(versionDir + path.sep)) continue;
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && info.size <= MAX_ICON_BYTES) return file;
  }
  return null;
}
