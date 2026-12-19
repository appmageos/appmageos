const tab = document.querySelector(".machines-tab.active")?.textContent;
const slot = document.querySelector(".machines-surface-slot");
const statusEl = document.querySelector(".machines-console-status");
return {
  activeTab: tab,
  slotExists: !!slot,
  slotRect: slot ? {
    left: slot.offsetLeft,
    top: slot.offsetTop,
    width: slot.offsetWidth,
    height: slot.offsetHeight
  } : null,
  statusText: statusEl?.textContent,
  buttons: Array.from(document.querySelectorAll("button")).map(b => b.textContent.trim())
};
