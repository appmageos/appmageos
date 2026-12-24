// Downloads a picture from a public website (an app's icon): https only on every hop, never this
// computer or the local network (vettedFetch), bounded in size and time, and only when the bytes are
// a picture.
import { readLimited } from "../app-runtime/NetworkScope.js";
import { vettedFetch } from "./vetted-fetch.js";
import { iconTypeOf } from "../../../../user-session-server/src/shared/inert-files.js";

export const REMOTE_IMAGE_MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 5000;
const refuse = (message) => { throw Object.assign(new Error(message), { code: "REMOTE_IMAGE_REFUSED" }); };

/** { bytes, type } or throws. */
export async function fetchRemoteImage(address, { timeoutMs = TIMEOUT_MS, ...transport } = {}) {
  const response = await vettedFetch(address, { signal: AbortSignal.timeout(timeoutMs) }, { ...transport, httpsOnly: true, maxRedirects: MAX_REDIRECTS });
  if (!response.ok) refuse(`the site answered ${response.status}`);
  const bytes = await readLimited(response, REMOTE_IMAGE_MAX_BYTES);
  const type = iconTypeOf(bytes.subarray(0, 8192));
  if (!type) refuse("not a picture");
  return { bytes, type };
}
