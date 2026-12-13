import { readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { auxiliaryWindowChromeOptions } from "./auxiliary-window-chrome";
import { mainWindowChromeOptions } from "./main-window-chrome";
import {
  MACOS_TRAFFIC_LIGHT_POSITION,
  titleBarOverlay,
  type WindowChromeTheme
} from "./window-chrome";

const MAIN = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MAIN, "../../../..");

const THEME_ARB = fc.constantFrom<WindowChromeTheme>("dark", "light");
const PLATFORM_ARB = fc.constantFrom<NodeJS.Platform>("darwin", "win32", "linux");

function mainSourceFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...mainSourceFiles(path));
      continue;
    }
    if (extname(entry.name) !== ".ts" || /\.test\.ts$/.test(entry.name)) continue;
    files.push(path);
  }
  return files;
}

describe("window chrome platform parity", () => {
  it("hides the native titlebar on every platform for both main and auxiliary windows, and disables Linux rounded corners", () => {
    fc.assert(
      fc.property(THEME_ARB, PLATFORM_ARB, (theme, platform) => {
        const main = mainWindowChromeOptions(theme, platform);
        const aux = auxiliaryWindowChromeOptions(theme, platform);

        if (platform === "darwin") {
          expect(main.titleBarStyle).toBe("hiddenInset");
          expect(aux.titleBarStyle).toBe("hiddenInset");
          expect(main.trafficLightPosition).toEqual(MACOS_TRAFFIC_LIGHT_POSITION);
          expect(aux.trafficLightPosition).toEqual(MACOS_TRAFFIC_LIGHT_POSITION);
          expect(aux.fullscreenable).toBe(false);
          expect(aux.maximizable).toBe(true);
        } else if (platform === "win32") {
          expect(main.titleBarStyle).toBe("hidden");
          expect(aux.titleBarStyle).toBe("hidden");
          expect(main.titleBarOverlay).toEqual(titleBarOverlay(theme));
          expect(aux.titleBarOverlay).toEqual(titleBarOverlay(theme));
          expect(aux.autoHideMenuBar).toBe(true);
        } else {
          // Linux: no native OS title bar wrapped around our custom strip, and
          // square corners so Electron 43+ does not clip the 1px #root::after hairline.
          expect(main.titleBarStyle).toBe("hidden");
          expect(aux.titleBarStyle).toBe("hidden");
          expect(main.roundedCorners).toBe(false);
          expect(aux.roundedCorners).toBe(false);
        }
      }),
      { numRuns: 50 }
    );
  });
});

describe("BrowserWindow factory chrome contract", () => {
  const factories = mainSourceFiles(MAIN)
    .filter((path) => readFileSync(path, "utf8").includes("new BrowserWindow("))
    .map((path) => relative(REPO_ROOT, path).replaceAll("\\", "/"));

  it("discovers all known BrowserWindow factories", () => {
    expect(factories.length).toBeGreaterThanOrEqual(6);
  });

  it.each(factories)("%s applies platform window chrome options", (factory) => {
    const source = readFileSync(resolve(REPO_ROOT, factory), "utf8");
    const isMain = factory.endsWith("src/main/window.ts");
    if (isMain) {
      expect(source).toContain("mainWindowChromeOptions(");
    } else {
      expect(source).toContain("auxiliaryWindowChromeOptions(");
      expect(source).toContain("hideAuxiliaryWindowMenuBar(");
    }
  });
});

describe("main startup window-control wiring order", () => {
  it("wires window controls IPC and frame-state sync before any await or window creation, while keeping icon logging after initLogFile", () => {
    const indexSource = readFileSync(resolve(MAIN, "index.ts"), "utf8");
    const readyStart = indexSource.indexOf("app.whenReady().then(");
    expect(readyStart).toBeGreaterThan(-1);
    const body = indexSource.slice(readyStart);

    const wireControls = body.indexOf("wireWindowControlsBridge(");
    const installFrameSync = body.indexOf("installWindowFrameSync(");
    const initLog = body.indexOf("await initLogFile(");
    const installDefaults = body.indexOf("installWindowDefaults(");
    const firstAwait = body.indexOf("await ");
    const firstWindowOpen = Math.min(
      ...[
        "openSettingsWindow(",
        "openLogsWindow(",
        "openAppDocumentWindow(",
        "openContributionsWindow(",
        "createConsentWindow",
        "createProfileWindows("
      ]
        .map((needle) => body.indexOf(needle))
        .filter((idx) => idx !== -1)
    );

    expect(wireControls).toBeGreaterThan(-1);
    expect(installFrameSync).toBeGreaterThan(-1);
    expect(initLog).toBeGreaterThan(-1);
    expect(installDefaults).toBeGreaterThan(-1);
    expect(firstAwait).toBeGreaterThan(-1);
    expect(firstWindowOpen).toBeGreaterThan(-1);
    expect(wireControls).toBeLessThan(firstAwait);
    expect(installFrameSync).toBeLessThan(firstAwait);
    expect(wireControls).toBeLessThan(firstWindowOpen);
    expect(installFrameSync).toBeLessThan(firstWindowOpen);
    expect(installDefaults).toBeGreaterThan(initLog);
    expect(installDefaults).toBeLessThan(firstWindowOpen);
  });
});
