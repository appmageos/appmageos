import { escapeHtml } from "@appmage/app-sdk";

/** One sentence above the buttons of DIALOG; an empty TEXT takes it away. FIELD is what has to be filled in: it gets the focus. */
export function sayInDialog(dialog, text, field = null) {
  const root = dialog.container;
  let said = root?.querySelector(".machines-dialog-said");
  if (!text) { said?.remove(); return; }
  if (!said) {
    said = document.createElement("p");
    said.className = "machines-dialog-said";
    said.setAttribute("role", "alert");
    root?.querySelector(".machines-modal-footer")?.before(said);
  }
  said.textContent = text;
  field?.focus();
}

/**
 * Do what BUTTON of DIALOG is for. The button says BUSY meanwhile. When it worked the dialog closes; when not, the reason stands
 * above the buttons, everything entered stays and the button works again. The reason used to be "Failed" on the button.
 */
export async function workInDialog(dialog, button, busy, work) {
  const label = button.innerHTML;
  sayInDialog(dialog, "");
  button.disabled = true;
  button.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;" aria-hidden="true"></span> ${escapeHtml(busy)}`;
  try {
    await work();
    dialog.close();
    return true;
  } catch (error) {
    dialog.log?.warn?.("A Machines dialog could not finish", { code: error?.code, message: error?.message });
    button.disabled = false;
    button.innerHTML = label;
    sayInDialog(dialog, dialog.app.refusal(error));
    return false;
  }
}

/** What SPEC, a new app container, opens on this computer beyond its folders: one sentence for each, for the question before it is made. */
export function opensComputer(spec, t) {
  const said = (spec.devices || []).map(({ path }) => t("Its programs can use the device {path} and everything that is on it.", { path }));
  if (spec.networkMode === "host") said.push(t("Its programs use this computer's own network. They reach what is meant for this computer only, and others on the network can reach them."));
  else {
    const open = (spec.ports || []).filter(port => port.openToNetwork).map(port => port.host);
    if (open.length) said.push(t("Others on your network can reach its programs through port {ports}.", { ports: open.join(", ") }));
  }
  return said;
}
