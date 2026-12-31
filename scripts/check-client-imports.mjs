#!/usr/bin/env node
// Every name a client file imports is exported by the module the browser gets. One wrong name and the whole component
// doesn't load. The app SDK has two entries for the same names, one for Node and one for the browser
// (packages/app-sdk/package.json): the screenshot tool imported Logger from an entry that only had it for Node, so its
// tests passed and the tool was missing on the desktop. The two entries therefore also have to offer the same names.
// Fails the build, `just sync` and the full tests.
// Rule: project/docs/architecture/design/subsystems/web-runtime/app-spec.md, "Names are imported".
// Run: node scripts/check-client-imports.mjs
import { readFile, readdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSdkAssetResolver } from "../subsystems/web-runtime/packages/app-sdk/src/server/public-entries.js";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = "subsystems/web-runtime";
const sdk = `${web}/packages/app-sdk`;
const system = `${web}/apps/system-ui-server/src/client`;
const require = createRequire(path.join(repository, web, "apps/system-ui-server/package.json"));
const { parse } = require("@babel/parser");
const traverse = require("@babel/traverse").default;

const nameOf = (node) => node.name ?? node.value;

function boundNames(node) {
  if (!node) return [];
  if (node.type === "Identifier") return [node.name];
  if (node.type === "ObjectPattern") return node.properties.flatMap((p) => boundNames(p.type === "RestElement" ? p.argument : p.value));
  if (node.type === "ArrayPattern") return node.elements.flatMap(boundNames);
  if (node.type === "AssignmentPattern") return boundNames(node.left);
  if (node.type === "RestElement") return boundNames(node.argument);
  return node.id ? boundNames(node.id) : [];
}

/** The modules loaded while the page runs, import("…") with a written-out address, and the names taken from them at once. */
function laterImports(ast) {
  const found = [];
  traverse(ast, {
    noScope: true,
    CallExpression({ node, parentPath }) {
      if (node.callee.type !== "Import" || node.arguments[0]?.type !== "StringLiteral") return;
      const holder = parentPath.isAwaitExpression() ? parentPath.parent : null;
      const pattern = holder?.type === "VariableDeclarator" && holder.id.type === "ObjectPattern" ? holder.id.properties : [];
      found.push({ node, specifier: node.arguments[0].value,
        names: pattern.filter((p) => p.type === "ObjectProperty" && !p.computed).map((p) => nameOf(p.key)) });
    },
  });
  return found;
}

/** Checks a source tree. ROOT is a parameter for the test only. */
export class ClientImports {
  constructor(root = repository) {
    this.root = root;
    this.modules = new Map();
    // The server's own resolver: it serves only what package.json lists for the browser.
    this.sdkFile = createSdkAssetResolver(path.join(root, sdk));
  }

  /** The file the browser gets for SPECIFIER in FILE; null for a library, which is not ours to check. */
  async resolve(file, specifier) {
    const entry = /^(?:@appmage|)\/app-sdk(?:\/(.+))?$/u.exec(specifier);
    if (entry) {
      const served = await this.sdkFile(`/app-sdk/${entry[1] ?? "index.js"}`);
      return served ? path.relative(await realpath(this.root), served) : `${sdk}/package.json, "browser" of ./${entry[1] ?? ""}`;
    }
    if (/(?:^|\/)(?:vendors?|node_modules)\//u.test(specifier) || !/\.m?js$/u.test(specifier)) return null;
    if (specifier.startsWith(".")) return path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    if (/^\/(?:appearance|core|components|helpers)\//u.test(specifier)) return `${system}${specifier}`;
    return null;
  }

  /** { exports: names, stars: files, uses: [{ line, name, target }] }, or null when the file is not there. */
  async module(file) {
    if (!this.modules.has(file)) this.modules.set(file, this.read(file));
    return this.modules.get(file);
  }

  async read(file) {
    let source;
    try { source = await readFile(path.join(this.root, file), "utf8"); } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    const names = new Set(), stars = [], uses = [];
    const use = async (node, name, specifier) => {
      const target = await this.resolve(file, specifier);
      if (target) uses.push({ line: node.loc.start.line, name, specifier, target });
    };
    const ast = parse(source, { sourceType: "module", errorRecovery: true, plugins: ["decorators-legacy"] });
    for (const { node, names: taken, specifier } of laterImports(ast)) {
      await use(node, null, specifier);
      for (const name of taken) await use(node, name, specifier);
    }
    for (const node of ast.program.body) {
      if (node.type === "ImportDeclaration") {
        await use(node, null, node.source.value);
        for (const item of node.specifiers) {
          if (item.type !== "ImportNamespaceSpecifier") await use(node, item.type === "ImportDefaultSpecifier" ? "default" : nameOf(item.imported), node.source.value);
        }
      } else if (node.type === "ExportDefaultDeclaration") names.add("default");
      else if (node.type === "ExportAllDeclaration") {
        await use(node, null, node.source.value);
        stars.push(await this.resolve(file, node.source.value));
      } else if (node.type === "ExportNamedDeclaration") {
        for (const item of node.specifiers) {
          names.add(nameOf(item.exported));
          if (node.source && item.type === "ExportSpecifier") await use(node, nameOf(item.local), node.source.value);
        }
        const made = node.declaration;
        for (const name of made?.declarations ? made.declarations.flatMap((d) => boundNames(d.id)) : boundNames(made)) names.add(name);
      }
    }
    return { exports: names, stars, uses };
  }

  /** Whether FILE exports NAME; also true when a library behind `export *` could have it. */
  async exports(file, name, seen = new Set()) {
    if (file === null) return true;
    if (seen.has(file)) return false;
    seen.add(file);
    const module = await this.module(file);
    if (!module) return false;
    if (module.exports.has(name)) return true;
    if (name === "default") return false;
    for (const star of module.stars) if (await this.exports(star, name, seen)) return true;
    return false;
  }

  /** What is wrong in FILE, one line each. */
  async check(file) {
    const found = [];
    for (const { line, name, specifier, target } of (await this.module(file)).uses) {
      if (name === null) {
        if (!await this.module(target)) found.push(`${file}:${line}: ${specifier} is not there for the browser (${target})`);
      } else if (await this.module(target) && !await this.exports(target, name)) {
        found.push(`${file}:${line}: ${name} is not exported by ${specifier} in the browser (${target})`);
      }
    }
    return found;
  }

  /** The SDK entries whose two versions don't offer the same names. */
  async entries() {
    const { exports } = JSON.parse(await readFile(path.join(this.root, sdk, "package.json"), "utf8"));
    const found = [];
    for (const [name, entry] of Object.entries(exports)) {
      if (!entry.browser || entry.browser === entry.default) continue;
      const [browser, node] = await Promise.all([entry.browser, entry.default].map((file) => this.module(path.posix.join(sdk, file))));
      for (const [here, there, where] of [[node, browser, entry.browser], [browser, node, entry.default]]) {
        const missing = [...here.exports].filter((item) => !there.exports.has(item));
        if (missing.length) found.push(`${sdk}/${where.slice(2)}: "${name}" lacks ${missing.join(", ")}, which its other version has`);
      }
    }
    return found;
  }

  /** The client code of every app and of the SDK, without libraries. */
  async files() {
    const apps = (await readdir(path.join(this.root, web, "apps"), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => `${web}/apps/${e.name}/src/client`);
    const lists = await Promise.all([...apps, `${sdk}/src/client`].map(async (folder) => {
      const entries = await readdir(path.join(this.root, folder), { recursive: true, withFileTypes: true }).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      return entries.filter((e) => e.isFile() && /\.m?js$/u.test(e.name) && !/\.min\.m?js$/u.test(e.name)).map((e) => path.relative(this.root, path.join(e.parentPath, e.name)));
    }));
    return lists.flat().filter((file) => !/\/(?:vendors?|node_modules)\//u.test(file)).sort();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const imports = new ClientImports();
  const files = await imports.files();
  if (files.length < 300) { process.stderr.write("check-client-imports: the client code was not found\n"); process.exit(1); }
  const found = await imports.entries();
  for (const file of files) found.push(...await imports.check(file));
  if (found.length) { process.stderr.write(`${found.join("\n")}\ncheck-client-imports: ${found.length} to fix\n`); process.exit(1); }
  process.stdout.write(`check-client-imports: ${files.length} files, every imported name is there in the browser\n`);
}
