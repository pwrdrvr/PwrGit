// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BulkSyncSummary } from "@pwrgit/shared";
import { SidebarToolbar, addMenuReasons, lastRunHint, syncFace } from "./SidebarToolbar";
import { countOutcomes, type BulkSyncLiveProgress } from "./bulk-sync-progress";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The sidebar's one row of profile-wide actions. What these pin: every action
 * the old five-row stack offered is still here under the name the E2E suite
 * and voice control use, Add ▾ explains a disabled entry instead of hiding
 * it, and each entry runs the handler it names.
 */
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

function handlers() {
  return {
    onAddFolder: vi.fn(),
    onFindRepositories: vi.fn(),
    onRescanFolders: vi.fn(),
    onClone: vi.fn(),
    onFork: vi.fn(),
    onSync: vi.fn(),
    onMaintenance: vi.fn()
  };
}

function render(
  props: {
    hasProfile: boolean;
    rootCount: number;
    repoCount: number;
  } & Partial<Parameters<typeof SidebarToolbar>[0]>,
  h = handlers()
) {
  act(() => {
    root.render(<SidebarToolbar {...props} {...h} />);
  });
  return h;
}

const button = (name: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(
    (el) => el.getAttribute("aria-label") === name
  );
  if (found === undefined) throw new Error(`no button named ${name}`);
  return found;
};

const menuItem = (label: string): HTMLButtonElement => {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
  ].find((el) => el.textContent?.startsWith(label) === true);
  if (found === undefined) throw new Error(`no menu item ${label}`);
  return found;
};

describe("addMenuReasons", () => {
  it("names a reason for every entry until a profile has loaded", () => {
    expect(addMenuReasons({ hasProfile: false, rootCount: 0 })).toEqual({
      find: "Load or create a profile first",
      addFolders: "Load or create a profile first",
      rescan: "Load or create a profile first",
      clone: "Load or create a profile first",
      fork: "Load or create a profile first"
    });
  });

  // Clone and Fork create the folder they land in (design/New User Journey -
  // UX Review, card 5a), so with no folder only Rescan, which has nothing to
  // rescan, explains itself.
  it("explains only Rescan with no folder; Find, Add folders, Clone and Fork all work", () => {
    expect(addMenuReasons({ hasProfile: true, rootCount: 0 })).toEqual({
      rescan: "Add a repo folder first"
    });
  });

  it("has nothing to explain once a folder exists", () => {
    expect(addMenuReasons({ hasProfile: true, rootCount: 2 })).toEqual({});
  });
});

describe("SidebarToolbar", () => {
  it("keeps the names the old buttons used, each containing its visible label", () => {
    render({ hasProfile: true, rootCount: 1, repoCount: 3 });
    const pairs: Array<[string, string]> = [
      ["Fetch all repos", "Fetch all"],
      ["Add repositories", "Add"]
    ];
    for (const [name, visible] of pairs) {
      expect(button(name).textContent).toContain(visible);
      expect(name.toLowerCase()).toContain(visible.toLowerCase());
    }
    // Icon-only: the name is the whole label.
    expect(button("Repository maintenance…").textContent).toBe("");
  });

  it("is one sync button: Pull is a choice on it, not a second button", () => {
    render({ hasProfile: true, rootCount: 1, repoCount: 3, syncVerb: "pull" });
    const face = button("Try pull all");
    expect(face.textContent).toContain("Pull all");
    expect(() => button("Fetch all repos")).toThrow();
  });

  it("runs the face and maintenance from one click each", () => {
    const h = render({ hasProfile: true, rootCount: 1, repoCount: 3 });
    act(() => button("Fetch all repos").click());
    act(() => button("Repository maintenance…").click());
    expect(h.onSync).toHaveBeenCalledTimes(1);
    expect(h.onMaintenance).toHaveBeenCalledTimes(1);
  });

  // Lifecycle property: every maintenance activation consumes the toolbar's
  // hover surface. The dialog it opens can later complete, close, or rerender
  // without reviving a tooltip from the button that launched it.
  it("never leaves a maintenance hover tooltip after activation", async () => {
    const h = render({ hasProfile: true, rootCount: 1, repoCount: 3 });
    const maintenance = button("Repository maintenance…");
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (activations) => {
        h.onMaintenance.mockClear();
        for (let activation = 0; activation < activations; activation++) {
          await act(async () => {
            maintenance.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          });
          expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
            "Repository maintenance…"
          );

          await act(async () => maintenance.click());
          // The modal takes focus, then restores it to its trigger on close.
          // That restoration must not replay this activation's hover card.
          await act(async () => {
            maintenance.blur();
            maintenance.focus();
          });
          expect(document.querySelector('[role="tooltip"]')).toBeNull();
        }
        expect(h.onMaintenance).toHaveBeenCalledTimes(activations);
      })
    );
  });

  it("disables the sync button while there is no repository", () => {
    render({ hasProfile: true, rootCount: 0, repoCount: 0 });
    expect(button("Fetch all repos").disabled).toBe(true);
    expect(button("Sync options").disabled).toBe(true);
    expect(button("Repository maintenance…").disabled).toBe(false);
  });

  it("opens Add with Add folders, Rescan, Clone and Fork, and runs the one picked", () => {
    const h = render({ hasProfile: true, rootCount: 1, repoCount: 3 });
    const add = button("Add repositories");
    expect(add.getAttribute("aria-expanded")).toBe("false");
    act(() => add.click());
    expect(add.getAttribute("aria-expanded")).toBe("true");
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent)
    ).toEqual(["Find repositories…", "Add folders…", "Rescan folders", "Clone…", "Fork…"]);
    act(() => menuItem("Find repositories…").click());
    expect(h.onFindRepositories).toHaveBeenCalledTimes(1);
    act(() => add.click());
    act(() => menuItem("Rescan folders").click());
    expect(h.onRescanFolders).toHaveBeenCalledTimes(1);
    act(() => add.click());
    act(() => menuItem("Clone…").click());
    expect(h.onClone).toHaveBeenCalledTimes(1);
    // Picking closes the menu.
    expect(document.querySelector('[role="menu"]')).toBeNull();
    act(() => add.click());
    act(() => menuItem("Fork…").click());
    expect(h.onFork).toHaveBeenCalledTimes(1);
  });

  it("opens Find, Clone and Fork before any folder, and explains Rescan", () => {
    const h = render({ hasProfile: true, rootCount: 0, repoCount: 0 });
    act(() => button("Add repositories").click());
    expect(menuItem("Find repositories…").disabled).toBe(false);
    expect(menuItem("Clone…").disabled).toBe(false);
    expect(menuItem("Fork…").disabled).toBe(false);
    const rescan = menuItem("Rescan folders");
    expect(rescan.disabled).toBe(true);
    expect(rescan.textContent).toContain("Add a repo folder first");
    const addFolders = menuItem("Add folders…");
    expect(addFolders.disabled).toBe(false);
    act(() => addFolders.click());
    expect(h.onAddFolder).toHaveBeenCalledTimes(1);
  });

  it("names the face after the remembered verb and scope", () => {
    render({
      hasProfile: true,
      rootCount: 1,
      repoCount: 3,
      recentCount: 2,
      syncScope: "recent"
    });
    const face = button("Fetch recent repos");
    expect(face.textContent).toContain("Fetch recent");
    expect(face.disabled).toBe(false);
  });

  it("disables a recent face when no repositories qualify for recent sync", () => {
    render({
      hasProfile: true,
      rootCount: 1,
      repoCount: 3,
      recentCount: 0,
      syncVerb: "pull",
      syncScope: "recent"
    });
    expect(button("Try pull recent").disabled).toBe(true);
    // The chevron still opens, so the choice can be changed back.
    expect(button("Sync options").disabled).toBe(false);
  });

  it("opens a running Recent pull after its last eligible repository ages out", () => {
    const props = {
      hasProfile: true, rootCount: 1, repoCount: 2,
      syncVerb: "pull", syncScope: "recent", syncBusy: true
    } as const;
    const h = render({ ...props, recentCount: 1 });
    const face = button("Try pull recent");
    expect(face.disabled).toBe(false);

    render({ ...props, recentCount: 0 }, h);
    expect(face.disabled).toBe(false);
    act(() => face.click());
    expect(h.onSync).toHaveBeenCalledOnce();

    render({ ...props, recentCount: 0, syncBusy: false }, h);
    expect(face.disabled).toBe(true);
  });

  it("keeps the face actionable for an active run regardless of the next run's target count", () => {
    fc.assert(fc.property(
      fc.constantFrom("fetch", "pull"),
      fc.constantFrom("all", "recent"),
      fc.integer({ min: 0, max: 50 }),
      fc.boolean(),
      (syncVerb, syncScope, targetCount, syncBusy) => {
        const props = { hasProfile: true, rootCount: 1, syncVerb, syncScope, syncBusy };
        const repoCount = syncScope === "recent" ? targetCount + 1 : targetCount;
        const h = render({ ...props, repoCount, recentCount: targetCount });
        const name = syncVerb === "pull" ? `Try pull ${syncScope}` : `Fetch ${syncScope} repos`;
        act(() => button(name).click());
        expect(h.onSync).toHaveBeenCalledTimes(syncBusy || targetCount > 0 ? 1 : 0);
      }
    ));
  });

  it("offers the four actions and every interval as radio entries, and stays open for each pick", () => {
    const onPickSync = vi.fn();
    const onPickFetchInterval = vi.fn();
    render({
      hasProfile: true,
      rootCount: 1,
      repoCount: 3,
      recentCount: 2,
      fetchInterval: 5,
      onPickSync,
      onPickFetchInterval
    });
    const chevron = button("Sync options");
    const caret = (): string | null | undefined =>
      chevron.querySelector("path")?.getAttribute("d");
    expect(caret()).toBe("m6 9 6 6 6-6");
    act(() => chevron.click());
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    // The caret points up while its menu is open, as PwrAgnt's Send caret.
    expect(caret()).toBe("m18 15-6-6-6 6");
    const radios = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
    ];
    // An entry with a hint stacks label over hint; read the label alone.
    const label = (el: Element): string | null =>
      (el.querySelector(".pop-menu__stack > span:first-child") ?? el).textContent;
    expect(radios.map(label)).toEqual([
      "Fetch all repositories",
      "Fetch recent repositories",
      "Pull all repositories",
      "Pull recent repositories",
      "Off",
      "Every minute",
      "Every 5 minutes",
      "Every 15 minutes",
      "Every hour"
    ]);
    expect(
      radios.filter((el) => el.getAttribute("aria-checked") === "true").map(label)
    ).toEqual(["Fetch all repositories", "Every 5 minutes"]);
    expect(document.querySelector(".pop-menu__heading")?.textContent).toBe(
      "Fetch automatically"
    );
    act(() => radios[3]!.click());
    expect(onPickSync).toHaveBeenCalledWith("pull", "recent");
    // A setting, not a command: the menu is still there for the next one.
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    act(() =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
        .find((el) => el.textContent === "Every hour")!
        .click()
    );
    expect(onPickFetchInterval).toHaveBeenCalledWith(60);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    // The chevron closes it.
    act(() => chevron.click());
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(caret()).toBe("m6 9 6 6 6-6");
  });

  it("offers Sync forks with upstream as a toggle that leaves the menu open", () => {
    const onToggleSyncForks = vi.fn();
    render({
      hasProfile: true,
      rootCount: 1,
      repoCount: 3,
      syncForksOnBulkPull: true,
      onToggleSyncForks
    });
    act(() => button("Sync options").click());
    const toggle = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')].find((el) =>
      el.textContent?.startsWith("Sync forks with upstream")
    )!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.textContent).toContain("Fast-forward clean fork branches");
    act(() => toggle.click());
    expect(onToggleSyncForks).toHaveBeenCalledWith(false);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("offers Check tags after sync as a toggle that leaves the menu open", () => {
    const onToggleTagCheck = vi.fn();
    render({ hasProfile: true, rootCount: 1, repoCount: 3, tagCheckAfterSync: true, onToggleTagCheck });
    act(() => button("Sync options").click());
    const toggle = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')].find((el) =>
      el.textContent?.startsWith("Check tags after sync")
    )!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.textContent).toContain("Never changes a tag");
    act(() => toggle.click());
    expect(onToggleTagCheck).toHaveBeenCalledWith(false);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("shows no tag toggle until the setting has been read", () => {
    render({ hasProfile: true, rootCount: 1, repoCount: 3, tagCheckAfterSync: null });
    act(() => button("Sync options").click());
    expect(document.querySelector('[role="menuitemcheckbox"]')).toBeNull();
  });

  it("closes the menu and runs the face when the face is clicked", () => {
    const h = render({ hasProfile: true, rootCount: 1, repoCount: 3 });
    act(() => button("Sync options").click());
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    const face = button("Fetch all repos");
    act(() => {
      face.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      face.click();
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(h.onSync).toHaveBeenCalledTimes(1);
  });

  it("marks the face busy while a run is going, and keeps it clickable", () => {
    const h = render({
      hasProfile: true,
      rootCount: 1,
      repoCount: 3,
      syncBusy: true
    });
    const face = button("Fetch all repos");
    expect(face.getAttribute("aria-busy")).toBe("true");
    act(() => face.click());
    expect(h.onSync).toHaveBeenCalledTimes(1);
  });

  it("swaps Pull's arrow for the ring while busy; a circular arrow turns instead", () => {
    render({ hasProfile: true, rootCount: 1, repoCount: 3, syncVerb: "pull", syncBusy: true });
    expect(button("Try pull all").querySelector(".wt-btn__spinner")).not.toBeNull();
  });
});

describe("syncFace", () => {
  it("says what the face does, the schedule, and the last timed result", () => {
    expect(
      syncFace({
        verb: "fetch",
        scope: "recent",
        repoCount: 40,
        recentCount: 1,
        interval: 15,
        busy: false,
        lastAuto: "Last automatic fetch at 2:05 PM: all fetched."
      }).tooltip
    ).toBe(
      "Fetch and prune stale remote-tracking references in 1 repository. Local branches are kept. Includes the current repository and any you opened or committed to in the last 7 days. Fetching automatically every 15 minutes. Last automatic fetch at 2:05 PM: all fetched."
    );
    expect(
      syncFace({ verb: "pull", scope: "all", repoCount: 4, recentCount: 1, interval: 5, busy: false })
        .tooltip
    ).toContain("Pulling automatically every 5 minutes.");
    expect(
      syncFace({ verb: "pull", scope: "all", repoCount: 4, recentCount: 1, interval: 0, busy: true })
    ).toMatchObject({ name: "Try pull all", label: "Pull all", count: 4 });
  });
});

describe("lastRunHint", () => {
  it("says what the last run did, when, and whether the timer ran it", () => {
    const hint = lastRunHint({
      mode: "soft-pull",
      scope: "recent",
      auto: true,
      at: new Date(2026, 9, 29, 14, 5),
      summary: {
        counts: { repos: { success: 20, partial: 9, skipped: 52, failed: 2, cancelled: 0 } },
        results: Array.from({ length: 83 })
      } as unknown as BulkSyncSummary
    });
    expect(hint).toMatch(/^Pulled 29 of 83 repositories · automatic, .+$/);
  });

  it("says when the last run was cancelled", () => {
    const hint = lastRunHint({
      mode: "fetch",
      scope: "all",
      auto: false,
      at: new Date(2026, 9, 29, 14, 5),
      summary: {
        cancelled: true,
        counts: { repos: { success: 3, partial: 0, skipped: 0, failed: 0, cancelled: 80 } },
        results: Array.from({ length: 83 })
      } as unknown as BulkSyncSummary
    });
    expect(hint).toMatch(/^Fetched 3 of 83 repositories · cancelled · \d/);
  });
});

/**
 * A live run's position on the face, in the hover card and in the menu, so a
 * timed run nobody opened still says how far along it is.
 * design/Sync Progress on the Button - UX Review.dc.html, 2a and 3a.
 */
describe("a live run on the sync button", () => {
  const progress: BulkSyncLiveProgress = {
    counts: { ...countOutcomes([]), success: 10, skipped: 1, failed: 1 },
    inFlight: 2,
    queued: 13,
    startedAt: Date.now() - 42_000,
    path: "~/pwrdrvr/PwrAgnt"
  };

  it("adds 12/27 to the face and keeps the button's name and label", () => {
    render({
      hasProfile: true,
      rootCount: 1,
      repoCount: 40,
      recentCount: 27,
      syncVerb: "pull",
      syncScope: "recent",
      syncBusy: true,
      syncProgress: progress
    });
    const face = button("Try pull recent");
    expect(face.textContent).toBe("Pull recent12/27");
    expect(face.getAttribute("aria-description")).toBe(
      "12 of 27 repositories finished, 1 failed"
    );
    expect(container.querySelector(".sidebar-toolbar__progress")).not.toBeNull();
  });

  it("draws nothing extra until the run reports, or once it is over", () => {
    render({ hasProfile: true, rootCount: 1, repoCount: 3, syncVerb: "pull", syncBusy: true });
    expect(button("Try pull all").textContent).toBe("Pull all");
    expect(container.querySelector(".sidebar-toolbar__progress")).toBeNull();
    render({ hasProfile: true, rootCount: 1, repoCount: 3, syncVerb: "pull", syncProgress: progress });
    expect(container.querySelector(".sidebar-toolbar__count")).toBeNull();
  });

  it("draws the run, not the setup, in the hover card", () => {
    render({
      hasProfile: true,
      rootCount: 1,
      repoCount: 40,
      recentCount: 27,
      syncVerb: "pull",
      syncScope: "recent",
      fetchInterval: 5,
      syncBusy: true,
      syncAuto: true,
      syncProgress: progress
    });
    act(() => {
      button("Try pull recent").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const card = document.querySelector(".sync-run-card");
    expect(card?.textContent).toContain("Pulling recent repositories");
    expect(card?.textContent).toContain("12 of 27");
    expect(card?.textContent).toContain("1 failed");
    expect(card?.textContent).toContain("~/pwrdrvr/PwrAgnt");
    expect(card?.textContent).toContain("Automatic · every 5 minutes");
    expect(card?.textContent).toContain("Click to open");
  });
});

describe("syncFace while live", () => {
  it("counts the run once it reports", () => {
    expect(
      syncFace({
        verb: "fetch",
        scope: "all",
        repoCount: 3,
        recentCount: 1,
        interval: 0,
        busy: true,
        progress: {
          counts: { ...countOutcomes([]), success: 1 },
          inFlight: 1,
          queued: 1,
          startedAt: 0,
          path: null
        }
      })
    ).toMatchObject({
      name: "Fetch all repos",
      label: "Fetch all",
      liveCount: "1/3",
      description: "1 of 3 repositories finished"
    });
  });
});
