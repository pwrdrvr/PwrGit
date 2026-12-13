// @vitest-environment jsdom

import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { WindowFrameState } from "@pwrgit/shared";
import {
  __resetWindowFrameForTests,
  isWindowMaximized,
  startWindowFrameSync,
  subscribeWindowFrame
} from "./window-frame";

afterEach(() => {
  __resetWindowFrameForTests();
  Reflect.deleteProperty(window, "pwrgit");
});

/**
 * Replays an initial async `readWindowFrameState()` interleaved with any number
 * of live `onWindowFrameState` pushes at a chosen position `resolveReadAt`.
 *
 * Promise: once the initial read and all pushes settle, the renderer's frame
 * state and `<html data-window-frame>` always match the window's final state —
 * a slow initial read must never overwrite a newer push.
 */
async function replayFrameSyncRace(params: {
  initialMaximized: boolean;
  readFails: boolean;
  pushes: boolean[];
  resolveReadAt: number;
}): Promise<void> {
  __resetWindowFrameForTests();
  let resolveRead!: (state: WindowFrameState | null) => void;
  let rejectRead!: (cause: Error) => void;
  let pushHandler: ((state: WindowFrameState) => void) | undefined;

  Object.defineProperty(window, "pwrgit", {
    configurable: true,
    value: {
      platform: "linux",
      readWindowFrameState: () =>
        new Promise<WindowFrameState | null>((resolve, reject) => {
          resolveRead = resolve;
          rejectRead = reject;
        }),
      onWindowFrameState: (handler: (state: WindowFrameState) => void) => {
        pushHandler = handler;
        return () => {
          if (pushHandler === handler) pushHandler = undefined;
        };
      }
    }
  });

  startWindowFrameSync("linux");

  const settleRead = async (): Promise<void> => {
    if (params.readFails) rejectRead(new Error("bridge closed"));
    else resolveRead({ maximized: params.initialMaximized });
    // Flush microtasks so `.then`/`.catch` runs at this exact interleaving point.
    await Promise.resolve();
    await Promise.resolve();
  };

  let readSettled = false;
  for (let i = 0; i < params.pushes.length; i++) {
    if (!readSettled && i === params.resolveReadAt) {
      readSettled = true;
      await settleRead();
    }
    pushHandler?.({ maximized: params.pushes[i]! });
  }
  if (!readSettled) {
    await settleRead();
  }

  const expected =
    params.pushes.length > 0
      ? params.pushes[params.pushes.length - 1]!
      : params.readFails
        ? false
        : params.initialMaximized;

  expect(isWindowMaximized()).toBe(expected);
  expect(document.documentElement.dataset["windowFrame"]).toBe(
    expected ? "maximized" : "restored"
  );
}

describe("window frame sync async ordering", () => {
  it("never lets a stale initial read overwrite a newer push", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.array(fc.boolean(), { minLength: 0, maxLength: 10 }),
        fc.nat({ max: 10 }),
        async (initialMaximized, readFails, pushes, rawIndex) => {
          const resolveReadAt = Math.min(rawIndex, pushes.length);
          await replayFrameSyncRace({
            initialMaximized,
            readFails,
            pushes,
            resolveReadAt
          });
        }
      ),
      { numRuns: 100 }
    );
  });

  it("pinned: a late initial read returning restored does not clobber a maximize push", async () => {
    await replayFrameSyncRace({
      initialMaximized: false,
      readFails: false,
      pushes: [true],
      resolveReadAt: 1
    });
  });

  it("pinned: a rejected initial read does not leave an unhandled rejection", async () => {
    await replayFrameSyncRace({
      initialMaximized: false,
      readFails: true,
      pushes: [],
      resolveReadAt: 0
    });
  });

  it("scales O(1) notifications on redundant frame-state bursts and drops unsubscribed listeners", () => {
    for (const burst of [20, 40, 80]) {
      __resetWindowFrameForTests();
      let pushHandler: ((state: WindowFrameState) => void) | undefined;
      let subscribeCalls = 0;
      let readCalls = 0;
      Object.defineProperty(window, "pwrgit", {
        configurable: true,
        value: {
          platform: "linux",
          readWindowFrameState: () => {
            readCalls += 1;
            return Promise.resolve({ maximized: false });
          },
          onWindowFrameState: (handler: (state: WindowFrameState) => void) => {
            subscribeCalls += 1;
            pushHandler = handler;
            return () => undefined;
          }
        }
      });

      for (let i = 0; i < burst; i++) startWindowFrameSync("linux");
      expect(subscribeCalls).toBe(1);
      expect(readCalls).toBe(1);

      let activeNotifications = 0;
      let staleNotifications = 0;
      const stopActive = subscribeWindowFrame(() => {
        activeNotifications += 1;
      });
      const stopStale = subscribeWindowFrame(() => {
        staleNotifications += 1;
      });
      stopStale();

      // Burst of identical `maximized: true` pushes notifies once, not `burst` times.
      for (let i = 0; i < burst; i++) pushHandler?.({ maximized: true });
      expect(activeNotifications).toBe(1);
      expect(staleNotifications).toBe(0);

      stopActive();
      pushHandler?.({ maximized: false });
      expect(activeNotifications).toBe(1);
    }
  });
});
