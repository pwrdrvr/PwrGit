import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { WINDOW_FRAME_STATE_CHANNEL, type WindowFrameState } from "@pwrgit/shared";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  ipcMain: { handle: vi.fn() }
}));

const {
  applyWindowControl,
  installWindowFrameSync,
  trackWindowFrameState
} = await import("./window-controls-bridge");
import type { ObservableWindow } from "./window-controls-bridge";

type FakeWindowModel = {
  minimizable: boolean;
  maximizable: boolean;
  maximized: boolean;
  minimized: boolean;
  windowDestroyed: boolean;
  webContentsDestroyed: boolean;
  attached: boolean;
  minimizeCount: number;
  maximizeCount: number;
  unmaximizeCount: number;
  closeCount: number;
};

function createTestWindow(init: {
  minimizable: boolean;
  maximizable: boolean;
  maximized: boolean;
}) {
  const winListeners = new Map<string, Array<() => void>>();
  const wcListeners = new Map<string, Array<() => void>>();
  const sent: Array<{ channel: string; payload: WindowFrameState }> = [];

  const state = {
    minimizable: init.minimizable,
    maximizable: init.maximizable,
    maximized: init.maximized,
    minimized: false,
    windowDestroyed: false,
    webContentsDestroyed: false,
    minimizeCount: 0,
    maximizeCount: 0,
    unmaximizeCount: 0,
    closeCount: 0
  };

  const emitWin = (event: string): void => {
    for (const listener of [...(winListeners.get(event) ?? [])]) listener();
  };
  const emitWc = (event: string): void => {
    for (const listener of [...(wcListeners.get(event) ?? [])]) listener();
  };

  const realWindow = {
    on: (event: string, listener: () => void) => {
      if (state.windowDestroyed) throw new Error("Object has been destroyed");
      const list = winListeners.get(event) ?? [];
      list.push(listener);
      winListeners.set(event, list);
      return realWindow;
    },
    isDestroyed: () => state.windowDestroyed,
    isMaximized: () => state.maximized,
    isMinimizable: () => state.minimizable,
    isMaximizable: () => state.maximizable,
    minimize: () => {
      if (state.windowDestroyed) throw new Error("Object has been destroyed");
      state.minimized = true;
      state.minimizeCount += 1;
    },
    maximize: () => {
      if (state.windowDestroyed) throw new Error("Object has been destroyed");
      state.maximized = true;
      state.maximizeCount += 1;
      emitWin("maximize");
    },
    unmaximize: () => {
      if (state.windowDestroyed) throw new Error("Object has been destroyed");
      state.maximized = false;
      state.unmaximizeCount += 1;
      emitWin("unmaximize");
    },
    close: () => {
      if (state.windowDestroyed) throw new Error("Object has been destroyed");
      state.closeCount += 1;
      state.webContentsDestroyed = true;
      state.windowDestroyed = true;
    },
    webContents: {
      isDestroyed: () => state.webContentsDestroyed,
      on: (event: string, listener: () => void) => {
        if (state.webContentsDestroyed) throw new Error("Object has been destroyed");
        const list = wcListeners.get(event) ?? [];
        list.push(listener);
        wcListeners.set(event, list);
      },
      send: (channel: string, payload: WindowFrameState) => {
        if (state.webContentsDestroyed || state.windowDestroyed) {
          throw new Error("Object has been destroyed");
        }
        sent.push({ channel, payload });
      }
    }
  };

  return {
    state,
    sent,
    realWindow,
    emitWin,
    emitWc
  };
}

type BridgeOp =
  | { kind: "attach" }
  | { kind: "control"; action: unknown }
  | { kind: "wm-maximize" }
  | { kind: "wm-unmaximize" }
  | { kind: "did-finish-load" }
  | { kind: "destroy-webcontents" }
  | { kind: "destroy-window" };

function replayBridgeOps(
  init: { minimizable: boolean; maximizable: boolean; maximized: boolean },
  ops: BridgeOp[]
): { sent: Array<{ channel: string; payload: WindowFrameState }> } {
  const env = createTestWindow(init);
  const model: FakeWindowModel = {
    minimizable: init.minimizable,
    maximizable: init.maximizable,
    maximized: init.maximized,
    minimized: false,
    windowDestroyed: false,
    webContentsDestroyed: false,
    attached: false,
    minimizeCount: 0,
    maximizeCount: 0,
    unmaximizeCount: 0,
    closeCount: 0
  };

  for (const op of ops) {
    const sentBefore = env.sent.length;
    const canSend = (): boolean =>
      model.attached && !model.windowDestroyed && !model.webContentsDestroyed;

    switch (op.kind) {
      case "attach": {
        trackWindowFrameState(env.realWindow as never);
        if (!model.windowDestroyed) {
          model.attached = true;
        }
        expect(env.sent.length).toBe(sentBefore);
        break;
      }
      case "control": {
        applyWindowControl(env.realWindow as never, op.action);
        if (!model.windowDestroyed) {
          if (op.action === "minimize" && model.minimizable) {
            model.minimized = true;
            model.minimizeCount += 1;
          } else if (op.action === "toggle-maximize") {
            if (model.maximized) {
              model.maximized = false;
              model.unmaximizeCount += 1;
              if (canSend()) {
                expect(env.sent.slice(sentBefore)).toEqual([
                  { channel: WINDOW_FRAME_STATE_CHANNEL, payload: { maximized: false } }
                ]);
              } else {
                expect(env.sent.length).toBe(sentBefore);
              }
            } else if (model.maximizable) {
              model.maximized = true;
              model.maximizeCount += 1;
              if (canSend()) {
                expect(env.sent.slice(sentBefore)).toEqual([
                  { channel: WINDOW_FRAME_STATE_CHANNEL, payload: { maximized: true } }
                ]);
              } else {
                expect(env.sent.length).toBe(sentBefore);
              }
            }
          } else if (op.action === "close") {
            model.closeCount += 1;
            model.webContentsDestroyed = true;
            model.windowDestroyed = true;
          }
        }
        break;
      }
      case "wm-maximize": {
        // Window managers can maximize even a non-maximizable window externally.
        env.state.maximized = true;
        model.maximized = true;
        env.emitWin("maximize");
        if (canSend()) {
          expect(env.sent.slice(sentBefore)).toEqual([
            { channel: WINDOW_FRAME_STATE_CHANNEL, payload: { maximized: true } }
          ]);
        } else {
          expect(env.sent.length).toBe(sentBefore);
        }
        break;
      }
      case "wm-unmaximize": {
        env.state.maximized = false;
        model.maximized = false;
        env.emitWin("unmaximize");
        if (canSend()) {
          expect(env.sent.slice(sentBefore)).toEqual([
            { channel: WINDOW_FRAME_STATE_CHANNEL, payload: { maximized: false } }
          ]);
        } else {
          expect(env.sent.length).toBe(sentBefore);
        }
        break;
      }
      case "did-finish-load": {
        env.emitWc("did-finish-load");
        if (canSend()) {
          expect(env.sent.slice(sentBefore)).toEqual([
            { channel: WINDOW_FRAME_STATE_CHANNEL, payload: { maximized: model.maximized } }
          ]);
        } else {
          expect(env.sent.length).toBe(sentBefore);
        }
        break;
      }
      case "destroy-webcontents": {
        env.state.webContentsDestroyed = true;
        model.webContentsDestroyed = true;
        break;
      }
      case "destroy-window": {
        env.state.windowDestroyed = true;
        model.windowDestroyed = true;
        break;
      }
    }

    expect(env.state.minimizeCount).toBe(model.minimizeCount);
    expect(env.state.maximizeCount).toBe(model.maximizeCount);
    expect(env.state.unmaximizeCount).toBe(model.unmaximizeCount);
    expect(env.state.closeCount).toBe(model.closeCount);
    expect(env.state.maximized).toBe(model.maximized);
  }

  return { sent: env.sent };
}

const OP_ARB: fc.Arbitrary<BridgeOp> = fc.oneof(
  fc.constant<BridgeOp>({ kind: "attach" }),
  fc.constant<BridgeOp>({ kind: "control", action: "minimize" }),
  fc.constant<BridgeOp>({ kind: "control", action: "toggle-maximize" }),
  fc.constant<BridgeOp>({ kind: "control", action: "close" }),
  fc.constant<BridgeOp>({ kind: "control", action: "unknown-op" }),
  fc.constant<BridgeOp>({ kind: "wm-maximize" }),
  fc.constant<BridgeOp>({ kind: "wm-unmaximize" }),
  fc.constant<BridgeOp>({ kind: "did-finish-load" }),
  fc.constant<BridgeOp>({ kind: "destroy-webcontents" }),
  fc.constant<BridgeOp>({ kind: "destroy-window" })
);

describe("window controls bridge model", () => {
  it("matches the state machine across arbitrary control, attach, WM, load, and teardown sequences", () => {
    fc.assert(
      fc.property(
        fc.record({
          minimizable: fc.boolean(),
          maximizable: fc.boolean(),
          maximized: fc.boolean()
        }),
        fc.array(OP_ARB, { minLength: 1, maxLength: 30 }),
        (init, ops) => {
          replayBridgeOps(init, ops);
        }
      ),
      { numRuns: 100 }
    );
  });

  it("pinned: attaching trackWindowFrameState twice never duplicates IPC sends", () => {
    replayBridgeOps(
      { minimizable: true, maximizable: true, maximized: false },
      [{ kind: "attach" }, { kind: "attach" }, { kind: "wm-maximize" }]
    );
  });

  it("pinned: teardown race where webContents destroys before window never throws on frame event", () => {
    replayBridgeOps(
      { minimizable: true, maximizable: true, maximized: false },
      [{ kind: "attach" }, { kind: "destroy-webcontents" }, { kind: "wm-maximize" }]
    );
  });

  it("pinned: guards minimize and maximize by capability while still allowing unmaximize when externally maximized", () => {
    replayBridgeOps(
      { minimizable: false, maximizable: false, maximized: false },
      [
        { kind: "attach" },
        { kind: "control", action: "minimize" },
        { kind: "control", action: "toggle-maximize" },
        { kind: "wm-maximize" },
        { kind: "control", action: "toggle-maximize" }
      ]
    );
  });

  it("pinned: pushes authoritative state on did-finish-load after reload", () => {
    const { sent } = replayBridgeOps(
      { minimizable: true, maximizable: true, maximized: true },
      [{ kind: "attach" }, { kind: "did-finish-load" }]
    );
    expect(sent).toEqual([
      { channel: WINDOW_FRAME_STATE_CHANNEL, payload: { maximized: true } }
    ]);
  });

  it("pinned: attaching to an already-destroyed window or webContents never throws", () => {
    replayBridgeOps(
      { minimizable: true, maximizable: true, maximized: false },
      [{ kind: "destroy-window" }, { kind: "attach" }]
    );
    replayBridgeOps(
      { minimizable: true, maximizable: true, maximized: false },
      [{ kind: "destroy-webcontents" }, { kind: "attach" }, { kind: "wm-maximize" }]
    );
  });

  it("scales O(1) per frame transition across n, 2n, 4n windows and repeated installs/attaches", () => {
    for (const windowCount of [4, 8, 16]) {
      const appListeners: Array<(_event: unknown, win: ObservableWindow) => void> = [];
      const appSource = {
        on: (
          _event: "browser-window-created",
          listener: (_event: unknown, win: ObservableWindow) => void
        ) => {
          appListeners.push(listener);
        }
      };

      // Repeated installs must stay O(1) — one app listener total.
      for (let i = 0; i < windowCount; i++) installWindowFrameSync(appSource);
      expect(appListeners).toHaveLength(1);

      const windows = Array.from({ length: windowCount }, () =>
        createTestWindow({ minimizable: true, maximizable: true, maximized: false })
      );

      // Fire browser-window-created and repeated direct trackWindowFrameState calls.
      for (const win of windows) {
        appListeners[0]!({}, win.realWindow as never);
        trackWindowFrameState(win.realWindow as never);
        trackWindowFrameState(win.realWindow as never);
      }

      // Trigger one maximize + one unmaximize on a single window: only that
      // window receives 2 messages, and every other window receives 0.
      const target = windows[windowCount - 1]!;
      target.state.maximized = true;
      target.emitWin("maximize");
      target.state.maximized = false;
      target.emitWin("unmaximize");

      const totalSends = windows.reduce((sum, win) => sum + win.sent.length, 0);
      expect(target.sent).toHaveLength(2);
      expect(totalSends).toBe(2);
    }
  });
});
