// 2026-12-10 showcase s09d ("make a video and play it"): two ways Media showed the wrong thing.
//  - Opening a file in Media while its window was already open did nothing: the desktop delivers
//    the file to a running window as "app:open-tab" and Media did not listen for it, so "play it
//    when the render is done" left the window on whatever it showed before.
//  - On launch Media put back the last track it played even when that file was gone (a render of
//    a document since moved to the Trash, at the very path the new render was about to write).
// Plain functions, tested without a DOM.

export const MEDIA_APP_ID = "org.appmage.Media";

/** The file an "app:open-tab" event asks this window to play, or null. */
export function openRequestFile(event = {}, { appId = MEDIA_APP_ID, windowInstanceId = null } = {}) {
  if (!event || event.appId !== appId) return null;
  if (event.windowInstanceId && windowInstanceId && event.windowInstanceId !== windowInstanceId) return null;
  const file = event.filePath || event.file || event.path || null;
  return typeof file === "string" && file.trim() ? file : null;
}

/** Whether a restored track is a file on this machine (its existence must be checked). */
export function isLocalTrack(track) {
  if (!track) return false;
  if (track.sourceType) return track.sourceType === "local";
  const uri = String(track.sourceUri || track.uri || "");
  return uri.startsWith("/") || uri.startsWith("file:");
}

/**
 * The restored track to keep: a local file that no longer exists is dropped (nothing stale is
 * shown as current). `exists(uri)` resolves true or false.
 */
export async function keepRestoredTrack(track, exists) {
  if (!isLocalTrack(track)) return track || null;
  const uri = track.sourceUri || track.uri;
  return (await exists(uri).catch(() => false)) ? track : null;
}

/**
 * The section that shows what plays (2026-12-10 default, s04b: "play some focus music" opened Media on the
 * Video Library it was left on while a radio stream played): a station or a sound streamed from the network is
 * Internet Radio, a video the Video Library, any other sound (a local song) the Music Library.
 */
export function viewForTrack(track) {
  if (!track) return null;
  // The Assistant opens a station by its stream URL: a network sound resolves as sourceType "network", kind "audio".
  if (track.kind !== "video" && (track.sourceType === "radio" || track.sourceType === "network" || track.isLive)) return "radio";
  return track.kind === "video" ? "video" : "music";
}
