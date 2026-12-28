// A bare Electron main for harness pages: one window, never shown, loading
// the built page named by PWRGIT_HARNESS_HTML. Hidden, so a run on a
// developer's machine takes no focus and draws nothing on their desktop;
// layout, fonts and ResizeObserver all still run.
const { appendFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");

// No Dock icon or menu bar, and so no activation: the harness never takes
// focus from whatever the developer is doing.
if (process.platform === "darwin") app.setActivationPolicy("accessory");
// The same gate as the app's main (e2e/AGENTS.md): before ready, or it does
// nothing.
if (process.env.PWRGIT_E2E_DISABLE_GPU === "1") app.disableHardwareAcceleration();

// One JSON line per painted layout shift (layout-shift-preload.cjs).
const shifts = process.env.PWRGIT_HARNESS_SHIFTS;
if (shifts) {
  // The spec's temp folder, which carries its name; the page itself is `dist`.
  const page = basename(dirname(dirname(process.env.PWRGIT_HARNESS_HTML)));
  ipcMain.on("harness:shift", (_event, shift) => {
    appendFileSync(shifts, `${JSON.stringify({ page, ...shift })}\n`);
  });
}

app.whenReady().then(() => {
  const win = new BrowserWindow({
    show: false,
    width: Number(process.env.PWRGIT_HARNESS_WIDTH || 1280),
    height: Number(process.env.PWRGIT_HARNESS_HEIGHT || 900),
    webPreferences: {
      // A hidden window's timers and frames are throttled by default.
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
      ...(shifts ? { preload: join(__dirname, "layout-shift-preload.cjs") } : {})
    }
  });
  void win.loadFile(process.env.PWRGIT_HARNESS_HTML);
});
