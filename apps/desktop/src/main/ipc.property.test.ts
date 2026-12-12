import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { CommandBus } from "./command-bus";
import type { GitHubCommitAuthorIdentityService } from "./github/commit-author-identity";
import { registerGitHubHandlers } from "./github/github-handlers";
import type { PrService } from "./github/pr-service";
import { PR_STATUS_POLL_INTERVAL_MS } from "./github/pr-status-monitor";
import { registerIpc } from "./ipc";

const { handle } = vi.hoisted(() => ({ handle: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { handle }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock("./logs", () => ({ logMain: vi.fn() }));

// Drive the IPC listener and real monitor clock. Only Electron delivery
// and the service below the monitor are simulated.
async function replay(windows: number, reloads: number, crash: boolean, reuse = false) {
  vi.useFakeTimers();
  const bus = new CommandBus();
  const polled: number[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const prs = {
    onCommitsChanged: () => () => undefined,
    ownsWorktreeBranch: () => true,
    cachedBranchPr: (_repo: string, branch: string) => ({ number: Number(branch) }),
    refreshRepo: async (_repo: string, { branches }: { branches: string[] }) => {
      if (branches[0] === "1") await pending;
      return new Map();
    },
    refreshPrNumbers: async (_repo: string, numbers: number[]) => {
      polled.push(...numbers);
      return { branches: new Map(), commits: new Map() };
    }
  } as unknown as PrService;
  const handlers = registerGitHubHandlers(bus, prs, {} as GitHubCommitAuthorIdentityService);
  const closed = vi.fn();
  const lifecycle = { onRendererReleased: handlers.releaseWebContents, onWebContentsDestroyed: closed };
  registerIpc(bus, lifecycle);
  const dispatch = handle.mock.calls.at(-1)![1];
  const expected: number[] = [];
  const requests: Promise<unknown>[] = [];
  const senders = Array.from({ length: windows }, (_, id) => Object.assign(new EventEmitter(), { id }));
  try {
    let number = 0;
    for (const sender of senders) {
      for (let i = 0; i <= reloads; i++) {
        const branch = String(++number);
        requests.push(dispatch({ sender }, "pr:replaceWorktreeMonitor", {
          monitorId: reuse ? "selected" : "monitor-" + branch,
          target: { repoId: "repo", worktreeId: "wt-" + branch, branch }
        }));
        if (i < reloads) {
          // Isolate the handler's ownership rule even without IPC cleanup.
          if (reuse) handlers.releaseWebContents(sender.id);
          sender.emit("did-navigate");
        }
      }
      sender.emit("did-navigate-in-page");
      if (crash && sender.id === 0) sender.emit("render-process-gone");
      else expected.push(number);
    }
    release();
    await Promise.all(requests);
    await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS);
    expect(polled.sort((a, b) => a - b)).toEqual(expected);
    expect(closed).not.toHaveBeenCalled();
    for (const sender of senders) sender.emit("destroyed");
    expect(closed).toHaveBeenCalledTimes(windows);
    polled.length = 0;
    await vi.advanceTimersByTimeAsync(PR_STATUS_POLL_INTERVAL_MS);
    expect(polled).toEqual([]);
  } finally {
    release();
    handlers.stop();
    vi.useRealTimers();
  }
}

it("drops a crashed renderer's PR interest before its first refresh completes", () => replay(1, 0, true));

it("polls only the current document after a reload", () => replay(1, 1, false));

it("ignores a stale completion when the next document reuses the monitor ID", () => replay(1, 1, false, true));

it("bounds polls by live windows across reloads and crashes", async () => {
  for (const windows of [1, 2, 4]) {
    for (const reloads of [1, 2, 4]) await replay(windows, reloads, true);
  }
});
