import type {
  BrowserWindow,
  BrowserWindowConstructorOptions
} from "electron";
import {
  DEFAULT_WINDOW_CHROME_THEME,
  MACOS_TRAFFIC_LIGHT_POSITION,
  titleBarOverlay,
  type WindowChromeTheme
} from "./window-chrome";

type AuxiliaryChromeOptions = Pick<
  BrowserWindowConstructorOptions,
  | "autoHideMenuBar"
  | "fullscreenable"
  | "maximizable"
  | "roundedCorners"
  | "titleBarOverlay"
  | "titleBarStyle"
  | "trafficLightPosition"
>;

/** Platform chrome shared by every supporting window. */
export function auxiliaryWindowChromeOptions(
  theme: WindowChromeTheme = DEFAULT_WINDOW_CHROME_THEME,
  platform: NodeJS.Platform = process.platform
): AuxiliaryChromeOptions {
  if (platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { ...MACOS_TRAFFIC_LIGHT_POSITION },
      fullscreenable: false,
      maximizable: true
    };
  }

  if (platform === "win32") {
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: titleBarOverlay(theme),
      autoHideMenuBar: true
    };
  }

  // Linux: match the main window's frameless custom strip so the OS never
  // wraps a native title bar around AuxiliaryTitleBar. `roundedCorners: false`
  // keeps Electron 43+ from clipping the square 1px `#root::after` hairline.
  return {
    titleBarStyle: "hidden",
    roundedCorners: false,
    autoHideMenuBar: true
  };
}

/** Auxiliary windows do not duplicate the main window's application menu. */
export function hideAuxiliaryWindowMenuBar(
  window: Pick<BrowserWindow, "setAutoHideMenuBar" | "setMenuBarVisibility">,
  platform: NodeJS.Platform = process.platform
): void {
  if (platform === "darwin") return;
  window.setAutoHideMenuBar(true);
  window.setMenuBarVisibility(false);
}
