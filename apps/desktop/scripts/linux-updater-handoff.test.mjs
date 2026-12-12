import childProcess from "node:child_process";
import Module, { createRequire } from "node:module";
import { expect, test, vi, onTestFinished } from "vitest";
import { createDebUpdater } from "../src/main/linux-updates";
import { createQuitDrain } from "../src/main/bounded-shutdown";

const require = createRequire(import.meta.url);

test.each(["DebUpdater", "RpmUpdater", "PacmanUpdater"])("pinned %s authorizes before the PwrGit shutdown drain and permits retry", async backend => {
  const originalLoad = Module._load;
  Module._load = function (id, ...args) {
    if (id === "electron") return { autoUpdater: { emit() {} } };
    return originalLoad.call(this, id, ...args);
  };
  try {
    const Constructor = require("electron-updater")[backend];
    const sequence = [];
    let resolveFlush;
    const flush = new Promise(resolve => { resolveFlush = resolve; });
    const drain = createQuitDrain({
      stop: () => { sequence.push("stop"); return flush; },
      resumeQuit: () => { throw new Error("The update owns quit"); }, warn() {}
    });
    const quit = () => {
      sequence.push(drain.beforeQuit({ preventDefault() {} }) ? "held-quit" : "quit");
    };
    const adapter = { version: "1.0.0", name: "PwrGit", isPackaged: true,
      relaunch: () => sequence.push("relaunch"), quit };
    const updater = backend === "DebUpdater" ? createDebUpdater(adapter) : new Constructor(null, adapter);
    updater.autoRunAppAfterInstall = false;
    updater.autoInstallOnAppQuit = false;
    updater.logger = { info() {}, warn() {}, error() {} };
    const archive = "/fixture/PwrGit's Linux update.deb";
    const file = backend === "DebUpdater" ? archive : backend === "RpmUpdater" ? "/fixture/PwrGit.rpm" : "/fixture/PwrGit.pacman";
    updater.downloadedUpdateHelper = { file, downloadedFileInfo: {} };
    let authorized = false;
    if (backend === "DebUpdater") {
      const install = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => {
        if (authorized) sequence.push("install");
        return { status: authorized ? 0 : 127, stderr: authorized ? "" : "Not authorized" };
      });
      onTestFinished(() => install.mockRestore());
    } else {
      updater.hasCommand = () => true;
      updater.detectPackageManager = () => "rpm";
      updater.runCommandWithSudoIfNeeded = () => {
        if (!authorized) throw new Error("Not authorized");
        sequence.push("install");
      };
    }
    const failures = [];
    updater.on("error", error => failures.push(error.message));
    updater.quitAndInstall();
    expect(failures[0]).toContain("Not authorized");
    if (backend === "DebUpdater") {
      expect(childProcess.spawnSync).toHaveBeenCalledExactlyOnceWith("/usr/bin/pkexec",
        ["--disable-internal-agent", "/usr/bin/apt-get", "install", "-y", "--allow-downgrades", archive],
        expect.objectContaining({ shell: false, env: { LC_ALL: "C" } }));
    }
    await new Promise(setImmediate);
    expect(sequence).toEqual([]);
    authorized = true;
    updater.quitAndInstall();
    expect(sequence).toEqual(["install"]);
    const preparing = drain.flushForUpdate();
    await new Promise(setImmediate);
    expect(sequence).toEqual(["install", "stop", "held-quit"]);
    resolveFlush();
    await preparing;
    quit();
    expect(sequence.at(-1)).toBe("quit");
  } finally {
    Module._load = originalLoad;
  }
});

test("every failed Debian transaction leaves the same archive retryable without a fallback or quit", async () => {
  const quit = vi.fn();
  const updater = createDebUpdater({ version: "1.0.0", name: "PwrGit", isPackaged: true, quit, relaunch: vi.fn() });
  updater.logger = null;
  updater.downloadedUpdateHelper = { file: "/fixture/PwrGit.deb", downloadedFileInfo: {} };
  const install = vi.spyOn(childProcess, "spawnSync");
  onTestFinished(() => install.mockRestore());
  const failures = [];
  updater.on("error", error => failures.push(error.message));
  for (const [result, message] of [
    [{ status: 126 }, /dismissed/],
    [{ status: 127, stderr: "pkexec must be setuid root" }, /pkexec must be setuid root/],
    [{ status: null, error: new Error("spawn pkexec ENOENT") }, /ENOENT/],
    [{ status: 100, stderr: "Unmet dependencies" }, /Unmet dependencies/],
    [{ status: null, signal: "SIGTERM" }, /SIGTERM/]
  ]) {
    install.mockReturnValue(result);
    updater.quitAndInstall();
    await new Promise(setImmediate);
    expect(install).toHaveBeenCalledOnce();
    expect(failures.splice(0)).toEqual([expect.stringMatching(message)]);
    expect(quit).not.toHaveBeenCalled();
    install.mockClear();
  }
});
