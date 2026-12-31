/** Only the original active tab can receive the user's one-shot decision. */
export async function confirmResubmission(app, { tabId, requestId, origin }) {
  let allow = false;
  let timer;
  try {
    if (tabId === app.activeTabId && app.omniboxComponent?.securityBadge) {
      const handle = await app._openBrowserPanel("resubmit", {
        anchorEl: app.omniboxComponent.securityBadge, placement: "bottom-start",
        // It takes the keyboard: Enter is its Cancel, not one more press of the button on the page.
        keyboard: "exclusive", dismissOnOutsideClick: true, props: { origin }
      });
      if (handle) timer = setTimeout(() => handle.close("expired"), 60000);
      const result = await handle?.closed;
      allow = app.activeTabId === tabId && result?.reason === "action" && result.action === "resubmit";
    }
  } catch {
    // An unavailable overlay must never submit the form.
  }
  clearTimeout(timer);
  app.bus.respondResubmission(requestId, tabId, allow);
}
