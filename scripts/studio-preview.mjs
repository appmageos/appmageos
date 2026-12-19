#!/usr/bin/env node
// just studio-preview <project> --instance <name> [--format id] [--draft] [--days n] [--label text] [--new]
//
// Print a link to a Studio Document's live preview (Studio UI spec §5.5, §6.7). Studio serves the preview itself:
// compiled on demand from the live document, so every edit is on the page within seconds and nothing is built or
// copied here. This is only a caller of `os-cfg studio preview-share --lan` on the instance: the link is scoped to
// the document, read-only, expiring (7 days by default) and revocable (`os-cfg studio preview-revoke <id>`), served
// on the instance's LAN address. The same link is printed again while it is live (kept in .runtime/studio-preview/,
// git-ignored, 0600, because the instance stores only the token's hash); --new makes a fresh one.
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LINKS_FILE = path.join(ROOT, ".runtime", "studio-preview", "links.json");
const REUSE_MARGIN_MS = 60 * 60 * 1000; // a link expiring within the hour is replaced

const out = s => process.stdout.write(`${s}\n`);
const err = s => process.stderr.write(`studio-preview: ${s}\n`);
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function parse(argv) {
  const o = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--instance") o.instance = val();
    else if (a === "--format") o.format = val();
    else if (a === "--draft") o.draft = true;
    else if (a === "--days") o.days = Number(val());
    else if (a === "--label") o.label = val();
    else if (a === "--new") o.fresh = true;
    else if (a === "-h" || a === "--help") o.help = true;
    else rest.push(a);
  }
  o.project = rest[0];
  if (rest.length > 1) throw new Error(`unexpected argument: ${rest[1]}`);
  return o;
}

/** The key a remembered link is kept under: one link per instance, document, format and tier. */
export const linkKey = o => `${o.instance}/${o.project}/${o.format ?? ""}/${o.draft ? "draft" : "final"}`;

/** A remembered link still worth printing: known to the instance as active, and not expiring within the hour. */
export function reusable(saved, links, now = Date.now()) {
  if (!saved?.id || !saved.url) return false;
  const l = links.find(x => x.id === saved.id);
  return Boolean(l?.active && l.lan && Date.parse(l.expiresAt) - now > REUSE_MARGIN_MS);
}

export async function readLinks(file = LINKS_FILE) {
  try { return JSON.parse(await readFile(file, "utf8")); } catch { return {}; }
}

export async function writeLinks(all, file = LINKS_FILE) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await chmod(path.dirname(file), 0o700);
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.on("data", d => { stdout += d; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout }));
  });
}

/** Runs one os-cfg command on the instance for the logged-in user's session (APPMAGE_UID); returns its JSON. */
async function guestJson(instance, command) {
  const script = ["#!/bin/sh", "set -u",
    `uid=$(loginctl list-sessions --no-legend | awk '$2 >= 1000 && $3 != "greeter" {print $2; exit}')`,
    `[ -n "$uid" ] || { echo "no logged-in user session on ${instance} (just instance login --instance ${instance})" >&2; exit 4; }`,
    "export APPMAGE_UID=$uid", command].join("\n");
  const local = path.join(os.tmpdir(), `studio-preview-${process.pid}.sh`);
  await writeFile(local, `${script}\n`, { mode: 0o600 });
  const remote = `/tmp/appmage-studio-preview-${process.pid}.sh`;
  const w = await run("just", ["write", "--instance", instance, remote, local]);
  await rm(local, { force: true });
  if (w.code !== 0) throw new Error(`could not reach ${instance}`);
  const r = await run("just", ["run", "--instance", instance, "--", "sh", remote]);
  const start = r.stdout.indexOf("{");
  let result = null;
  try { result = JSON.parse(r.stdout.slice(start)); } catch { /* reported below */ }
  if (!result?.ok) throw new Error(`${command.split(" ").slice(0, 3).join(" ")} failed on ${instance}: ${result?.error?.message ?? r.stdout.trim().slice(-300)}`);
  return result.data;
}

async function main() {
  const o = parse(process.argv.slice(2));
  if (o.help || !o.project || !o.instance) {
    out("usage: just studio-preview <project> --instance <name> [--format id] [--draft] [--days n] [--label text] [--new]");
    process.exitCode = o.help ? 0 : 1;
    return;
  }
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(o.project)) throw new Error("project is a Studio library id (lowercase letters, digits, dashes)");
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(o.instance)) throw new Error("instance is an instance name (lowercase letters, digits, dashes)");
  const all = await readLinks();
  const key = linkKey(o);
  if (!o.fresh && all[key]) {
    const { links, lan } = await guestJson(o.instance, `os-cfg studio preview-links ${shq(o.project)} --json`);
    if (lan && reusable(all[key], links)) {
      out(all[key].url);
      err(`link ${all[key].id}, expires ${all[key].expiresAt}; the page follows every edit by itself`);
      return;
    }
  }
  const args = ["os-cfg", "studio", "preview-share", shq(o.project), "--lan", "--json", "--actor", "studio-preview", "--label", shq(o.label ?? `${os.hostname()} (just studio-preview)`)];
  if (o.format) args.push("--format", shq(o.format));
  if (o.draft) args.push("--draft");
  if (Number.isFinite(o.days)) args.push("--days", String(o.days));
  const d = await guestJson(o.instance, args.join(" "));
  if (!d.lanUrl) throw new Error(d.note ?? `${o.instance} has no LAN address; the link works only in its own session: ${d.url}`);
  all[key] = { id: d.id, url: d.lanUrl, expiresAt: d.expiresAt };
  await writeLinks(all);
  out(d.lanUrl);
  err(`new link ${d.id}, expires ${d.expiresAt}; revoke: os-cfg studio preview-revoke ${d.id}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => { err(e.message); process.exitCode = 1; });
