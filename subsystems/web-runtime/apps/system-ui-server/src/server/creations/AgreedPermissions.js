import { z } from "../../../../user-session-server/src/runtime-kit/index.js";

/** A yes to added permissions: the list the person was shown. The installer (AppPackages.js) refuses a version that wants anything beyond it. As long as a manifest allows: with a limit here, an update beyond it could never be accepted. */
export const AgreedPermissions = z.array(z.string().min(1))
  .describe("Only after the person agreed: the permissions they were shown, as `added` of PERMISSIONS_ADDED lists them");
