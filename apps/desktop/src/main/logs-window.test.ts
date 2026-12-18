import { EventEmitter } from "node:events";
import { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { forwardLogEntry, openLogsWindow } from "./logs-window";
import { logMain, subscribeLogEntries } from "./logs";

vi.mock("electron", () => ({
  BrowserWindow: class BrowserWindow extends EventEmitter {
    static windows = new Set<BrowserWindow>();
    static getAllWindows() { return [...this.windows]; }
    constructor() {
      super();
      BrowserWindow.windows.add(this);
    }
    webContents = { send: vi.fn() };
    loadFile = vi.fn();
    loadURL = vi.fn();
    focus = vi.fn();
    isMinimized = () => false;
    isDestroyed = () => !BrowserWindow.windows.has(this);
    close() {
      BrowserWindow.windows.delete(this);
      this.emit("closed");
    }
  }
}));
vi.mock("./show-window-when-ready", () => ({ showWindowWhenReady: vi.fn() }));
vi.mock("./window-security", () => ({ applyWindowSecurityHardening: vi.fn() }));
vi.mock("./auxiliary-window-chrome", () => ({
  auxiliaryWindowChromeOptions: () => ({}),
  hideAuxiliaryWindowMenuBar: vi.fn()
}));

it("sends each live entry only to the current Logs window across close and reopen", () => {
  const others = Array.from({ length: 4 }, () => new BrowserWindow());
  const unsubscribe = subscribeLogEntries(forwardLogEntry);
  const open = () => openLogsWindow({ theme: "dark", resolvedTheme: "dark" });
  try {
    logMain("info", "remote", "closed");
    for (const size of [4, 8, 16]) {
      const logs = open();
      expect(open()).toBe(logs);
      for (let i = 0; i < size; i++) logMain("info", "remote", "fetch", i);
      logs.close();
      logMain("info", "remote", "closed again");
      expect(logs.webContents.send).toHaveBeenCalledTimes(size);
    }
    for (const window of others) expect(window.webContents.send).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
    for (const window of BrowserWindow.getAllWindows()) window.close();
  }
});
