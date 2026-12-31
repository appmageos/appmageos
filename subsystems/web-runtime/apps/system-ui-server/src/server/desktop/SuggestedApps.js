// SuggestedApps -- an app from App Center for files that nothing on this computer opens.
// One answer for the Open With chooser, for Office's page about a file it can't show, and for the Assistant.
// It only names the app and its page in App Center: the size, the approval and the download stay there.

import { isOfficeDocument } from "../../client/core/FileTypes.js";

const SUGGESTED = [{
  id: "org.libreoffice.LibreOffice", name: "LibreOffice", provider: "flatpak", runtimeType: "flatpak",
  opens: isOfficeDocument
}];

/** The app to offer for `mime`, or null: none is known, or an app on this computer already opens it. */
export function suggestedAppFor(mime, handlers = []) {
  const app = SUGGESTED.find((entry) => entry.opens(mime));
  if (!app || handlers.length) return null;
  const { id, name, provider, runtimeType } = app;
  return { id, name, provider, tab: `catalog/${provider}/${runtimeType}/${encodeURIComponent(id)}` };
}

/** What an agent is told when a file could not be opened because no app for it is here. */
export function noAppAnswer(suggested) {
  return {
    opened: false, code: "NO_APP_FOR_FILE_TYPE", suggestedApp: suggested,
    note: `No app on this computer opens this type of file, so it is not open. The Open With window offers ${suggested.name} from App Center. Say so and offer to install it (AppCenterRpc.planInstall, then AppCenterRpc.install, provider ${suggested.provider}, appId ${suggested.id}). Install only after a yes, then open the file again.`
  };
}
