// The desktop's own widgets (desktop-shell OsDesktopCanvas WIDGET_CATALOG), with the words people
// use for them, so "put a weather widget on my desktop" places the built-in Clock & Weather widget
// instead of building a new one as a project (2026-12-09 test laptop showcase b1). The types must match
// the canvas's catalogue; tests/showcase-s05-fixes.test.js checks that they do.
export const BUILT_IN_WIDGETS = Object.freeze({
  clock: { title: "Clock & Weather", words: ["clock", "weather", "time", "temperature", "forecast"] },
  calendar: { title: "Calendar", words: ["calendar", "month", "date", "agenda"] },
  world: { title: "World Clocks", words: ["world clock", "world clocks", "time zones", "timezones"] },
  news: { title: "News", words: ["news", "headlines"] },
  system: { title: "System Status", words: ["system status", "cpu", "memory", "battery", "system"] },
  systemgraphs: { title: "System Graphs", words: ["system graphs", "graphs", "usage graph", "performance"] },
  notes: { title: "Sticky Note", words: ["sticky note", "note", "notes", "sticky", "to-do", "todo"] },
  timer: { title: "Timer", words: ["timer", "countdown", "stopwatch", "pomodoro"] },
  quicklinks: { title: "Quick Links", words: ["quick links", "links", "shortcuts", "bookmarks"] },
  search: { title: "Universal Search", words: ["search", "search bar", "search box"] },
});

/** The built-in widget a few words name ("weather", "a calendar widget"), or null. Longer words win. */
export function builtInWidgetFor(text) {
  const said = ` ${String(text || "").toLowerCase().replace(/[^a-z0-9& -]/gu, " ").replace(/\s+/gu, " ").trim()} `;
  if (!said.trim()) return null;
  let best = null;
  for (const [type, spec] of Object.entries(BUILT_IN_WIDGETS)) {
    for (const word of [type, spec.title.toLowerCase(), ...spec.words]) {
      if (said.includes(` ${word} `) && (!best || word.length > best.length)) best = { type, title: spec.title, length: word.length };
    }
  }
  return best ? { type: best.type, title: best.title } : null;
}
