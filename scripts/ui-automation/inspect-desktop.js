const windows = Array.from(document.querySelectorAll('.os-window, .window-frame, [data-window-id], .os-app-host, iframe')).map(el => ({
  tagName: el.tagName,
  className: el.className,
  id: el.id,
  src: el.src || null,
  title: el.querySelector('.window-title, .title')?.textContent || null,
  rect: { width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height }
}));

const iframes = Array.from(document.querySelectorAll('iframe')).map(f => {
  let docErr = null;
  let bodySnippet = null;
  try {
    bodySnippet = f.contentDocument ? f.contentDocument.body.innerHTML.slice(0, 1000) : 'no contentDocument';
  } catch (e) {
    docErr = e.message;
  }
  return {
    id: f.id,
    src: f.src,
    docErr,
    bodySnippet
  };
});

// Also check DesktopWindowManager or window instances
const wm = window.__appMageDesktopWindowManager || window.desktopWindowManager || null;
let wmWindows = [];
if (wm && wm.windows) {
  wmWindows = Array.from(wm.windows.values ? wm.windows.values() : wm.windows).map(w => ({
    id: w.id,
    appId: w.appId,
    title: w.title,
    state: w.state,
    rect: w.rect
  }));
}

return {
  url: window.location.href,
  windowCount: windows.length,
  windows,
  iframes,
  wmWindows
};
