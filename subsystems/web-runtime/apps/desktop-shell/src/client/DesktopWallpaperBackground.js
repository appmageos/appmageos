/**
 * The CSS `background` for a wallpaper setting (a URL string, a colour/gradient string, or a
 * {type, value, resolvedUrl} record) in the desktop's layout ("cover", "contain", "stretch", "center", "tile").
 * Shared by the desktop background and the workspace overview's cards so both show the same picture.
 * A generated "current-" wallpaper gets @stamp as a cache-busting query.
 */
export function wallpaperBackground(bg, layout = "cover", stamp = Date.now()) {
  if (!bg) return "";
  const isPaint = value => value.startsWith("#") || value.startsWith("rgb") || value.startsWith("linear-gradient");
  let url;
  if (typeof bg === "string") {
    if (isPaint(bg)) return bg;
    url = bg;
  } else {
    if (bg.type === "color" || bg.type === "gradient") return bg.value || "";
    url = bg.resolvedUrl || bg.value || "/assets/wallpaper.jpg";
  }
  const finalUrl = url.includes("current-") ? `${url}?t=${stamp}` : url;
  // "cover-top" and so on fill the screen too, and keep that side of the picture where it has to be cut.
  const keep = /^cover-(top|bottom|left|right)$/u.exec(layout)?.[1];
  const placement = keep ? `${keep}/cover no-repeat` : {
    cover: "center/cover no-repeat", contain: "center/contain no-repeat", stretch: "0% 0% / 100% 100% no-repeat",
    center: "center/auto no-repeat", tile: "left top/auto repeat"
  }[layout];
  return placement ? `url('${finalUrl}') ${placement}` : "";
}
