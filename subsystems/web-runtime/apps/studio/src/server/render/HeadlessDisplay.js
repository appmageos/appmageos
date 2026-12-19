// Studio's private, invisible Wayland display for offline rendering. The shared
// implementation (private 0700 directory inside XDG_RUNTIME_DIR, absolute socket path; see
// 669b64d0) lives in the SDK so the creation run check uses the same one.
import { HeadlessDisplay as SharedHeadlessDisplay } from "@appmage/app-sdk/server";

export class HeadlessDisplay extends SharedHeadlessDisplay {
  constructor(options = {}) {
    super({ prefix: "appmage-studio-display-", ...options });
  }
}
