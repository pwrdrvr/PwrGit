import { showWindowWhenReady } from "./show-window-when-ready";
import { join } from "node:path";
import { BrowserWindow } from "electron";
import { serializeAppearanceArg, type AppAppearance } from "@pwrgit/shared";
import {
  auxiliaryWindowChromeOptions,
  hideAuxiliaryWindowMenuBar
} from "./auxiliary-window-chrome";
import { windowChrome } from "./window-chrome";
import { applyWindowSecurityHardening } from "./window-security";

const contributionWindows = new Map<string, BrowserWindow>();

export function contributionWindowProfile(
  window: BrowserWindow | null
): string | null {
  for (const [id, candidate] of contributionWindows) {
    if (candidate === window) return id;
  }
  return null;
}

export function closeContributionsWindow(profileId: string) {
  contributionWindows.get(profileId)?.close();
}

export function openContributionsWindow(
  profileId: string,
  appearance: AppAppearance
): BrowserWindow {
  const existing = contributionWindows.get(profileId);
  if (existing !== undefined && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    if (!existing.isVisible()) existing.show();
    existing.focus();
    return existing;
  }

  const window = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 640,
    minHeight: 480,
    show: false,
    title: "PwrGit Contributions",
    ...auxiliaryWindowChromeOptions(appearance.resolvedTheme),
    backgroundColor: windowChrome(appearance.resolvedTheme).background,
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [serializeAppearanceArg(appearance)]
    }
  });

  hideAuxiliaryWindowMenuBar(window);

  showWindowWhenReady(window);
  applyWindowSecurityHardening(window);

  const hash = `contributions?${new URLSearchParams({ profile: profileId })}`;
  const rendererUrl = process.env["ELECTRON_RENDERER_URL"];
  if (rendererUrl !== undefined) {
    void window.loadURL(`${rendererUrl}#${hash}`);
  } else {
    void window.loadFile(join(__dirname, "../renderer/index.html"), {
      hash
    });
  }

  window.on("closed", () => {
    if (contributionWindows.get(profileId) === window)
      contributionWindows.delete(profileId);
  });
  contributionWindows.set(profileId, window);
  return window;
}
