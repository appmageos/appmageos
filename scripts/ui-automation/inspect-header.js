const header = document.querySelector('.machines-header');
return {
  html: header ? header.innerHTML : null,
  buttons: Array.from(document.querySelectorAll('button')).map(b => ({
    className: b.className,
    text: b.textContent.trim()
  }))
};
