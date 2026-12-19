const startBtn = Array.from(document.querySelectorAll('.machines-card .machines-btn')).find(b => b.textContent.includes('Start'));
if (startBtn) {
  startBtn.click();
  return { clicked: true };
}
return { clicked: false };
