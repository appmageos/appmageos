const slot = document.querySelector(".machines-native-console-slot");
const viewport = document.querySelector(".machines-console-viewport");
const container = document.querySelector(".machines-console-container");
return {
  slotRect: slot ? slot.getBoundingClientRect() : null,
  viewportRect: viewport ? viewport.getBoundingClientRect() : null,
  containerRect: container ? container.getBoundingClientRect() : null,
  bodyRect: document.body.getBoundingClientRect()
};
