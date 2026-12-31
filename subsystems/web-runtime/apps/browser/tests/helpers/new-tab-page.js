import { whenHandedOver } from "../../src/client/BrowserNewTabContent.js";

/** What the page at `href` gets when `script` runs in it; undefined when nothing is handed over. */
export function pageThatRan(script, href, { listenFirst = false } = {}) {
  const document = Object.assign(new EventTarget(), { documentElement: { dataset: {} } }), before = globalThis.document;
  let content;
  globalThis.document = document;
  try {
    const listen = () => whenHandedOver((value) => { content = value; });
    if (listenFirst) listen();
    new Function("location", "document", script)({ href }, document);
    if (!listenFirst) listen();
  } finally { globalThis.document = before; }
  if (Object.keys(document.documentElement.dataset).length) throw new Error("the page keeps what it was given in its markup");
  return content;
}
