// Keeps what an app's stand-in made (accounts on a test server, a machine, a video) while the Assistant is asked for the
// app's jobs (just assistant-app-requests <instance> <app> - jobs). A request's setup can ask for something with
// {"standIn": "<name>"}; the run ends the stand-in, which then takes everything away again.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

export const PLACE = "/run/appmage-stand-in";
const LONGEST = 5 * 3600_000;

/** Answers what the requests ask for until the run says it is over. */
export async function hold(can = {}, { place = PLACE, longest = LONGEST, pause = 250 } = {}) {
  await rm(place, { recursive: true, force: true });
  await mkdir(place, { mode: 0o700 });
  await writeFile(`${place}/ready`, "");
  const until = Date.now() + longest;
  let over = false;
  const end = () => { over = true; };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, end);
  while (!over && Date.now() < until) {
    if (await readFile(`${place}/over`).then(() => true, () => false)) break;
    const wanted = await readFile(`${place}/ask`, "utf8").catch(() => "");
    if (wanted) {
      let said = "done";
      try { if (!can[wanted]) throw new Error("it can't do that"); await can[wanted](); } catch (error) { said = `failed: ${error.message}`; }
      await rm(`${place}/ask`, { force: true });
      await writeFile(`${place}/said`, said);
    }
    await new Promise((resolve) => { setTimeout(resolve, pause); });
  }
  await rm(place, { recursive: true, force: true });
}
