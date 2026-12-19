import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { currentGenerated, noteGenerated } from "./generated-files.mjs";

// Canonical authored Markdown stays in the package. These are deterministic
// publication inputs for the existing OSPortal docsSourcePath pipeline.
export async function generateApplicationDocs(root, packages, { check = false, staged = false } = {}) {
  const outputs = [];
  for (const descriptor of packages) {
    const sourceRoot = `subsystems/web-runtime/apps/${descriptor.package}/docs`;
    const targetRoot = `project/docs/user/apps/${descriptor.package}`;
    const names = [];
    async function scan(directory, relative = "") {
      for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const name = path.posix.join(relative, entry.name);
        if (entry.isDirectory()) await scan(path.join(directory, entry.name), name);
        else if (entry.isFile() && name.endsWith(".md")) names.push(name);
      }
    }
    await scan(path.join(root, sourceRoot));
    const targets = new Map(names.map(name => [name, name === "index.md" ? `${targetRoot}.md` : `${targetRoot}/${name}`]));
    for (const name of names) {
      const text = await readFile(path.join(root, sourceRoot, name), "utf8");
      const frontmatter = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u);
      if (!frontmatter) throw new Error(`APP_DOCS_FRONTMATTER_REQUIRED: ${sourceRoot}/${name}`);
      const target = targets.get(name);
      const body = text.slice(frontmatter[0].length).replace(/(\]\()([^\s)]+)(\))/gu, (match, start, href, end) => {
        if (/^(?:[a-z]+:|\/|#)/iu.test(href)) return match;
        const [file, fragment] = href.split("#");
        if (!file.endsWith(".md")) return match;
        const sourceTarget = path.posix.normalize(path.posix.join(path.posix.dirname(name), file));
        if (!targets.has(sourceTarget)) throw new Error(`APP_DOCS_LINK_NOT_FOUND: ${name}:${href}`);
        const link = path.posix.relative(path.posix.dirname(target), targets.get(sourceTarget));
        return `${start}${link}${fragment ? `#${fragment}` : ""}${end}`;
      });
      const output = `${frontmatter[0]}\n<!-- Generated from ${sourceRoot}/${name} by just agent-catalogue. Edit that source, not this publication input. -->\n\n${body}`;
      if (check) {
        const current = await currentGenerated(root, target, { staged });
        if (current !== output) throw new Error(`APP_PUBLICATION_DOCS_STALE: ${target}`);
      } else {
        await noteGenerated(root, target, output);
        await mkdir(path.dirname(path.join(root, target)), { recursive: true });
        await writeFile(path.join(root, target), output);
      }
      outputs.push({ source: `${sourceRoot}/${name}`, target });
    }
  }
  return outputs;
}
