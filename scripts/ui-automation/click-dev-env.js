// Find the Development nav item in sidebar and click it
const items = Array.from(document.querySelectorAll('.machines-nav-item'));
const devItem = items.find(el => el.textContent.includes('Development'));
if (devItem) {
  devItem.click();
  return { clicked: true, text: devItem.textContent.trim() };
}
return { clicked: false, items: items.map(el => el.textContent.trim()) };
