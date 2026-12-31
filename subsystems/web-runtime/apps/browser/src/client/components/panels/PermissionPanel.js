import { permissionLabel } from "./PermissionKinds.js";

/** Renders the anchored, non-modal "site wants to..." permission popover. */
export class PermissionPanel {
  constructor(host) {
    this.host = host;
  }

  render(props) {
    const { host } = this;
    // A site by its host; a page from a file by the file's name.
    const origin = (() => {
      try {
        const url = new URL(props.origin || "");
        return url.host || decodeURIComponent(url.pathname.split("/").pop());
      } catch { return props.origin || ""; }
    })();

    // Icon map for common permissions
    const getPermIcon = (kind) => {
      switch (kind) {
        case "microphone":
          return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>`;
        case "camera":
          return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path><circle cx="12" cy="13" r="4"></circle></svg>`;
        case "geolocation":
        case "location":
          return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a8 8 0 0 0-8 8c0 5.25 8 12 8 12s8-6.75 8-12a8 8 0 0 0-8-8z"></path><circle cx="12" cy="10" r="3"></circle></svg>`;
        case "notifications":
          return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>`;
        default:
          return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;
      }
    };

    const header = host.el("div", "obtp-title");
    const iconWrapper = host.el("span");
    iconWrapper.style.color = "var(--os-accent, #6366f1)";
    iconWrapper.style.display = "inline-flex";
    iconWrapper.style.alignItems = "center";
    iconWrapper.innerHTML = getPermIcon(props.permKind);

    const titleText = host.el("div");
    titleText.style.display = "flex";
    titleText.style.flexDirection = "column";
    titleText.style.gap = "2px";

    const originBadge = host.el("span", null, origin);
    originBadge.style.fontWeight = "var(--os-weight-bold, 700)";
    originBadge.style.fontSize = "var(--os-text-base, 14.5px)";
    originBadge.style.color = "var(--os-text-primary)";

    const promptText = host.el("span", "obtp-row-hint", props.permKind === "app-link"
      ? host.t("wants to open a link in another app") : host.t(`wants to ${permissionLabel(host.t.bind(host), props.permKind)}`));
    promptText.style.fontSize = "var(--os-text-sm, 12.5px)";

    titleText.append(originBadge, promptText);
    if (props.hosts?.length) {
      const from = host.el("bdi", "obtp-row-hint", props.hosts.join(", "));
      from.style.fontSize = "var(--os-text-sm, 12.5px)";
      from.style.overflowWrap = "anywhere";
      titleText.append(from);
    }
    header.append(iconWrapper, titleText);
    host.container.append(header);

    const actions = host.el("div", "obtp-actions");
    actions.append(
      host.button("obtp-btn", host.t("Block"), () => host.finish("deny")),
      host.button("obtp-btn obtp-btn-primary", host.t("Allow"), () => host.finish("allow"))
    );
    host.container.append(actions);
  }
}
