// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomaticSyncPause } from "@pwrgit/shared";

/*
 * A fake main behind the command bus: durable pauses per (profile, repo),
 * the list command, the resume command, and the change event, wired the way
 * main wires them. The list reply is held until the test releases it, so the
 * race between hydration and live events can be placed exactly.
 */
const main = vi.hoisted(() => {
  type Pause = import("@pwrgit/shared").AutomaticSyncPause;
  type Event = { profileId: string; repoId: string; pause: Pause | null };
  const pauses = new Map<string, Pause>();
  const handlers = new Set<(event: Event) => void>();
  const repoHandlers = new Set<(event: { profileId: string; visibilityChanged: true }) => void>();
  const hidden = new Set<string>();
  const heldLists: (() => void)[] = [];
  const calls: { name: string; req: unknown }[] = [];
  const state = { holdLists: false, failPause: false, failResume: false };
  const emit = (event: Event) => {
    for (const handler of [...handlers]) handler(event);
  };
  return {
    pauses,
    handlers,
    repoHandlers,
    hidden,
    heldLists,
    calls,
    state,
    emit,
    unhide(profileId: string, repoId: string) {
      hidden.delete(`${profileId}/${repoId}`);
      for (const handler of [...repoHandlers]) handler({ profileId, visibilityChanged: true });
    },
    trip(profileId: string, pause: Pause) {
      pauses.set(`${profileId}/${pause.repoId}`, pause);
      emit({ profileId, repoId: pause.repoId, pause });
    },
    async dispatch(name: string, req: { profileId: string; repoId?: string }) {
      calls.push({ name, req });
      if (name === "remote:listAutomaticSyncPauses") {
        const answer = () => ({
          ok: true,
          value: {
            pauses: [...pauses.entries()]
              .filter(([key]) => key.startsWith(`${req.profileId}/`) && !hidden.has(key))
              .map(([, pause]) => pause)
          }
        });
        if (!state.holdLists) return answer();
        // Main snapshots when it handles the request; the reply is late.
        const snapshot = answer();
        return new Promise((resolve) => heldLists.push(() => resolve(snapshot)));
      }
      if (name === "remote:pauseAutomaticSync") {
        if (state.failPause) {
          return { ok: false, error: { code: "internal", message: "database is locked" } };
        }
        const key = `${req.profileId}/${req.repoId}`;
        const existing = pauses.get(key);
        if (existing !== undefined) return { ok: true, value: { pause: existing } };
        const created: Pause = {
          repoId: req.repoId!,
          repoName: req.repoId!,
          pausedAtMs: 9_000,
          source: "manual",
          mode: "fetch",
          cpuMs: 0,
          command: ""
        };
        pauses.set(key, created);
        emit({ profileId: req.profileId, repoId: req.repoId!, pause: created });
        return { ok: true, value: { pause: created } };
      }
      if (name === "remote:resumeAutomaticSync") {
        if (state.failResume) {
          return { ok: false, error: { code: "internal", message: "database is locked" } };
        }
        const key = `${req.profileId}/${req.repoId}`;
        const resumed = pauses.delete(key);
        if (resumed) emit({ profileId: req.profileId, repoId: req.repoId!, pause: null });
        return { ok: true, value: { resumed } };
      }
      throw new Error(`unexpected command ${name}`);
    }
  };
});

vi.mock("../../lib/pwrgit", () => ({
  dispatch: (name: string, req: { profileId: string; repoId?: string }) =>
    main.dispatch(name, req),
  subscribe: (
    channel: string,
    handler: (event: unknown) => void
  ) => {
    if (channel === "remote:automaticSyncPauseChanged") {
      main.handlers.add(handler);
      return () => main.handlers.delete(handler);
    }
    if (channel === "repo:changed") {
      main.repoHandlers.add(handler);
      return () => main.repoHandlers.delete(handler);
    }
    return () => undefined;
  }
}));

import { dismissToast, subscribeToasts, type Toast } from "../../lib/toast";
import { SyncPauseBadge } from "./SyncPauseBadge";
import { pauseToastKey, useAutomaticSyncPauses } from "./useAutomaticSyncPauses";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const pause = (repoId: string, pausedAtMs = 1_000): AutomaticSyncPause => ({
  repoId,
  repoName: repoId,
  pausedAtMs,
  mode: "fetch",
  cpuMs: 18_400,
  command: "fetch"
});

let container: HTMLDivElement;
let root: Root;
let toasts: readonly Toast[] = [];
let toastIds: Set<number>;
let offToasts: () => void;
const rowClick = vi.fn();
let latest: ReturnType<typeof useAutomaticSyncPauses>;

/** The sidebar's use of the hook, cut down to the rows' badges. */
function Harness({ profileId }: { profileId: string | null }) {
  latest = useAutomaticSyncPauses(profileId);
  return (
    <ul>
      {["atlas", "ledger"].map((repoId) => {
        const shown = latest.pauses.get(repoId);
        return (
          <li key={repoId} role="treeitem" tabIndex={-1} data-repo={repoId} onClick={rowClick}>
            {repoId}
            {shown !== undefined && (
              <SyncPauseBadge
                pause={shown}
                repoName={repoId}
                onResume={() => latest.resume(repoId)}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

const flush = () => act(async () => await Promise.resolve());
async function mount(profileId: string | null) {
  await act(async () => root.render(<Harness profileId={profileId} />));
  await flush();
}
const badge = (repoId: string) =>
  container.querySelector<HTMLButtonElement>(`[data-repo="${repoId}"] .badge--warn`);
const pauseToasts = () => toasts.filter((toast) => toast.key?.startsWith("automatic-sync-pause:"));

beforeEach(() => {
  main.pauses.clear();
  main.handlers.clear();
  main.repoHandlers.clear();
  main.hidden.clear();
  main.heldLists.length = 0;
  main.calls.length = 0;
  main.state.holdLists = false;
  main.state.failPause = false;
  main.state.failResume = false;
  rowClick.mockClear();
  toastIds = new Set();
  offToasts = subscribeToasts((next) => {
    toasts = next;
    for (const toast of next) if (toast.key?.startsWith("automatic-sync-pause:")) toastIds.add(toast.id);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  for (const toast of toasts) dismissToast(toast.id);
  offToasts();
});

describe("useAutomaticSyncPauses", () => {
  it("restart: shows a pause main already holds, without the alert", async () => {
    main.pauses.set("work/atlas", pause("atlas"));
    main.pauses.set("personal/ledger", pause("ledger"));
    await mount("work");

    expect(badge("atlas")?.getAttribute("aria-label")).toBe(
      "Scheduled sync paused for atlas. Show details and resume"
    );
    expect(badge("atlas")?.textContent).toContain("Paused");
    // Another profile's pause is not this window's.
    expect(badge("ledger")).toBeNull();
    expect(pauseToasts()).toEqual([]);
    expect(main.calls).toEqual([
      { name: "remote:listAutomaticSyncPauses", req: { profileId: "work" } }
    ]);
  });

  it("live: a trip shows the badge and alerts once; another profile's trip does nothing", async () => {
    await mount("work");
    await act(async () => main.trip("personal", pause("atlas")));
    expect(badge("atlas")).toBeNull();
    expect(pauseToasts()).toEqual([]);

    await act(async () => main.trip("work", pause("atlas")));
    // A repeated delivery of the same transition.
    await act(async () => main.emit({ profileId: "work", repoId: "atlas", pause: pause("atlas") }));

    expect(badge("atlas")).not.toBeNull();
    expect(toastIds.size).toBe(1);
    const [toast] = pauseToasts();
    expect(toast).toMatchObject({
      key: pauseToastKey("atlas"),
      tone: "info",
      title: "Scheduled sync paused",
      sticky: true,
      subject: { repoId: "atlas" }
    });
    expect(toast?.message).toContain("Git used significant CPU while syncing atlas");
    expect(toast?.message).toContain("Fetch and Pull still work when you run them yourself.");
    expect(toast?.facts).toContainEqual({ label: "CPU time", value: "18.4 CPU-seconds" });
  });

  it("restores a persisted pause on unhide without announcing a new trip", async () => {
    main.pauses.set("work/atlas", pause("atlas"));
    main.pauses.set("personal/ledger", pause("ledger"));
    main.hidden.add("work/atlas");
    main.hidden.add("personal/ledger");
    await mount("work");
    expect(badge("atlas")).toBeNull();
    await act(async () => main.unhide("personal", "ledger"));
    expect(main.calls).toHaveLength(1);
    await act(async () => main.unhide("work", "atlas"));
    expect(badge("atlas")).not.toBeNull();
    expect(badge("ledger")).toBeNull();
    expect(pauseToasts()).toEqual([]);
  });

  it("a trip that lands while the list is in flight is announced and kept", async () => {
    main.state.holdLists = true;
    await mount("work");
    // Main snapshotted an empty list; the trip comes after it.
    await act(async () => main.trip("work", pause("ledger")));
    await act(async () => main.heldLists.splice(0).forEach((release) => release()));
    await flush();

    expect(badge("ledger")).not.toBeNull();
    expect(toastIds.size).toBe(1);
  });

  it("ignores older visibility snapshots and retains live changes during the latest request", async () => {
    main.state.holdLists = true;
    main.pauses.set("work/atlas", pause("atlas"));
    main.hidden.add("work/atlas");
    await mount("work");
    await act(async () => main.unhide("work", "atlas"));
    await act(async () => main.trip("work", pause("ledger")));
    const [initial, afterUnhide] = main.heldLists.splice(0);
    await act(async () => afterUnhide!());
    await act(async () => initial!());
    expect(badge("atlas")).not.toBeNull();
    expect(badge("ledger")).not.toBeNull();
    expect(pauseToasts()).toMatchObject([{ subject: { repoId: "ledger" } }]);
  });

  it("resume from the card clears the badge and the alert; a re-trip alerts again", async () => {
    await mount("work");
    await act(async () => main.trip("work", pause("atlas", 1_000)));
    expect(pauseToasts()).toHaveLength(1);

    await act(async () => badge("atlas")!.click());
    const resume = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Resume scheduled sync"
    );
    expect(resume).toBeDefined();
    expect(document.activeElement).toBe(resume);
    expect(document.body.textContent).toContain("18.4 CPU-seconds or more");
    expect(document.body.textContent).toContain("git fetch");
    await act(async () => resume!.click());
    await flush();

    expect(main.calls).toContainEqual({
      name: "remote:resumeAutomaticSync",
      req: { profileId: "work", repoId: "atlas" }
    });
    expect(badge("atlas")).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-repo="atlas"]'));
    expect(pauseToasts()).toEqual([]);
    // Neither the badge nor its portaled card toggles the row under it.
    expect(rowClick).not.toHaveBeenCalled();

    await act(async () => main.trip("work", pause("atlas", 2_000)));
    expect(badge("atlas")).not.toBeNull();
    expect(pauseToasts()).toHaveLength(1);
    expect(toastIds.size).toBe(2);
  });

  it("a failed resume keeps the pause and says why", async () => {
    main.pauses.set("work/atlas", pause("atlas"));
    main.state.failResume = true;
    await mount("work");
    await act(async () => latest.resume("atlas"));
    await flush();

    expect(badge("atlas")).not.toBeNull();
    expect(toasts.find((toast) => toast.tone === "error")).toMatchObject({
      title: "Couldn’t resume scheduled sync",
      message: "database is locked",
      subject: { repoId: "atlas" }
    });
  });

  it("manual pause shows the badge with manual copy, raises no CPU toast, and can be resumed", async () => {
    await mount("work");
    await act(async () => latest.pause("atlas"));
    await flush();

    expect(main.calls).toContainEqual({
      name: "remote:pauseAutomaticSync",
      req: { profileId: "work", repoId: "atlas" }
    });
    expect(badge("atlas")).not.toBeNull();
    expect(pauseToasts()).toEqual([]);

    await act(async () => badge("atlas")!.click());
    expect(document.body.textContent).toContain("Timed fetch and pull skip this repository until you resume.");
    expect(document.body.textContent).not.toContain("CPU-seconds");
    const resume = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Resume scheduled sync"
    );
    await act(async () => resume!.click());
    await flush();
    expect(badge("atlas")).toBeNull();
  });

  it("a failed manual pause leaves the repo running and says why", async () => {
    main.state.failPause = true;
    await mount("work");
    await act(async () => latest.pause("atlas"));
    await flush();

    expect(badge("atlas")).toBeNull();
    expect(toasts.find((toast) => toast.tone === "error")).toMatchObject({
      title: "Couldn’t pause scheduled sync",
      message: "database is locked",
      subject: { repoId: "atlas" }
    });
  });

  it("switching profile drops the old view and hydrates the new one", async () => {
    main.pauses.set("work/atlas", pause("atlas"));
    main.pauses.set("personal/ledger", pause("ledger"));
    await mount("work");
    await mount("personal");

    expect(badge("atlas")).toBeNull();
    expect(badge("ledger")).not.toBeNull();
    // The old subscription is gone: one handler, and it ignores "work".
    expect(main.handlers.size).toBe(1);
    await act(async () => main.trip("work", pause("ledger", 5_000)));
    expect(pauseToasts()).toEqual([]);
  });
});
