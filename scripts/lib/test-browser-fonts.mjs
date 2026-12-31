// The fonts of a browser that a test starts: only the computer's standard ones, the
// browser's default ("Times New Roman", for a page that names no font) and Inter, the system's own, where it is installed. A run has a new home (test-home.mjs), and
// there Chrome first reads every font of the computer: 2 to 3 seconds more with 650 of them, enough to end a layout test
// at its limit on a busy machine (2026-12-25). The fonts in the repository don't do: Chrome takes no .woff2 as a font of
// the system, text then has no width and every layout fits.
import { execFile } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const xml = (text) => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;");

/** The environment for a browser started by a test. `dir`: the test's own folder. Without fontconfig's tools: all fonts, as before. */
export async function browserFonts(dir, inherited = process.env) {
  const standard = new Map(); // "sans-serif" -> { file, family }
  for (const generic of ["sans-serif", "serif", "monospace", "Times New Roman"]) {
    const { stdout } = await run("fc-match", ["-f", "%{file}\n%{family[0]}", generic], { env: inherited }).catch(() => ({ stdout: "" }));
    const [file, family] = stdout.split("\n");
    if (/\.(ttf|otf|ttc)$/u.test(file) && family) standard.set(generic, { file, family });
  }
  if (!standard.has("sans-serif")) return inherited;
  const inter = (await run("fc-match", ["-f", "%{file}\n%{family[0]}", "Inter"], { env: inherited }).catch(() => ({ stdout: "" }))).stdout.split("\n");
  const fonts = path.join(dir, "fonts"), config = path.join(dir, "fonts.conf");
  await mkdir(fonts, { recursive: true });
  for (const file of [...[...standard.values()].map((font) => font.file), ...(inter[1] === "Inter" ? [inter[0]] : [])]) await symlink(file, path.join(fonts, path.basename(file))).catch((error) => { if (error.code !== "EEXIST") throw error; });
  const aliases = [...standard].map(([generic, { family }]) => `<alias binding="same"><family>${generic}</family><prefer><family>${xml(family)}</family></prefer></alias>`);
  // A font that isn't there, such as Inter, is shown in the standard one.
  const others = `<match target="pattern"><edit name="family" mode="append_last"><string>${xml(standard.get("sans-serif").family)}</string></edit></match>`;
  await writeFile(config, `<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig><dir>${xml(fonts)}</dir><cachedir>${xml(path.join(dir, "font-cache"))}</cachedir>${aliases.join("")}${others}</fontconfig>\n`);
  return { ...inherited, FONTCONFIG_FILE: config };
}
