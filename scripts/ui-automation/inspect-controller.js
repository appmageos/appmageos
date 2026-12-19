// Find console view instance in component tree
let ctrl = null;
const comp = window.__machinesApp?.activeComponent;
// Walk DOM or instances
const findCtrl = (node) => {
  if (node.__surfaceHostController) return node.__surfaceHostController;
  for (const child of (node.children || [])) {
    const res = findCtrl(child);
    if (res) return res;
  }
  return null;
};
return {
  hasApp: !!window.__machinesApp,
  instances: Object.keys(window).filter(k => k.includes("machines")),
  slotEl: !!document.querySelector(".machines-native-console-slot")
};
