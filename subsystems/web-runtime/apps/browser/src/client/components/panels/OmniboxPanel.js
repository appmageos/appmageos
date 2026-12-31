/** Renders the omnibox URL/search suggestions dropdown. */
export class OmniboxPanel {
  constructor(host) {
    this.host = host;
  }

  render(props) {
    const { host } = this;

    const getSuggestionIcon = (icon) => {
      switch (icon) {
        case "clock-history":
        case "history":
          return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>`;
        case "star":
        case "bookmark":
          return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg>`;
        case "globe":
        case "link":
          return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>`;
        default:
          return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>`;
      }
    };

    for (const [index, item] of (props.items || []).entries()) {
      const isSelected = index === Number(props.selectedIndex);
      const row = host.el("button", "obtp-row");
      row.dataset.selected = String(isSelected);
      row.style.cursor = "pointer";

      const iconSpan = host.el("span");
      iconSpan.style.color = isSelected ? "var(--os-accent, #6366f1)" : "var(--os-text-muted, #94a3b8)";
      iconSpan.style.display = "inline-flex";
      iconSpan.style.alignItems = "center";
      iconSpan.style.flexShrink = "0";
      iconSpan.innerHTML = getSuggestionIcon(item.icon);

      const mainSpan = host.el("span", "obtp-row-main", { name: item.text || "" });
      if (isSelected) {
        mainSpan.style.fontWeight = "var(--os-weight-semibold, 600)";
      }

      row.append(iconSpan, mainSpan);

      if (item.hint) {
        const hintSpan = host.el("span", "obtp-row-hint", item.hint);
        hintSpan.style.marginInlineStart = "auto";
        row.append(hintSpan);
      }

      row.addEventListener("click", () => host.finish("select", { index, value: item.value }));
      host.container.append(row);
    }
  }
}
