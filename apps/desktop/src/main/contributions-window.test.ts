import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { AppAppearance } from "@pwrgit/shared";

vi.mock("electron", () => ({
  BrowserWindow: class extends EventEmitter {
    minimized = false;
    visible = false;
    destroyed = false;
    loadFile = vi.fn();
    loadURL = vi.fn();
    focus = vi.fn();
    isMinimized = () => this.minimized;
    isVisible = () => this.visible;
    isDestroyed = () => this.destroyed;
    restore = vi.fn(() => {
      this.minimized = false;
    });
    show = vi.fn(() => {
      this.visible = true;
    });
    close = () => {
      this.destroyed = true;
      this.emit("closed");
    };
  }
}));
vi.mock("./show-window-when-ready", () => ({ showWindowWhenReady: vi.fn() }));
vi.mock("./window-security", () => ({ applyWindowSecurityHardening: vi.fn() }));
vi.mock("./auxiliary-window-chrome", () => ({
  auxiliaryWindowChromeOptions: () => ({}),
  hideAuxiliaryWindowMenuBar: vi.fn()
}));

import {
  closeContributionsWindow,
  contributionWindowProfile,
  openContributionsWindow
} from "./contributions-window";

const appearance: AppAppearance = { theme: "dark", resolvedTheme: "dark" };

describe("Contributions auxiliary windows", () => {
  it("restores only the requested profile and creates a fresh window after closing it", () => {
    vi.stubEnv("ELECTRON_RENDERER_URL", "http://localhost:5555");
    try {
      const work = openContributionsWindow("work & café", appearance);
      const personal = openContributionsWindow("personal", appearance);
      expect(work).not.toBe(personal);
      expect(work.loadURL).toHaveBeenCalledWith(
        "http://localhost:5555#contributions?profile=work+%26+caf%C3%A9"
      );
      expect(contributionWindowProfile(work)).toBe("work & café");
      vi.spyOn(work, "isMinimized").mockReturnValue(true);
      expect(openContributionsWindow("work & café", appearance)).toBe(work);
      expect(work.restore).toHaveBeenCalledOnce();
      expect(work.focus).toHaveBeenCalledOnce();
      expect(personal.focus).not.toHaveBeenCalled();
      closeContributionsWindow("work & café");
      expect(contributionWindowProfile(work)).toBeNull();
      expect(openContributionsWindow("work & café", appearance)).not.toBe(work);
    } finally {
      closeContributionsWindow("work & café");
      closeContributionsWindow("personal");
      vi.unstubAllEnvs();
    }
  });
});
