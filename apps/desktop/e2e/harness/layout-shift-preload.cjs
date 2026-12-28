// Records every layout shift the page paints, for a run started with
// PWRGIT_HARNESS_SHIFTS=<file>. Shifts right after input count too: a control
// that moves because you clicked it is the kind people notice.
const { ipcRenderer } = require("electron");

const name = (node) => {
  const el = node instanceof Element ? node : node?.parentElement;
  if (!el) return null;
  const own = (e) => e.tagName.toLowerCase() + (e.classList.length ? "." + [...e.classList].join(".") : "");
  return `${el.parentElement ? own(el.parentElement) + " > " : ""}${own(el)}`;
};
const box = (r) => [r.x, r.y, r.width, r.height].map(Math.round);

new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    ipcRenderer.send("harness:shift", {
      score: entry.value,
      afterInput: entry.hadRecentInput,
      at: Math.round(entry.startTime),
      moved: entry.sources.map((s) => ({
        el: name(s.node),
        text: (s.node?.textContent ?? "").trim().slice(0, 40),
        from: box(s.previousRect),
        to: box(s.currentRect)
      }))
    });
  }
}).observe({ type: "layout-shift", buffered: true });
