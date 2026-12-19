const newBtn = document.querySelector('.machines-header .machines-btn-primary');
if (newBtn) {
  newBtn.click();
  const menu = document.querySelector('.machines-dropdown-menu');
  return {
    clicked: true,
    display: menu ? menu.style.display : null,
    items: menu ? Array.from(menu.querySelectorAll('.machines-dropdown-item')).map(i => i.textContent.trim()) : []
  };
}
return { clicked: false };
