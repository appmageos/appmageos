// The first-use permission question: one shell-drawn dialog (OsUnifiedDialog on
// the trusted system overlay, origin line "AppMageOS system dialog", which an app cannot draw or
// answer) with Don't allow / Allow once / Always allow. Any other ending (Escape, Enter on the
// default, timeout, the host going away) is "deny"; a question that could not be shown throws (PersonQuestion.js).

import { showQuestion } from "../desktop/PersonQuestion.js";
import { serverText } from "../desktop/serverText.js";

const ANSWERS = new Set(["deny", "once", "always"]);
const DEADLINE_MS = 60000;

/** @returns {(request: {appId, appName, permission, label, scopes}) => Promise<"deny"|"once"|"always">} */
export function createPermissionPrompter(appServer) {
  return async ({ appId, appName, label, scopes = [] }) => {
    const t = await serverText(appServer);
    const what = t(label);
    const ended = await showQuestion(appServer, {
      deadlineMs: DEADLINE_MS,
      props: {
        type: "choice", icon: "warning", humanOnly: true,
        title: t("Allow {app} to {what}?", { app: appName, what }),
        // The sites, folders or settings groups the app named: allowing covers these and no others.
        message: [scopes.length ? t("Only: {list}.", { list: scopes.join(", ") }) : null,
          t("{app} ({id}) is an app you installed. You can change this later in Settings, Apps.", { app: appName, id: appId })].filter(Boolean).join(" "),
        actions: [
          { id: "deny", label: t("Don't allow") },
          { id: "once", label: t("Allow once") },
          { id: "always", label: t("Always allow"), primary: true },
        ],
      },
    });
    return ended?.reason === "action" && ANSWERS.has(ended.action) ? ended.action : "deny";
  };
}
