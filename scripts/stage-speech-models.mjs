// Offline image inputs. Refuse missing, extra-sized or changed files before use.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { SPEECH_MODELS, ENGLISH_VOICES } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/SpeechModels.js";

async function stage(source, output, name, [bytes, hash]) {
  const file = join(source, name);
  if ((await stat(file)).size !== bytes) throw new Error(`Incorrect speech file size: ${name}`);
  await mkdir(output, { recursive: true });
  const destination = join(output, name);
  await copyFile(file, destination);
  // Check the staged bytes so a concurrent change in the cache cannot
  // substitute an unchecked file between verification and copying.
  const digest = createHash("sha256");
  for await (const data of createReadStream(destination)) digest.update(data);
  if (digest.digest("hex") !== hash) throw new Error(`Incorrect speech file hash: ${name}`);
  await chmod(destination, 0o644);
}

const [, , cache, output] = process.argv;
if (!cache || !output) throw new Error("Expected the model cache and output directory");
for (const { id, variants: [variant], bundled } of SPEECH_MODELS) {
  if (!bundled) continue;
  const folder = join(output, id);
  const source = variant.downloadBase ? join(cache, "moonshine", variant.downloadBase.slice("https://".length)) : join(cache, id);
  for (const name of variant.hfFiles) {
    await stage(source, folder, name, [variant.fileBytes[name], variant.sha256[name]]);
  }
  if (id === "phonon-31m-en") {
    for (const [name, record] of Object.entries(ENGLISH_VOICES)) {
      await stage(join(cache, "phonon-voices"), folder, name, record);
    }
  }
}
