// @vitest-environment jsdom

import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import type { LogEntry, LogSnapshot, Result } from "@pwrgit/shared";
import { afterEach, expect, it, vi } from "vitest";
import { LogsWindow } from "./LogsWindow";

const dispatch = vi.hoisted(() => vi.fn());
let deliver: (entry: LogEntry) => void;
vi.mock("../../lib/pwrgit", () => ({
  dispatch,
  subscribe: (_: string, receive: typeof deliver) => {
    deliver = receive;
    return () => {};
  }
}));
vi.mock("../chrome/AuxiliaryTitleBar", () => ({ AuxiliaryTitleBar: () => null }));

const entry = (sequence: number): LogEntry => ({
  sequence, timestamp: sequence, level: "info", scope: "remote", line: `fetch ${sequence}`
});

async function mount() {
  const host = document.createElement("div");
  const root = createRoot(host);
  const commits = vi.fn();
  const reads: Array<(entries: number[]) => void> = [];
  dispatch.mockImplementation(() => new Promise<Result<LogSnapshot>>(resolve => {
    reads.push(ids => resolve({ ok: true, value: {
      entries: ids.map(entry), truncated: false, logFilePath: null
    } }));
  }));
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  await act(async () => root.render(<Profiler id="logs" onRender={commits}><LogsWindow /></Profiler>));
  return {
    commits,
    frame: () => act(() => { vi.advanceTimersToNextFrame(); }),
    show: (index: number, ids: number[]) => act(async () => reads[index]!(ids)),
    follow: () => act(() => host.querySelector<HTMLButtonElement>('button[aria-pressed].log-window__button')!.click()),
    send: (id: number) => act(() => deliver(entry(id))),
    rows: () => [...host.querySelectorAll(".log-window__line-text")].map(node => node.textContent),
    close: () => act(() => root.unmount())
  };
}

afterEach(() => { vi.useRealTimers(); });

it("keeps a live fetch across a late snapshot and deduplicates the overlap", async () => {
  const view = await mount();
  try {
    view.send(2);
    view.send(3);
    view.frame();
    await view.show(0, [1, 2]);
    view.send(2);
    view.frame();
    expect(view.rows()).toEqual(["fetch 1", "fetch 2", "fetch 3"]);
  } finally { view.close(); }
});

it("ignores a superseded snapshot after Follow", async () => {
  const view = await mount();
  try {
    view.follow();
    await view.show(1, [1, 2]);
    await view.show(0, [1]);
    expect(view.rows()).toEqual(["fetch 1", "fetch 2"]);
  } finally { view.close(); }
});

it("commits at most once per frame for separate IPC deliveries in a burst", async () => {
  const view = await mount();
  try {
    await view.show(0, []);
    let count = 0;
    for (const size of [4, 8, 16]) {
      view.commits.mockClear();
      for (let i = 0; i < size; i++) view.send(++count);
      view.frame();
      expect(view.rows()).toHaveLength(count);
      expect(view.commits.mock.calls.length).toBeLessThanOrEqual(1);
    }
  } finally { view.close(); }
});
