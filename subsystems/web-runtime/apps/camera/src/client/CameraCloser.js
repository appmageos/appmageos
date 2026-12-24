const PICTURE_CHECK_MS = 20;
/** PipeWire gives up on a camera that never starts after 30 s; from then on closing it holds nothing up. */
const NEVER_STARTED_MS = 31_000;

/**
 * Turns cameras off without holding up the window. WebKit closes a camera on the page's main thread, and with a
 * PipeWire camera that has not started yet this waits until PipeWire gives up: the whole window stood still for
 * 30 s when the person switched cameras right after opening one (measured 2026-12-23, with every camera). A camera
 * that has shown a picture is turned off at once. Any other one is shown out of sight until its first picture,
 * normally a fraction of a second, and turned off then.
 */
export class CameraCloser {
  constructor({ document = globalThis.document, neverStartedMs = NEVER_STARTED_MS } = {}) {
    this.document = document;
    this.neverStartedMs = neverStartedMs;
    this.started = new WeakSet();
  }

  /** The camera has shown a picture. */
  markStarted(stream) { this.started.add(stream); }

  /** Resolves when the camera is off. */
  async close(stream) {
    if (!stream) return;
    if (!this.started.has(stream)) await this.firstPicture(stream);
    stream.getTracks().forEach(track => track.stop());
  }

  async firstPicture(stream) {
    // WebKit draws nothing into a <video> that is not in the document.
    const video = this.document.createElement("video");
    video.muted = true;
    video.autoplay = true;
    video.setAttribute("playsinline", "");
    video.setAttribute("aria-hidden", "true");
    video.style.cssText = "position:fixed;inset-block-end:0;inset-inline-end:0;inline-size:1px;block-size:1px;opacity:0;pointer-events:none";
    this.document.body.append(video);
    video.srcObject = stream;
    video.play?.()?.catch?.(() => { /* autoplay shows it too */ });
    const giveUp = Date.now() + this.neverStartedMs;
    while (!(video.readyState >= 2 && video.videoWidth > 0) && Date.now() < giveUp) {
      await new Promise(resolve => setTimeout(resolve, PICTURE_CHECK_MS));
    }
    video.srcObject = null;
    video.remove();
  }
}
