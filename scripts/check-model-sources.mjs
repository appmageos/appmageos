#!/usr/bin/env node
// Asks the publishers whether every AI model in the catalogue can still be downloaded as it is listed: the address
// answers, the file has the listed hash, its size is what Settings says, the licence is the listed one, and the pages
// that state licences and training data still open. It needs
// the network and depends on other people's servers, so it runs weekly (.github/workflows/model-sources.yml) and
// never in the build. Only file information is read, no model.
//   just check-model-sources
// Exit: 0 all fine, 1 an entry must be corrected, 2 a publisher could not be asked.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { LOCAL_MODEL_CATALOG } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/LocalModelCatalog.js";
import { IMAGE_MODEL_RIGHTS, MODEL_RIGHTS, addressesOf } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/ModelRights.js";

const HUB = "https://huggingface.co";
const SMALL = 5 * 1024 * 1024; // the hub names a hash for large files only; a small one is read
const SIZE_TOLERANCE = 0.35; // Settings says the size in round numbers
const RELEASE_ASSET = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/u;

/** Something in the catalogue that is wrong, as opposed to a server that didn't answer. */
class Wrong extends Error {}

async function ask(fetchImpl, url) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  if ([401, 403, 404, 410].includes(response.status) && !(url.startsWith("https://api.github.com/") && response.status === 403)) {
    throw new Wrong(`${url} answers ${response.status}`);
  }
  if (!response.ok) throw new Error(`${url} answers ${response.status}`);
  return response;
}

const askJson = async (fetchImpl, url) => (await ask(fetchImpl, url)).json();

async function hubRepo(fetchImpl, repo, revision) {
  const found = await askJson(fetchImpl, `${HUB}/api/models/${repo}/revision/${revision}?blobs=true`);
  if (found.gated) throw new Wrong(`${repo} asks people to sign in`);
  return found;
}

/** The licence a hub repository states: on its card, or else in its LICENSE file. */
async function statedLicense(fetchImpl, repo, revision, found) {
  const card = found.cardData || {};
  const stated = card.license === "other" ? card.license_name : card.license;
  if (stated) return String(stated).toLowerCase();
  if (!found.siblings.some((file) => file.rfilename === "LICENSE")) return null;
  const text = await (await ask(fetchImpl, `${HUB}/${repo}/resolve/${revision}/LICENSE`)).text();
  if (/^\s*MIT License/u.test(text)) return "mit";
  return /Apache License\s+Version 2\.0/u.test(text) ? "apache-2.0" : null;
}

async function hubFile(fetchImpl, variant, found, name) {
  const file = found.siblings.find((item) => item.rfilename === name);
  if (!file) throw new Wrong(`${variant.hfRepo} has no ${name}`);
  if (file.lfs?.sha256) return { sha256: file.lfs.sha256, size: file.size };
  if (file.size > SMALL) throw new Error(`${variant.hfRepo} names no hash for ${name}`);
  const bytes = Buffer.from(await (await ask(fetchImpl, `${HUB}/${variant.hfRepo}/resolve/${variant.hfRevision}/${name}`)).arrayBuffer());
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

async function releaseFile(fetchImpl, url) {
  const [, repo, tag, name] = RELEASE_ASSET.exec(url) || [];
  if (!repo) throw new Wrong(`${url} is no release file this check knows`);
  const release = await askJson(fetchImpl, `https://api.github.com/repos/${repo}/releases/tags/${tag}`);
  const asset = release.assets.find((item) => item.name === decodeURIComponent(name));
  if (!asset) throw new Wrong(`the release ${tag} of ${repo} has no ${name}`);
  if (!asset.digest) throw new Error(`${repo} names no hash for ${name}`);
  return { sha256: asset.digest.replace(/^sha256:/u, ""), size: asset.size };
}

async function checkVariant(entry, variant, fetchImpl) {
  const files = variant.hfFiles || [variant.hfFile];
  // The publisher's versioned ORT directory has no remote digest API.
  // Verify lengths without downloading weights. The installer verifies SHA-256.
  if (variant.downloadBase) {
    for (const name of files) {
      const url = variant.downloadBase + name;
      const response = await fetchImpl(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) });
      if (response.status === 404 || response.status === 410) throw new Wrong(url);
      if (!response.ok || !response.headers.has("content-length")) throw new Error(url);
      if (Number(response.headers.get("content-length")) !== variant.fileBytes[name]) throw new Wrong(name);
    }
    return;
  }
  const found = variant.downloadUrl ? null : await hubRepo(fetchImpl, variant.hfRepo, variant.hfRevision);
  let size = 0;
  for (const name of files) {
    const published = found ? await hubFile(fetchImpl, variant, found, name) : await releaseFile(fetchImpl, variant.downloadUrl);
    if (published.sha256 !== variant.sha256?.[name]) throw new Wrong(`${name} is now another file (SHA-256 ${published.sha256})`);
    size += published.size;
  }
  const said = variant.downloadBytes ?? variant.ramRequiredMB * 1024 * 1024; // as LocalModelCatalogService.downloadBytes()
  if (Math.abs(size - said) > said * SIZE_TOLERANCE) {
    throw new Wrong(`the download is ${Math.round(size / 1048576)} MB, the catalogue says ${Math.round(said / 1048576)} MB`);
  }
  // An archive made from another publisher's model has that model's licence.
  const origin = entry.licenseFrom ? [entry.licenseFrom.repo, entry.licenseFrom.revision] : found && [variant.hfRepo, variant.hfRevision];
  if (!origin) return;
  const license = await statedLicense(fetchImpl, ...origin, entry.licenseFrom ? await hubRepo(fetchImpl, ...origin) : found);
  if (license !== entry.license) throw new Wrong(`${origin[0]} states the licence ${license || "nowhere"}, the catalogue says ${entry.license}`);
}

/** The addresses of ModelRights.js, which Settings sends people to. */
export async function checkRightsAddresses({ rights = { ...MODEL_RIGHTS, ...IMAGE_MODEL_RIGHTS }, fetchImpl = fetch } = {}) {
  const wrong = [], unknown = [];
  for (const url of new Set(Object.values(rights).flatMap(addressesOf))) {
    try {
      await (await ask(fetchImpl, url)).body?.cancel();
    } catch (error) {
      (error instanceof Wrong ? wrong : unknown).push(error instanceof Wrong ? error.message : `${url}: ${error.message}`);
    }
  }
  return { wrong, unknown };
}

/** @returns {Promise<{wrong: string[], unknown: string[]}>} one line for each entry that is not fine. */
export async function checkModelSources({ catalog = LOCAL_MODEL_CATALOG, fetchImpl = fetch } = {}) {
  const wrong = [], unknown = [];
  for (const entry of catalog) {
    for (const variant of entry.variants) {
      try {
        await checkVariant(entry, variant, fetchImpl);
      } catch (error) {
        (error instanceof Wrong ? wrong : unknown).push(`${entry.id} (${variant.quant}): ${error.message}`);
      }
    }
  }
  return { wrong, unknown };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [models, pages] = [await checkModelSources(), await checkRightsAddresses()];
  const wrong = [...models.wrong, ...pages.wrong], unknown = [...models.unknown, ...pages.unknown];
  for (const line of wrong) process.stderr.write(`Correct in LocalModelCatalog.js or ModelRights.js: ${line}\n`);
  for (const line of unknown) process.stderr.write(`Could not be checked: ${line}\n`);
  if (!wrong.length && !unknown.length) process.stdout.write(`All ${LOCAL_MODEL_CATALOG.length} models can be downloaded as listed.\n`);
  process.exit(wrong.length ? 1 : unknown.length ? 2 : 0);
}
