const openBtn = Array.from(document.querySelectorAll('.machines-card .machines-btn')).find(b => b.textContent.includes('Open'));
if (openBtn) {
  openBtn.click();
  return { clicked: true };
}
return { clicked: false };
