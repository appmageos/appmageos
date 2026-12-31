// What a person opened from the desktop and did not get is said, wherever they opened it. The launcher and a menu are
// already closed when a start fails, so it is a notification and not a line in them (a click used to end in nothing).

/** Say something that went wrong, as a notification. OWNER: a desktop component (rpc, t, log). */
export function tellPerson(owner, { title, text, category }) {
  return owner.rpc("NotificationRpc.receiveNotification", { notif: { title, text, icon: "bi-exclamation-triangle", category } })
    .catch((failure) => owner.log?.warn?.("The failure could not be shown", { error: failure?.message }));
}

/** Tell the person that NAME did not open. OWNER: a desktop component (rpc, t, log). KIND: "app" or "file". */
export function tellOpenFailed(owner, name, error, kind = "app") {
  owner.log?.warn?.("Something the person opened did not open", { kind, code: error?.code || null, error: error?.message });
  return tellPerson(owner, {
    title: owner.t("Couldn't open {name}", { name: name || owner.t(kind === "file" ? "File" : "App") }),
    text: owner.t(kind === "file" ? "The file may have been moved or deleted, or no app can open it." : "It didn't start. Try again in a moment."),
    category: "open-failed",
  });
}

/** Run START, which opens NAME. A refusal ({ success: false }) and an error are told to the person; both give null. */
export async function openOrTell(owner, name, start, kind = "app") {
  try {
    const result = await start();
    if (result?.success === false) throw Object.assign(new Error(result.error || "The start was refused"), { code: result.code || "LAUNCH_FAILED" });
    return result ?? { success: true };
  } catch (error) {
    await tellOpenFailed(owner, name, error, kind);
    return null;
  }
}
