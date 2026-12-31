import { PersonError } from "../../OperationError.js";
import { escapeHtml } from "@appmage/app-sdk";
// A picture that fills a screen of another shape loses a part of it: which side stays.
const KEEP_SIDES = [["top", "Fill, keep the top"], ["bottom", "Fill, keep the bottom"], ["left", "Fill, keep the left side"], ["right", "Fill, keep the right side"]];
const keepOptions = (shell, layout) => KEEP_SIDES.map(([side, label]) => `<option value="cover-${side}" data-i18n="${label}" ${layout === `cover-${side}` ? "selected" : ""}>${shell.t(label)}</option>`).join("");

const COLORS = ["#1e1e2e", "#0f0f15", "#2d3250", "#352f44", "#222831", "#1a1a1a", "#424769", "#f07e56"];
const GRADIENTS = [
  "linear-gradient(135deg, #f07e56 0%, #e05a36 100%)",
  "linear-gradient(135deg, #1f4068 0%, #162447 100%)",
  "linear-gradient(135deg, #0f2027 0%, #203a43 50%, #2c5364 100%)",
  "linear-gradient(135deg, #3a1c71 0%, #d76d77 50%, #ffaf7b 100%)",
  "linear-gradient(135deg, #111111 0%, #2c3e50 100%)"
];
/** Whether VALUE is of the kind TYPE shows. Following the style and changing pictures bring their own. */
const FITS = {
  color: (value) => /^#[0-9a-f]{3,8}$/iu.test(value),
  gradient: (value) => /^[a-z-]*gradient\(/iu.test(value),
  image: (value) => Boolean(value) && !FITS.color(value) && !FITS.gradient(value)
};

/**
 * Another tab of the background: each kind gets back what it had while the page is open (KEPT), else its first choice. A
 * colour is no picture: sent as one it was refused, and nobody came back from a colour to the pictures.
 */
export function switchBackground(config, type, kept, picture) {
  kept[config.type || "image"] = config.value;
  if ((config.type || "image") === "image") delete kept.theme; // a picture was chosen since
  if (type === "image" && (config.type === "theme" || kept.theme !== undefined)) type = "theme"; // the Image tab keeps "follow the style"
  config.type = type;
  if (type === "theme") config.value = kept.theme ?? "";
  else if (FITS[type] && !FITS[type](config.value || "")) config.value = FITS[type](kept[type] || "") ? kept[type] : { color: COLORS[0], gradient: GRADIENTS[0], image: picture }[type];
}

/**
 * BackgroundSelector.js
 * Modular, theme-native background selector supporting images, solid colors,
 * gradients, and dynamic providers (Wallhaven, Bing, NASA, etc.) with real-time preview.
 */
/** Save the background of TARGET (desktop, login). A picture that can't be opened is said, not "Saved". */
export async function saveBackground(shell, target, config) {
  try {
    await shell.rpc("WallpaperRpc.saveBackgroundSettings", { target, config });
  } catch (error) {
    shell.log?.warn?.("Background not saved", { target, code: error?.code, error: error?.message });
    throw new PersonError(shell.t(error?.code === "WALLPAPER_UNREADABLE" ? "This picture could not be opened. Check where it is." : "Could not save that change."));
  }
}

export class BackgroundSelector {
  constructor(config = {}) {
    this.target = config.target || "desktop";
  }

  /**
   * @param {object} [options]
   * @param {Array} [options.sets] the styles' wallpaper sets (ThemeRpc.listWallpaperSets), the active style's first
   * @param {object} [options.follow] what Follow theme shows now (WallpaperRpc.getWallpapers desktopFollow, themes spec §4.1)
   */
  render(shell, container, initialConfig = {}, { sets = [], follow = null } = {}) {
    const target = this.target;
    this.follow = follow;
    // Follow theme is the person's desktop only; the login screen has no person's style.
    const canFollow = target === "desktop";
    this.sets = Array.isArray(sets) ? sets.filter((set) => Array.isArray(set?.items) && set.items.length) : [];
    // The small pictures the tiles and preview show (themes spec §3.1); never the full-size picture.
    this.thumbs = new Map(this.sets.flatMap((set) => set.items.filter((item) => item.thumb).map((item) => [item.url, item.thumb])));
    let bgConfig = initialConfig;
    if (!bgConfig || typeof bgConfig !== "object") {
      // The default is dynamic and follows the style (themes spec §4.1).
      bgConfig = canFollow ? { type: "dynamic", value: "", dynamicConfig: { source: "theme" } } : { type: "theme", value: "" };
    }
    if (!bgConfig.dynamicConfig) {
      bgConfig.dynamicConfig = {};
    }
    const dc = bgConfig.dynamicConfig;
    if (!dc.source || (dc.source === "theme" && !canFollow)) dc.source = canFollow ? "theme" : "wallhaven";
    if (!dc.folderPath) dc.folderPath = "/usr/share/backgrounds";
    // Follow theme: no interval of the person's own means the style's (themes spec §4.1). The other
    // sources rotate at most once a day (WallpaperService.MIN_ROTATION_MS); offer only what it honours.
    if (dc.source !== "theme" && !(Number(dc.intervalMs) >= 86400000)) dc.intervalMs = 86400000;
    if (!dc.categories) dc.categories = "111";
    if (!dc.query) dc.query = "";
    if (!dc.queryTags) dc.queryTags = [];
    dc.purity = "100"; // safe for work only
    if (!dc.sorting) dc.sorting = "random";
    if (!dc.topRange) dc.topRange = "1M";
    if (!dc.ratios) dc.ratios = "16x9";
    if (!bgConfig.layout) bgConfig.layout = "cover";

    const type = bgConfig.type || "image";
    // "theme" (follow the style, themes spec §4) shows on the Image tab with "Use the style's wallpaper" on.
    const tab = type === "theme" ? "image" : type;
    const following = type === "theme";
    const value = bgConfig.value || (following ? "" : "/assets/wallpaper.jpg");

    // One source: the pictures the styles carry, the active style's set first (no hard-coded list).
    const presets = this.sets.flatMap((set) => set.items.map((item) => item.url));
    const activeSet = this.sets.find((set) => set.active) || null;
    const followItem = following ? (activeSet?.items.find((item) => item.id === value) || activeSet?.items[0] || null) : null;
    const isSelected = (set, item) => (following ? Boolean(set.active) && item.id === followItem?.id : value === item.url);

    const screenWidth = typeof window !== "undefined" && window.screen?.width ? window.screen.width : 1920;
    const screenHeight = typeof window !== "undefined" && window.screen?.height ? window.screen.height : 1080;
    const screenRatio = screenWidth / screenHeight;
    const previewWidth = Math.round(180 * screenRatio);

    container.innerHTML = `
      <div class="background-selector-container" style="display: flex; flex-direction: column; gap: 20px; align-items: stretch; width: 100%;">
        <div class="preview-screen" style="height: 180px; width: ${previewWidth}px; max-width: 100%; border-radius: var(--os-radius-md); border: 2px solid var(--os-border-color, var(--bs-border-color)); display: flex; align-items: center; justify-content: center; position: relative; overflow: hidden; background: var(--os-surface-0, #000); margin: 0 auto; box-shadow: 0 8px 24px color-mix(in srgb, var(--os-shadow-color) 25%, transparent); transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);">
          <div class="preview-bg" style="position: absolute; inset: 0; transition: background var(--os-motion-duration-slow) var(--os-motion-easing-standard);"></div>
          <div class="preview-mock-ui" style="position: relative; color: var(--os-on-color); text-shadow: 0 2px 4px color-mix(in srgb, var(--os-shadow-color) 60%, transparent); font-weight: bold; font-size: var(--os-text-lg); pointer-events: none; display: flex; flex-direction: column; align-items: center; gap: 4px;">
            <span class="preview-time" style="font-size: calc(var(--os-text-base) * 1.714);">10:14</span>
            <span data-i18n="AppMageOS" style="font-size: var(--os-text-2xs); font-weight: 500; opacity: 0.85;">${shell.t("AppMageOS")}</span>
          </div>
        </div>

        <div class="bg-type-tabs" style="display: flex; background: var(--os-surface-2, var(--bs-tertiary-bg)); padding: 4px; border-radius: var(--os-radius-sm); border: 1px solid var(--os-border-color, var(--bs-border-color)); align-self: center; gap: 4px;">
          <button class="bg-type-tab ${tab === 'image' ? 'active' : ''}" data-type="image" data-i18n="Image" style="border: none; background: ${tab === 'image' ? 'var(--os-accent, var(--bs-primary))' : 'transparent'}; color: ${tab === 'image' ? 'var(--bs-primary-contrast, #fff)' : 'var(--os-text-primary, var(--bs-body-color))'}; padding: 6px 16px; border-radius: var(--os-radius-sm); cursor: pointer; font-weight: 600; font-size: var(--os-text-sm);">${shell.t("Image")}</button>
          <button class="bg-type-tab ${tab === 'color' ? 'active' : ''}" data-type="color" data-i18n="Color" style="border: none; background: ${tab === 'color' ? 'var(--os-accent, var(--bs-primary))' : 'transparent'}; color: ${tab === 'color' ? 'var(--bs-primary-contrast, #fff)' : 'var(--os-text-primary, var(--bs-body-color))'}; padding: 6px 16px; border-radius: var(--os-radius-sm); cursor: pointer; font-weight: 600; font-size: var(--os-text-sm);">${shell.t("Color")}</button>
          <button class="bg-type-tab ${tab === 'gradient' ? 'active' : ''}" data-type="gradient" data-i18n="Gradient" style="border: none; background: ${tab === 'gradient' ? 'var(--os-accent, var(--bs-primary))' : 'transparent'}; color: ${tab === 'gradient' ? 'var(--bs-primary-contrast, #fff)' : 'var(--os-text-primary, var(--bs-body-color))'}; padding: 6px 16px; border-radius: var(--os-radius-sm); cursor: pointer; font-weight: 600; font-size: var(--os-text-sm);">${shell.t("Gradient")}</button>
          <button class="bg-type-tab ${tab === 'dynamic' ? 'active' : ''}" data-type="dynamic" data-i18n="Dynamic" style="border: none; background: ${tab === 'dynamic' ? 'var(--os-accent, var(--bs-primary))' : 'transparent'}; color: ${tab === 'dynamic' ? 'var(--bs-primary-contrast, #fff)' : 'var(--os-text-primary, var(--bs-body-color))'}; padding: 6px 16px; border-radius: var(--os-radius-sm); cursor: pointer; font-weight: 600; font-size: var(--os-text-sm);">${shell.t("Dynamic")}</button>
        </div>

        <div class="bg-panel" id="bg-panel-image-${escapeHtml(target)}" style="display: ${tab === 'image' ? 'block' : 'none'};">
          <label class="settings-row bg-follow-style" style="margin-bottom: 12px; display: flex; align-items: center; justify-content: space-between; gap: 12px; cursor: pointer;">
            <span data-i18n="${target === "login" ? "Use the default wallpaper" : "Use the style's wallpaper (changes with the style)"}">${shell.t(target === "login" ? "Use the default wallpaper" : "Use the style's wallpaper (changes with the style)")}</span>
            <input type="checkbox" class="form-check-input" id="bg-follow-style-${escapeHtml(target)}" ${following ? "checked" : ""}>
          </label>
          ${this.sets.map((set, index) => `
            <h4 class="bg-set-title" ${index === 0 && set.active ? 'data-i18n="Style wallpapers"' : 'data-i18n-skip'} style="font-size: var(--os-text-sm); margin: 0 0 10px; color: var(--os-text-secondary, var(--bs-secondary-color));">${index === 0 && set.active ? shell.t("Style wallpapers") : escapeHtml(set.name)}</h4>
            <div class="preset-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(100px, 1fr)); gap: 10px; margin-bottom: 16px;">
              ${set.items.map((item) => `
                <button type="button" class="preset-item preset-image ${isSelected(set, item) ? 'selected' : ''}" data-val="${escapeHtml(item.url)}" data-item="${escapeHtml(item.id)}" data-follow="${set.active && target !== "login" ? "1" : ""}" title="${escapeHtml(shell.t(item.name))}" data-i18n-title="${escapeHtml(item.name)}" aria-label="${escapeHtml(shell.t(item.name))}" data-i18n-aria-label="${escapeHtml(item.name)}" style="height: 60px; padding: 0; overflow: hidden; border-radius: var(--os-radius-sm); cursor: pointer; background: var(--os-surface-2, var(--bs-tertiary-bg)); border: 2px solid ${isSelected(set, item) ? 'var(--os-accent, var(--bs-primary))' : 'transparent'}; box-shadow: 0 2px 5px color-mix(in srgb, var(--os-shadow-color) 15%, transparent);"><img class="preset-thumb" src="${escapeHtml(item.thumb || item.url)}" alt="" loading="lazy" decoding="async" width="160" height="90" draggable="false" style="display: block; width: 100%; height: 100%; object-fit: cover; pointer-events: none;"></button>
              `).join("")}
            </div>
          `).join("")}
          <div class="settings-row" style="margin-bottom: 12px;">
            <span data-i18n="Custom Image Path / URL">${shell.t("Custom Image Path / URL")}</span>
            <input class="settings-input theme-input" id="custom-image-path-${escapeHtml(target)}" type="text" value="${following || presets.includes(value) ? '' : escapeHtml(value)}" data-i18n-placeholder="e.g. ~/Pictures/my_bg.jpg" placeholder="${shell.t("e.g. ~/Pictures/my_bg.jpg")}" style="max-width: 320px;">
          </div>
          <div class="settings-row">
            <span data-i18n="Layout Style">${shell.t("Layout Style")}</span>
            <select class="settings-select form-select" id="bg-layout-${escapeHtml(target)}" style="max-width: 200px;">
              <option value="cover" data-i18n="Fill / Cover" ${bgConfig.layout === 'cover' ? 'selected' : ''}>${shell.t("Fill / Cover")}</option>
              ${keepOptions(shell, bgConfig.layout)}
              <option value="contain" data-i18n="Fit / Contain" ${bgConfig.layout === 'contain' ? 'selected' : ''}>${shell.t("Fit / Contain")}</option>
              <option value="stretch" data-i18n="Stretch" ${bgConfig.layout === 'stretch' ? 'selected' : ''}>${shell.t("Stretch")}</option>
              <option value="center" data-i18n="Center" ${bgConfig.layout === 'center' ? 'selected' : ''}>${shell.t("Center")}</option>
              <option value="tile" data-i18n="Tile" ${bgConfig.layout === 'tile' ? 'selected' : ''}>${shell.t("Tile")}</option>
            </select>
          </div>
        </div>

        <div class="bg-panel" id="bg-panel-color-${escapeHtml(target)}" style="display: ${tab === 'color' ? 'block' : 'none'};">
          <h4 data-i18n="Select Curated Color" style="font-size: var(--os-text-sm); margin: 0 0 10px; color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Select Curated Color")}</h4>
          <div class="preset-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(50px, 1fr)); gap: 10px; margin-bottom: 16px;">
            ${COLORS.map((col, index) => `
              <button type="button" class="preset-item preset-color ${value === col ? 'selected' : ''}" data-val="${col}" aria-label="${escapeHtml(shell.t("Color {n}", { n: index + 1 }))}" style="height: 40px; border-radius: var(--os-radius-sm); cursor: pointer; background: ${col}; border: 2px solid ${value === col ? 'var(--os-accent, var(--bs-primary))' : 'transparent'}; padding: 0;"></button>
            `).join("")}
          </div>
          <div class="settings-row" style="display: flex; align-items: center; justify-content: space-between;">
            <span data-i18n="Custom Color Picker">${shell.t("Custom Color Picker")}</span>
            <input type="color" id="custom-color-picker-${escapeHtml(target)}" value="${escapeHtml(COLORS.includes(value) ? '#1e1e2e' : (value.startsWith('#') ? value : '#1e1e2e'))}" style="border: 1px solid var(--os-border-color, var(--bs-border-color)); background: transparent; padding: 2px; border-radius: var(--os-radius-sm); width: 44px; height: 32px; cursor: pointer;">
          </div>
        </div>

        <div class="bg-panel" id="bg-panel-gradient-${escapeHtml(target)}" style="display: ${tab === 'gradient' ? 'block' : 'none'};">
          <h4 data-i18n="Select Curated Gradient" style="font-size: var(--os-text-sm); margin: 0 0 10px; color: var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Select Curated Gradient")}</h4>
          <div class="preset-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 10px; margin-bottom: 16px;">
            ${GRADIENTS.map((grad, index) => `
              <button type="button" class="preset-item preset-gradient ${value === grad ? 'selected' : ''}" data-val="${grad}" aria-label="${escapeHtml(shell.t("Gradient {n}", { n: index + 1 }))}" style="height: 50px; border-radius: var(--os-radius-sm); cursor: pointer; background: ${grad}; border: 2px solid ${value === grad ? 'var(--os-accent, var(--bs-primary))' : 'transparent'}; padding: 0;"></button>
            `).join("")}
          </div>
          <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 10px;">
            <span data-i18n="Custom Gradient Creator" style="font-weight: 600;">${shell.t("Custom Gradient Creator")}</span>
            <div style="display: flex; gap: 10px; align-items: center;">
              <select class="settings-select form-select" id="grad-direction-${escapeHtml(target)}" style="padding: 6px 12px; border-radius: var(--os-radius-sm); max-width: 180px;">
                <option value="135deg" data-i18n="Diagonal (135°)">${shell.t("Diagonal (135°)")}</option>
                <option value="90deg" data-i18n="Horizontal (90°)">${shell.t("Horizontal (90°)")}</option>
                <option value="180deg" data-i18n="Vertical (180°)">${shell.t("Vertical (180°)")}</option>
                <option value="45deg" data-i18n="Diagonal Flipped (45°)">${shell.t("Diagonal Flipped (45°)")}</option>
              </select>
              <input type="color" id="grad-color-1-${escapeHtml(target)}" value="#3a1c71" style="border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-sm); width: 40px; height: 32px; cursor: pointer;">
              <input type="color" id="grad-color-2-${escapeHtml(target)}" value="#ffaf7b" style="border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-sm); width: 40px; height: 32px; cursor: pointer;">
              <button class="settings-btn settings-btn-primary" id="btn-apply-custom-grad-${escapeHtml(target)}" data-i18n="Create" style="height: 32px;">${shell.t("Create")}</button>
            </div>
          </div>
        </div>

        <div class="bg-panel" id="bg-panel-dynamic-${escapeHtml(target)}" style="display: ${tab === 'dynamic' ? 'block' : 'none'};">
          <div class="settings-row" style="margin-bottom: 12px;">
            <span data-i18n="Source Provider">${shell.t("Source Provider")}</span>
            <select class="settings-select form-select" id="dyn-source-${escapeHtml(target)}" style="max-width: 220px;">
              ${canFollow ? `<option value="theme" data-i18n="Follow theme" ${bgConfig.dynamicConfig.source === 'theme' ? 'selected' : ''}>${shell.t("Follow theme")}</option>` : ""}
              <option value="wallhaven" data-i18n="Wallhaven" ${bgConfig.dynamicConfig.source === 'wallhaven' ? 'selected' : ''}>${shell.t("Wallhaven")}</option>
              <option value="bing" data-i18n="Bing Image of the Day" ${bgConfig.dynamicConfig.source === 'bing' ? 'selected' : ''}>${shell.t("Bing Image of the Day")}</option>
              <option value="nasa" data-i18n="NASA APOD" ${bgConfig.dynamicConfig.source === 'nasa' ? 'selected' : ''}>${shell.t("NASA APOD")}</option>
              <option value="picsum" data-i18n="Lorem Picsum (Random)" ${bgConfig.dynamicConfig.source === 'picsum' ? 'selected' : ''}>${shell.t("Lorem Picsum (Random)")}</option>
              <option value="folder" data-i18n="Local Folder" ${bgConfig.dynamicConfig.source === 'folder' ? 'selected' : ''}>${shell.t("Local Folder")}</option>
            </select>
          </div>

          <div class="dyn-subpanel" id="dyn-sub-theme-${escapeHtml(target)}" style="display: ${bgConfig.dynamicConfig.source === 'theme' ? 'block' : 'none'}; margin-bottom: 12px;">
            <p class="settings-hint bg-follow-status" id="bg-follow-status-${escapeHtml(target)}" role="status" style="margin: 0; font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${escapeHtml(this.followStatus(shell))}</p>
          </div>

          <div class="dyn-subpanel" id="dyn-sub-wallhaven-${escapeHtml(target)}" style="display: ${bgConfig.dynamicConfig.source === 'wallhaven' ? 'block' : 'none'}; margin-bottom: 12px;">
            <div class="settings-row" style="margin-bottom: 8px;">
              <span data-i18n="Categories">${shell.t("Categories")}</span>
              <div style="display: flex; gap: 12px;">
                <label style="display: flex; align-items: center; gap: 6px; font-size: var(--os-text-sm);"><input type="checkbox" class="wh-cat-${escapeHtml(target)}" data-index="0" ${bgConfig.dynamicConfig.categories[0] === '1' ? 'checked' : ''}> <span data-i18n="General">${shell.t("General")}</span></label>
                <label style="display: flex; align-items: center; gap: 6px; font-size: var(--os-text-sm);"><input type="checkbox" class="wh-cat-${escapeHtml(target)}" data-index="1" ${bgConfig.dynamicConfig.categories[1] === '1' ? 'checked' : ''}> <span data-i18n="Anime">${shell.t("Anime")}</span></label>
                <label style="display: flex; align-items: center; gap: 6px; font-size: var(--os-text-sm);"><input type="checkbox" class="wh-cat-${escapeHtml(target)}" data-index="2" ${bgConfig.dynamicConfig.categories[2] === '1' ? 'checked' : ''}> <span data-i18n="People">${shell.t("People")}</span></label>
              </div>
            </div>


            <div class="settings-row" style="margin-bottom: 8px;">
              <span data-i18n="Sort Order">${shell.t("Sort Order")}</span>
              <select class="settings-select form-select" id="wh-sorting-${escapeHtml(target)}" style="max-width: 200px;">
                <option value="random" data-i18n="Random" ${bgConfig.dynamicConfig.sorting === 'random' ? 'selected' : ''}>${shell.t("Random")}</option>
                <option value="relevance" data-i18n="Relevance" ${bgConfig.dynamicConfig.sorting === 'relevance' ? 'selected' : ''}>${shell.t("Relevance")}</option>
                <option value="views" data-i18n="Views" ${bgConfig.dynamicConfig.sorting === 'views' ? 'selected' : ''}>${shell.t("Views")}</option>
                <option value="favorites" data-i18n="Favorites" ${bgConfig.dynamicConfig.sorting === 'favorites' ? 'selected' : ''}>${shell.t("Favorites")}</option>
                <option value="toplist" data-i18n="Toplist" ${bgConfig.dynamicConfig.sorting === 'toplist' ? 'selected' : ''}>${shell.t("Toplist")}</option>
                <option value="date_added" data-i18n="Date Added" ${bgConfig.dynamicConfig.sorting === 'date_added' ? 'selected' : ''}>${shell.t("Date Added")}</option>
              </select>
            </div>

            <div class="settings-row" id="wh-toprange-row-${escapeHtml(target)}" style="margin-bottom: 8px; display: ${bgConfig.dynamicConfig.sorting === 'toplist' ? 'flex' : 'none'};">
              <span data-i18n="Toplist Range">${shell.t("Toplist Range")}</span>
              <select class="settings-select form-select" id="wh-toprange-${escapeHtml(target)}" style="max-width: 200px;">
                <option value="1d" data-i18n="1 Day" ${bgConfig.dynamicConfig.topRange === '1d' ? 'selected' : ''}>${shell.t("1 Day")}</option>
                <option value="3d" data-i18n="3 Days" ${bgConfig.dynamicConfig.topRange === '3d' ? 'selected' : ''}>${shell.t("3 Days")}</option>
                <option value="1w" data-i18n="1 Week" ${bgConfig.dynamicConfig.topRange === '1w' ? 'selected' : ''}>${shell.t("1 Week")}</option>
                <option value="1M" data-i18n="1 Month" ${bgConfig.dynamicConfig.topRange === '1M' ? 'selected' : ''}>${shell.t("1 Month")}</option>
                <option value="3M" data-i18n="3 Months" ${bgConfig.dynamicConfig.topRange === '3M' ? 'selected' : ''}>${shell.t("3 Months")}</option>
                <option value="6M" data-i18n="6 Months" ${bgConfig.dynamicConfig.topRange === '6M' ? 'selected' : ''}>${shell.t("6 Months")}</option>
                <option value="1y" data-i18n="1 Year" ${bgConfig.dynamicConfig.topRange === '1y' ? 'selected' : ''}>${shell.t("1 Year")}</option>
              </select>
            </div>

            <div class="settings-row" style="margin-bottom: 8px;">
              <span data-i18n="Aspect Ratio">${shell.t("Aspect Ratio")}</span>
              <select class="settings-select form-select" id="wh-ratios-${escapeHtml(target)}" style="max-width: 200px;">
                <option value="16x9" data-i18n="16:9 (Standard Widescreen)" ${bgConfig.dynamicConfig.ratios === '16x9' ? 'selected' : ''}>${shell.t("16:9 (Standard Widescreen)")}</option>
                <option value="16x10" data-i18n="16:10" ${bgConfig.dynamicConfig.ratios === '16x10' ? 'selected' : ''}>${shell.t("16:10")}</option>
                <option value="21x9" data-i18n="21:9 (Ultra-wide)" ${bgConfig.dynamicConfig.ratios === '21x9' ? 'selected' : ''}>${shell.t("21:9 (Ultra-wide)")}</option>
                <option value="32x9" data-i18n="32:9 (Super Ultra-wide)" ${bgConfig.dynamicConfig.ratios === '32x9' ? 'selected' : ''}>${shell.t("32:9 (Super Ultra-wide)")}</option>
                <option value="all" data-i18n="All Aspect Ratios" ${bgConfig.dynamicConfig.ratios === 'all' ? 'selected' : ''}>${shell.t("All Aspect Ratios")}</option>
              </select>
            </div>

            <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 8px;">
              <span data-i18n="Search query tags" style="font-weight: 600;">${shell.t("Search query tags")}</span>
              <div class="tag-chips-container" id="bg-tags-container-${escapeHtml(target)}" style="display: flex; flex-wrap: wrap; gap: 6px;"></div>
              <input class="settings-input theme-input" id="bg-tag-input-${escapeHtml(target)}" type="text" data-i18n-placeholder="Type search tag (e.g. nature) and press Enter" placeholder="Type search tag (e.g. nature) and press Enter" style="width: 100%;">
              
              <span data-i18n="Quick Add Suggestion Tags:" style="font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-top: 4px;">${shell.t("Quick Add Suggestion Tags:")}</span>
              <div class="suggested-tags-container" style="display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px;">
                ${["nature", "cyberpunk", "space", "minimalism", "landscape", "sci-fi", "fantasy", "abstract", "cityscape", "cars", "sunset", "mountains", "ocean"].map(tag => `
                  <button class="settings-btn suggested-tag-pill-${escapeHtml(target)}" data-tag="${tag}" style="padding: 2px 10px; font-size: var(--os-text-2xs); height: 26px; border-radius: var(--os-radius-md);">+ ${tag}</button>
                `).join("")}
              </div>
            </div>
          </div>

          <div class="dyn-subpanel" id="dyn-sub-folder-${escapeHtml(target)}" style="display: ${bgConfig.dynamicConfig.source === 'folder' ? 'block' : 'none'}; margin-bottom: 12px;">
            <div class="settings-row">
              <span data-i18n="Local Directory Path">${shell.t("Local Directory Path")}</span>
              <input class="settings-input theme-input" id="dyn-folder-path-${escapeHtml(target)}" type="text" value="${escapeHtml(bgConfig.dynamicConfig.folderPath || '/usr/share/backgrounds')}" style="max-width: 320px;">
            </div>
          </div>

          <div class="settings-row" style="margin-top: 10px; margin-bottom: 12px; gap: 8px;">
            <span data-i18n="Rotation Interval">${shell.t("Rotation Interval")}</span>
            <span style="display: flex; gap: 8px; align-items: center;">
              <select class="settings-select form-select" id="dyn-interval-${escapeHtml(target)}" style="max-width: 220px;">${this.intervalOptions(shell, bgConfig.dynamicConfig)}</select>
              <button type="button" class="settings-btn" id="dyn-interval-reset-${escapeHtml(target)}" data-i18n="Use the theme's interval" style="display: ${this.showIntervalReset(bgConfig.dynamicConfig) ? 'inline-flex' : 'none'}; height: 32px;">${shell.t("Use the theme's interval")}</button>
            </span>
          </div>

          <div class="settings-row">
            <span data-i18n="Layout Style">${shell.t("Layout Style")}</span>
            <select class="settings-select form-select" id="dyn-layout-${escapeHtml(target)}" style="max-width: 200px;">
              <option value="cover" data-i18n="Fill / Cover" ${bgConfig.layout === 'cover' ? 'selected' : ''}>${shell.t("Fill / Cover")}</option>
              ${keepOptions(shell, bgConfig.layout)}
              <option value="contain" data-i18n="Fit / Contain" ${bgConfig.layout === 'contain' ? 'selected' : ''}>${shell.t("Fit / Contain")}</option>
              <option value="stretch" data-i18n="Stretch" ${bgConfig.layout === 'stretch' ? 'selected' : ''}>${shell.t("Stretch")}</option>
              <option value="center" data-i18n="Center" ${bgConfig.layout === 'center' ? 'selected' : ''}>${shell.t("Center")}</option>
              <option value="tile" data-i18n="Tile" ${bgConfig.layout === 'tile' ? 'selected' : ''}>${shell.t("Tile")}</option>
            </select>
          </div>
        </div>
      </div>
    `;

    this.bindEvents(shell, container, bgConfig);
    return bgConfig;
  }

  /** A duration for people: "15 min", "1 hour", "1 day" (translated). */
  static durationLabel(shell, ms) {
    const minutes = Math.round(Number(ms) / 60000);
    if (minutes >= 1440 && minutes % 1440 === 0) return minutes === 1440 ? shell.t("1 day") : minutes === 10080 ? shell.t("1 week") : shell.t("{n} days", { n: minutes / 1440 });
    if (minutes >= 60 && minutes % 60 === 0) return minutes === 60 ? shell.t("1 hour") : shell.t("{n} hours", { n: minutes / 60 });
    return shell.t("{n} min", { n: minutes });
  }

  /**
   * The interval choices (themes spec §4.1). Follow theme: first the style's (or the OS default)
   * interval, which is what applies when the person picks none, then fixed choices; a style with an
   * online provider changes at most once a day. Other online sources: 1 day or 1 week.
   */
  intervalOptions(shell, dc) {
    const follow = dc.source === "theme";
    const online = !follow || Boolean(this.follow?.provider);
    const own = Number(dc.intervalMs) > 0 ? String(dc.intervalMs) : "";
    const choices = online ? [86400000, 604800000] : [600000, 900000, 1800000, 3600000, 10800000, 86400000, 604800000];
    const out = [];
    if (follow) {
      const applies = this.follow?.interval || null;
      const fromTheme = applies && applies.from !== "you" ? applies : null;
      const label = fromTheme
        ? shell.t(fromTheme.from === "theme" ? "From theme: {time}" : "Default: {time}", { time: BackgroundSelector.durationLabel(shell, fromTheme.ms) })
        : shell.t("From theme");
      out.push(`<option value="" data-i18n-skip ${own ? "" : "selected"}>${label}</option>`);
    }
    for (const ms of choices) out.push(`<option value="${ms}" data-i18n-skip ${own === String(ms) ? "selected" : ""}>${BackgroundSelector.durationLabel(shell, ms)}</option>`);
    if (own && !choices.map(String).includes(own)) out.push(`<option value="${escapeHtml(own)}" data-i18n-skip selected>${BackgroundSelector.durationLabel(shell, own)}</option>`);
    return out.join("");
  }

  showIntervalReset(dc) {
    return dc.source === "theme" && Number(dc.intervalMs) > 0;
  }

  /**
   * What Follow theme does now, in words (themes spec §4.1): how many of the style's pictures it
   * cycles in this mode, or the style's online provider, and when offline that the style's own
   * pictures show until the connection is back.
   */
  followStatus(shell) {
    const f = this.follow;
    if (!f) return shell.t("Cycles the active theme's wallpapers, matching light or dark mode.");
    const modeName = f.mode === "light" ? shell.t("light mode") : shell.t("dark mode");
    const providerName = { bing: "Bing Image of the Day", nasa: "NASA APOD", wallhaven: "Wallhaven", picsum: "Lorem Picsum (Random)" }[f.provider?.source] || "";
    if (f.provider && f.offline) return shell.t("Offline: showing the theme's own pictures until the connection is back.");
    if (f.provider && f.showing === "provider") return shell.t("This theme's pictures come from {provider}: one download a day, about 1 MB.", { provider: shell.t(providerName) });
    if (f.provider) return shell.t("This theme's pictures come from {provider}: one download a day, about 1 MB. Until the first one arrives, the theme's own pictures show.", { provider: shell.t(providerName) });
    if (f.count > 1) return shell.t("Cycles {count} of the theme's wallpapers for {mode}.", { count: f.count, mode: modeName });
    return shell.t("The theme has one wallpaper for {mode}.", { mode: modeName });
  }

  /** The picture "follow the style" shows: the active style's item `id`, else its first. */
  styleUrl(id) {
    if (this.target === "login") return "/assets/wallpaper.jpg"; // the default style's default picture
    const active = (this.sets || []).find((set) => set.active) || (this.sets || [])[0];
    const item = active?.items.find((i) => i.id === id) || active?.items[0];
    return item?.url || "/assets/wallpaper.jpg";
  }

  bindEvents(shell, container, bgConfig) {
    const target = this.target;
    const previewBg = container.querySelector(".preview-bg");
    const updatePreview = () => {
      if (!previewBg) return;
      const activeType = bgConfig.type || "image";
      const val = bgConfig.value;
      const layout = bgConfig.layout || "cover";
      if (activeType === "color" || activeType === "gradient") {
        previewBg.style.background = val;
      } else if (activeType === "image" || activeType === "dynamic" || activeType === "theme") {
        const following = activeType === "dynamic" && bgConfig.dynamicConfig?.source === "theme";
        const finalVal = following
          ? (this.follow?.url || this.styleUrl(""))
          : activeType === "dynamic"
          ? (bgConfig.resolved || bgConfig.resolvedUrl || (target === "desktop" ? "/assets/current-desktop-wallpaper.jpg" : "/assets/current-login-wallpaper.jpg"))
          : activeType === "theme" ? this.styleUrl(val) : val;
        // Scaled layouts show the small picture (spec §3.1); centre and tile need the real pixels.
        const keep = /^cover-(top|bottom|left|right)$/u.exec(layout)?.[1];
        const shown = keep || ["cover", "contain", "stretch"].includes(layout) ? (this.thumbs?.get(finalVal) || finalVal) : finalVal;
        if (keep) {
          previewBg.style.background = `url('${shown}') ${keep}/cover no-repeat`;
        } else if (layout === "cover") {
          previewBg.style.background = `url('${shown}') center/cover no-repeat`;
        } else if (layout === "contain") {
          previewBg.style.background = `url('${shown}') center/contain no-repeat`;
        } else if (layout === "stretch") {
          previewBg.style.background = `url('${shown}') 0% 0% / 100% 100% no-repeat`;
        } else if (layout === "center") {
          previewBg.style.background = `url('${finalVal}') center/auto no-repeat`;
        } else if (layout === "tile") {
          previewBg.style.background = `url('${finalVal}') left top/auto repeat`;
        }
      } else {
        previewBg.style.background = "var(--os-surface-0, #000)";
      }
    };
    updatePreview();

    const bgLayoutSelect = container.querySelector(`#bg-layout-${target}`);
    if (bgLayoutSelect) {
      bgLayoutSelect.addEventListener("change", (e) => {
        bgConfig.layout = e.target.value;
        updatePreview();
      });
    }
    const dynLayoutSelect = container.querySelector(`#dyn-layout-${target}`);
    if (dynLayoutSelect) {
      dynLayoutSelect.addEventListener("change", (e) => {
        bgConfig.layout = e.target.value;
        updatePreview();
      });
    }

    const kept = {};
    container.querySelectorAll(".bg-type-tab").forEach(tab => {
      tab.addEventListener("click", () => {
        container.querySelectorAll(".bg-type-tab").forEach(t => {
          t.classList.remove("active");
          t.style.background = "transparent";
          t.style.color = "var(--os-text-primary, var(--bs-body-color))";
        });
        tab.classList.add("active");
        tab.style.background = "var(--os-accent, var(--bs-primary))";
        tab.style.color = "var(--bs-primary-contrast, #fff)";
        switchBackground(bgConfig, tab.dataset.type, kept, this.styleUrl(""));

        container.querySelectorAll(".bg-panel").forEach(p => p.style.display = "none");
        const activePanel = container.querySelector(`#bg-panel-${tab.dataset.type}-${target}`);
        if (activePanel) activePanel.style.display = "block";

        updatePreview();
        shell.changed?.(); // Saved at once
      });
    });

    const followBox = container.querySelector(`#bg-follow-style-${target}`);
    const markSelected = (chosen) => {
      container.querySelectorAll(".preset-item").forEach(i => {
        i.classList.toggle("selected", i === chosen);
        i.style.borderColor = i === chosen ? "var(--os-accent, var(--bs-primary))" : "transparent";
      });
    };
    if (followBox) {
      followBox.addEventListener("change", () => {
        if (followBox.checked) {
          // Back to the style's own picture; it changes with the style again (themes spec §4).
          bgConfig.type = "theme";
          bgConfig.value = "";
          markSelected(container.querySelector('.preset-image[data-follow="1"]'));
        } else {
          bgConfig.type = "image";
          bgConfig.value = this.styleUrl("");
        }
        updatePreview();
        shell.changed?.(); // Saved at once
      });
    }

    container.querySelectorAll(".preset-item").forEach(item => {
      item.addEventListener("click", () => {
        markSelected(item);
        if (item.classList.contains("preset-image")) {
          // A picture of the active style keeps following the style; any other is the person's choice.
          const follow = item.dataset.follow === "1";
          bgConfig.type = follow ? "theme" : "image";
          bgConfig.value = follow ? item.dataset.item : item.dataset.val;
          if (followBox) followBox.checked = follow;
        } else {
          bgConfig.value = item.dataset.val;
        }
        updatePreview();
        shell.changed?.(); // Saved at once
      });
    });

    const customImage = container.querySelector(`#custom-image-path-${target}`);
    if (customImage) {
      customImage.addEventListener("input", (e) => {
        if (e.target.value) {
          // An own picture no longer follows the style.
          bgConfig.type = "image";
          bgConfig.value = e.target.value;
          if (followBox) followBox.checked = false;
          updatePreview();
        }
      });
    }

    const customColor = container.querySelector(`#custom-color-picker-${target}`);
    if (customColor) {
      customColor.addEventListener("input", (e) => {
        bgConfig.value = e.target.value;
        updatePreview();
      });
    }

    const applyGradBtn = container.querySelector(`#btn-apply-custom-grad-${target}`);
    if (applyGradBtn) {
      applyGradBtn.addEventListener("click", () => {
        const dir = container.querySelector(`#grad-direction-${target}`).value;
        const col1 = container.querySelector(`#grad-color-1-${target}`).value;
        const col2 = container.querySelector(`#grad-color-2-${target}`).value;
        bgConfig.value = `linear-gradient(${dir}, ${col1} 0%, ${col2} 100%)`;
        updatePreview();
        shell.changed?.(); // Saved at once
      });
    }

    const dynSource = container.querySelector(`#dyn-source-${target}`);
    if (dynSource) {
      dynSource.addEventListener("change", (e) => {
        const dc = bgConfig.dynamicConfig;
        dc.source = e.target.value;
        bgConfig.type = "dynamic";
        // Follow theme starts on the theme's interval; online sources change at most once a day.
        if (dc.source === "theme") delete dc.intervalMs;
        else if (!(Number(dc.intervalMs) >= 86400000)) dc.intervalMs = 86400000;
        container.querySelectorAll(".dyn-subpanel").forEach(p => p.style.display = "none");
        const activeSub = container.querySelector(`#dyn-sub-${e.target.value}-${target}`);
        if (activeSub) activeSub.style.display = "block";
        refreshInterval();
        updatePreview();
        shell.changed?.(); // Saved at once
      });
    }

    const dynInterval = container.querySelector(`#dyn-interval-${target}`);
    const intervalReset = container.querySelector(`#dyn-interval-reset-${target}`);
    // Re-lists the interval choices for the source and shows the reset only over an own interval.
    function refreshInterval() {
      if (dynInterval) dynInterval.innerHTML = self.intervalOptions(shell, bgConfig.dynamicConfig);
      if (intervalReset) intervalReset.style.display = self.showIntervalReset(bgConfig.dynamicConfig) ? "inline-flex" : "none";
    }
    const self = this;
    if (dynInterval) {
      dynInterval.addEventListener("change", (e) => {
        // "" = the theme's interval (themes spec §4.1): the person's own is dropped.
        if (e.target.value) bgConfig.dynamicConfig.intervalMs = Number(e.target.value);
        else delete bgConfig.dynamicConfig.intervalMs;
        refreshInterval();
        shell.changed?.(); // Saved at once
      });
    }
    if (intervalReset) {
      intervalReset.addEventListener("click", () => {
        delete bgConfig.dynamicConfig.intervalMs;
        refreshInterval();
        shell.changed?.(); // Saved at once
      });
    }

    const dynFolder = container.querySelector(`#dyn-folder-path-${target}`);
    if (dynFolder) {
      dynFolder.addEventListener("input", (e) => {
        bgConfig.dynamicConfig.folderPath = e.target.value;
      });
    }

    const checkCats = () => {
      const chars = ["0", "0", "0"];
      container.querySelectorAll(`.wh-cat-${target}`).forEach(box => {
        if (box.checked) {
          chars[Number(box.dataset.index)] = "1";
        }
      });
      bgConfig.dynamicConfig.categories = chars.join("");
    };
    container.querySelectorAll(`.wh-cat-${target}`).forEach(box => {
      box.addEventListener("change", checkCats);
    });

    const renderQueryTags = () => {
      const tagsBox = container.querySelector(`#bg-tags-container-${target}`);
      if (!tagsBox) return;
      if (!bgConfig.dynamicConfig.queryTags || !bgConfig.dynamicConfig.queryTags.length) {
        tagsBox.innerHTML = `<span data-i18n="No search query tags added. All images matching the categories will rotate." style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); font-style: italic;">${shell.t("No search query tags added. All images matching the categories will rotate.")}</span>`;
        return;
      }
      tagsBox.innerHTML = bgConfig.dynamicConfig.queryTags.map(tag => {
        return `
          <div class="tag-chip" style="display: inline-flex; align-items: center; gap: 4px; background: var(--os-surface-3, var(--bs-tertiary-bg)); border: 1px solid var(--os-border-color, var(--bs-border-color)); color: var(--os-text-primary, var(--bs-body-color)); padding: 2px 8px; border-radius: var(--os-radius-md); font-size: var(--os-text-xs);">
            <span>${escapeHtml(tag)}</span>
            <button type="button" class="delete-bg-tag" data-tag="${escapeHtml(tag)}" aria-label="${escapeHtml(shell.t("Remove {name}", { name: tag }))}" style="cursor: pointer; font-weight: bold; opacity: 0.7; border: 0; background: none; color: inherit; padding: 0 2px;">&times;</button>
          </div>
        `;
      }).join("");

      tagsBox.querySelectorAll(".delete-bg-tag").forEach(btn => {
        btn.onclick = () => {
          bgConfig.dynamicConfig.queryTags = bgConfig.dynamicConfig.queryTags.filter(t => t !== btn.dataset.tag);
          bgConfig.dynamicConfig.query = bgConfig.dynamicConfig.queryTags.join(",");
          renderQueryTags();
          shell.changed?.(); // Saved at once
        };
      });
    };

    renderQueryTags();

    const tagInput = container.querySelector(`#bg-tag-input-${target}`);
    if (tagInput) {
      tagInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const val = tagInput.value.toLowerCase().trim().replace(/[^a-z0-9_-]/g, "");
          if (val && !bgConfig.dynamicConfig.queryTags.includes(val)) {
            bgConfig.dynamicConfig.queryTags.push(val);
            bgConfig.dynamicConfig.query = bgConfig.dynamicConfig.queryTags.join(",");
            renderQueryTags();
            shell.changed?.(); // Saved at once
          }
          tagInput.value = "";
        }
      });
    }

    const whPurity = container.querySelector(`#wh-purity-${target}`);
    if (whPurity) {
      whPurity.addEventListener("change", (e) => {
        bgConfig.dynamicConfig.purity = e.target.value;
      });
    }

    const whSorting = container.querySelector(`#wh-sorting-${target}`);
    if (whSorting) {
      whSorting.addEventListener("change", (e) => {
        bgConfig.dynamicConfig.sorting = e.target.value;
        const trRow = container.querySelector(`#wh-toprange-row-${target}`);
        if (trRow) {
          trRow.style.display = e.target.value === "toplist" ? "flex" : "none";
        }
      });
    }

    const whTopRange = container.querySelector(`#wh-toprange-${target}`);
    if (whTopRange) {
      whTopRange.addEventListener("change", (e) => {
        bgConfig.dynamicConfig.topRange = e.target.value;
      });
    }

    const whRatios = container.querySelector(`#wh-ratios-${target}`);
    if (whRatios) {
      whRatios.addEventListener("change", (e) => {
        bgConfig.dynamicConfig.ratios = e.target.value;
      });
    }

    container.querySelectorAll(`.suggested-tag-pill-${target}`).forEach(btn => {
      btn.addEventListener("click", () => {
        const tag = btn.dataset.tag;
        if (!bgConfig.dynamicConfig.queryTags.includes(tag)) {
          bgConfig.dynamicConfig.queryTags.push(tag);
          bgConfig.dynamicConfig.query = bgConfig.dynamicConfig.queryTags.join(",");
          renderQueryTags();
          shell.changed?.(); // Saved at once
        }
      });
    });
  }
}
