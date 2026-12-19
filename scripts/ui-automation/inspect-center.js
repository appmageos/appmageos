const center = document.querySelector(".machines-workspace-center") || document.querySelector(".machines-app");
const activeView = document.querySelector(".machines-tab-content > div:not([style*='display: none'])") || document.querySelector(".machines-console-viewport");
return {
  centerHtml: center ? center.className : "none",
  activeViewClass: activeView ? activeView.className : "none",
  visibleElements: Array.from(document.querySelectorAll("*")).filter(el => {
    return el.className && typeof el.className === "string" && el.className.includes("machines-") && el.offsetParent !== null;
  }).map(el => el.className)
};
