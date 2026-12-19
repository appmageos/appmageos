// A file changed in a project folder that is deployed from a copy (a widget or
// panel applet installs a copy of its folder) is not live until it is deployed again. 2026-12-06:
// "make my Hello Test widget say Goodbye" edited ~/Projects/hello-test/index.html and replied
// "updated" while the desktop still showed the installed copy saying Hello.
import path from "node:path";
import { stat } from "node:fs/promises";

/** Project kinds deployed from a copy: the marker file in the folder, and how to deploy it. */
// Every creation (theme, widget, applet, experience, app) is a project whose creation/
// folder holds creation.json; it goes live only through CreationRpc.deploy of that project.
const DEPLOYED_FROM_COPY = Object.freeze([
  { marker: "creation.json", deploy: (folder) => `CreationRpc.deploy {"project":"${path.dirname(folder)}"}` },
]);
const LEVELS = 2;

/**
 * What still has to happen for a change at `file` to show, or null.
 * @param {string} file absolute path just written or edited
 */
export async function deployPending(file) {
  let folder = path.dirname(String(file || ""));
  for (let level = 0; level <= LEVELS && folder && folder !== path.dirname(folder); level++) {
    for (const kind of DEPLOYED_FROM_COPY) {
      if (await stat(path.join(folder, kind.marker)).then((s) => s.isFile(), () => false)) {
        return `Not live yet: this folder is installed as a copy. Deploy it with ${kind.deploy(folder)}, then check it.`;
      }
    }
    folder = path.dirname(folder);
  }
  return null;
}
