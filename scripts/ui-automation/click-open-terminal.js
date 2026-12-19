const termBtn = Array.from(document.querySelectorAll('.machines-card .machines-btn')).find(b => b.textContent.includes('Open Terminal'));
if (termBtn) {
  termBtn.click();
  return { clicked: true };
}
return { clicked: false };
