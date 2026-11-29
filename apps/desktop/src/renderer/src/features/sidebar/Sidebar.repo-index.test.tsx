// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RECENT_MS, type Profile, type Repo, type Worktree } from "@pwrgit/shared";
import { Sidebar } from "./Sidebar";
import { BULK_SYNC_VIEW_KEY, FETCH_INTERVAL_KEY, FETCH_SCOPE_KEY, SYNC_VERB_KEY } from "./bulk-sync-prefs";

const PROFILE = {
  id: "p1",
  name: "Demo",
  email: "demo@example.com",
  mono: "D",
  roots: ["/code"],
  onboardingCompleted: true,
  showInMenu: true
} as Profile;

function worktree(repoId: string, i: number): Worktree {
  return {
    id: `${repoId}:wt${i}`,
    repoId,
    branch: i === 0 ? "main" : `feat/${i}`,
    path: `/code/${repoId}${i === 0 ? "" : `-wt${i}`}`,
    dirty: 0,
    ahead: 0,
    behind: 0,
    behindDefault: 0,
    defaultBranch: "main",
    mergedIntoDefault: false,
    divergedFromDefault: false,
    isDefaultBranch: i === 0,
    pinned: false,
    isPrimary: i === 0
  } as Worktree;
}

const REPOS: Repo[] = ["atlas", "beacon", "cinder"].map(
  (name) =>
    ({
      id: name,
      name,
      path: `/code/${name}`,
      profileId: "p1",
      pinned: false,
      worktrees: [worktree(name, 0), worktree(name, 1)]
    }) as Repo
);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.localStorage.setItem("pwrgit.lens", "All");
  (window as unknown as { pwrgit: unknown }).pwrgit = {
    profileId: "p1",
    platform: "darwin",
    appearance: { theme: "light", resolvedTheme: "light" },
    // Nothing answers: the index needs no reply, and a reply landing after
    // the test's act() would be an unowned update.
    dispatch: () => new Promise(() => undefined),
    on: () => () => undefined
  };
  // jsdom does no layout: give the sidebar room for the index past its floor,
  // and the probe the width of the index's shortest truncation.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const width = this.matches('[data-testid="sidebar"]')
        ? 400
        : this.matches(".repo-index__probe")
          ? 70
          : 0;
      return { top: 0, bottom: 0, left: 0, right: width, width, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    }
  );
  // jsdom has no scrollIntoView; the selection reveal calls it.
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

function render(
  selected: string,
  onSelect: (repo: Repo, w: Worktree) => void,
  {
    repos = REPOS,
    onPersistRepoOrder = () => undefined,
    onSetRepoPin = () => undefined
  }: {
    repos?: Repo[];
    onPersistRepoOrder?: (ids: string[]) => void;
    onSetRepoPin?: (repoId: string, pinned: boolean) => void;
  } = {}
): void {
  const noop = () => undefined;
  act(() => {
    root.render(
      <Sidebar
        profiles={[PROFILE]}
        activeProfile={PROFILE}
        profileLoadState={{ status: "ready" }}
        onRetryProfiles={noop}
        onSwitchProfile={noop}
        repos={repos}
        repoLoadState={{ status: "ready" }}
        onRetryRepos={noop}
        selectedWorktreeId={selected}
        onSelectWorktree={onSelect}
        onSetRepoPin={onSetRepoPin}
        onSetWorktreePin={noop}
        onSetBranchPin={noop}
        onRemoveWorktree={noop}
        onRemoveWorktrees={() => Promise.resolve({ removed: [], failed: [] } as never)}
        onCreateWorktree={() => Promise.resolve(null)}
        onPersistOrder={noop}
        onPersistRepoOrder={onPersistRepoOrder}
        refreshingRepoIds={new Set()}
        onRefreshRepo={noop}
        onRefreshPullRequest={noop}
        onCloneRepo={noop}
        onForkRepo={noop}
        onForkCheckout={noop}
        onAddFolder={noop}
        onExpandRepo={noop}
        onNewProfile={noop}
        onManageProfile={noop}
        platform="darwin"
      />
    );
  });
}

const indexItem = (name: string): HTMLButtonElement =>
  [...container.querySelectorAll<HTMLButtonElement>(".repo-index__item")].find(
    (b) => b.textContent === name
  )!;

describe("Sidebar recent sync scope", () => {
  it("keeps a favorite in Focused but leaves it out of an automatic Pull Recent", async () => {
    const dispatch = vi.spyOn(window.pwrgit, "dispatch");
    const setInterval = vi.spyOn(window, "setInterval");
    localStorage.setItem("pwrgit.lens", "Focused");
    localStorage.setItem(FETCH_SCOPE_KEY, "recent");
    localStorage.setItem(SYNC_VERB_KEY, "pull");
    localStorage.setItem(FETCH_INTERVAL_KEY, "15");
    render("atlas:wt0", () => undefined, {
      repos: [REPOS[0]!, { ...REPOS[1]!, pinned: true }]
    });

    expect(container.querySelector('.repo-row[data-repo-id="beacon"]')).not.toBeNull();
    const tick = setInterval.mock.calls.find(([, delay]) => delay === 15 * 60_000)?.[0];
    expect(typeof tick).toBe("function");
    await act(async () => (tick as () => void)());
    const requests = dispatch.mock.calls.filter(([command]) => command === "remote:bulkSync");
    expect(requests).toEqual([["remote:bulkSync", expect.objectContaining({
      mode: "soft-pull",
      repoIds: ["atlas"]
    })]]);
  });

  it("sends one repo ID per active repository regardless of its pins or number of worktrees", async () => {
    const dispatch = vi.spyOn(window.pwrgit, "dispatch");
    const scenario = fc.record({
      pin: fc.constantFrom("repo", "worktree", "branch", "none"),
      visit: fc.constantFrom("recent", "expired", "none"),
      authored: fc.constantFrom("recent", "expired", "none"),
      worktrees: fc.integer({ min: 2, max: 6 })
    });
    await fc.assert(fc.asyncProperty(
      fc.array(scenario, { minLength: 1, maxLength: 5 }),
      fc.constantFrom("fetch", "pull"),
      async (scenarios, verb) => {
        dispatch.mockClear();
        const now = Date.now();
        const visits: Record<string, number> = {};
        const expected = ["current"];
        const repos = scenarios.map(({ pin, visit, authored, worktrees }, i): Repo => {
          const id = `repo-${i}`;
          // The evidence comes from linked checkouts, possibly more than one.
          if (visit !== "none") visits[`${id}:wt1`] = now - (visit === "recent" ? 1000 : RECENT_MS + 1000);
          if (visit === "recent" || authored === "recent") expected.push(id);
          return {
            id, name: id, path: `/code/${id}`, profileId: PROFILE.id,
            pinned: pin === "repo",
            ...(pin === "branch" ? { pinnedBranches: ["favorite"] } : {}),
            worktrees: Array.from({ length: worktrees }, (_, j) => ({
              ...worktree(id, j),
              pinned: pin === "worktree" && j === 1,
              ...(authored !== "none" && j > 0 ? {
                lastAuthoredAt: new Date(now - (authored === "recent" ? 1000 : RECENT_MS + 1000)).toISOString()
              } : {})
            }))
          };
        });
        // Include a selected checkout and another repo whose only signal is a pin.
        repos.push(
          { ...REPOS[0]!, id: "current", name: "current", path: "/code/current", worktrees: [worktree("current", 0)] },
          { ...REPOS[1]!, pinned: true }
        );
        localStorage.setItem(`pwrgit.focusVisits.${PROFILE.id}`, JSON.stringify(visits));
        localStorage.setItem(FETCH_SCOPE_KEY, "recent");
        localStorage.setItem(SYNC_VERB_KEY, verb);
        localStorage.setItem(BULK_SYNC_VIEW_KEY, "toast");
        try {
          render("current:wt0", () => undefined, { repos });
          const name = verb === "fetch" ? "Fetch recent repos" : "Try pull recent";
          await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!.click());
          const requests = dispatch.mock.calls.filter(([command]) => command === "remote:bulkSync");
          expect(requests).toHaveLength(1);
          const request = requests[0]![1] as { mode: string; repoIds: string[] };
          expect(request.mode).toBe(verb === "fetch" ? "fetch" : "soft-pull");
          expect(request.repoIds.toSorted()).toEqual(expected.toSorted());
        } finally {
          act(() => root.unmount());
          root = createRoot(container);
        }
      }
    ), { numRuns: 40 });
  });
});

describe("Sidebar's repository index", () => {
  it("is drawn beside the tree, outside it, when the sidebar has room", () => {
    render("atlas:wt0", () => undefined);
    const nav = container.querySelector('nav[aria-label="Repository index"]');
    expect(nav).not.toBeNull();
    expect(container.querySelector('[role="tree"]')!.contains(nav)).toBe(false);
  });

  it("selects a picked repository the way its row does, so only one reads as selected", () => {
    const onSelect = vi.fn();
    render("atlas:wt0", onSelect);
    expect(indexItem("atlas").className).toContain("is-selected");

    act(() => indexItem("cinder").click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![1].id).toBe("cinder:wt0");
    // And it opens, like the row.
    const row = container.querySelector('.repo-row[data-repo-id="cinder"]')!;
    expect(row.getAttribute("aria-expanded")).toBe("true");

    render("cinder:wt0", onSelect);
    expect(container.querySelectorAll(".repo-index__item.is-selected")).toHaveLength(1);
    expect(indexItem("cinder").className).toContain("is-selected");
  });

  it("keeps a selection that is already in the picked repository", () => {
    const onSelect = vi.fn();
    render("beacon:wt1", onSelect);
    act(() => indexItem("beacon").click());
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("Moving repositories from the index", () => {
  const PINNED = REPOS.map((repo) => ({ ...repo, pinned: true }));

  /** jsdom has no DragEvent; the hook reads only these fields. */
  function dragger() {
    const store = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      get types() {
        return [...store.keys()];
      },
      setData: (type: string, value: string) => store.set(type, value),
      getData: (type: string) => store.get(type) ?? ""
    };
    return (target: Element, type: string): void => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { dataTransfer, clientY: 0 });
      act(() => {
        target.dispatchEvent(event);
      });
    };
  }

  it("drags names in every lens, pinned or not", () => {
    render("atlas:wt0", () => undefined);
    expect(indexItem("atlas").getAttribute("draggable")).toBe("true");

    for (const lens of ["All", "Pinned", "Focused"]) {
      window.localStorage.setItem("pwrgit.lens", lens);
      act(() => root.unmount());
      root = createRoot(container);
      render("atlas:wt0", () => undefined, { repos: PINNED });
      expect(indexItem("atlas").getAttribute("draggable")).toBe("true");
    }
  });

  describe("the ghost Pin slot, with nothing pinned", () => {
    const slots = (): Element[] => [
      ...container.querySelectorAll(".repo-pin-slot, .repo-index__pin-slot")
    ];
    /** The slot opens a task after the drag starts. */
    const settle = (): Promise<void> =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

    it("opens in both columns while a repository is held, and closes after", async () => {
      render("atlas:wt0", () => undefined);
      expect(slots()).toHaveLength(0);
      const fire = dragger();
      fire(indexItem("beacon"), "dragstart");
      // Not in `dragstart` itself: it moves every row down.
      expect(slots()).toHaveLength(0);
      await settle();
      expect(slots().map((slot) => slot.textContent)).toEqual(["Pin", "Pin"]);
      // Outside the tree, which may own only rows and groups.
      expect(container.querySelector('[role="tree"] .repo-pin-slot')).toBeNull();
      fire(indexItem("beacon"), "dragend");
      expect(slots()).toHaveLength(0);
    });

    it("pins on a drop inside the slot, from either column, and nowhere else", async () => {
      const persist = vi.fn();
      const pin = vi.fn();
      render("atlas:wt0", () => undefined, { onPersistRepoOrder: persist, onSetRepoPin: pin });
      const fire = dragger();
      fire(indexItem("beacon"), "dragstart");
      fire(indexItem("cinder"), "dragover");
      fire(indexItem("cinder"), "drop");
      expect(pin).not.toHaveBeenCalled();

      fire(container.querySelector('.repo-row[data-repo-id="beacon"]')!, "dragstart");
      await settle();
      const slot = container.querySelector(".repo-index__pin-slot")!;
      fire(slot, "dragover");
      expect(slot.className).toContain("is-drop-target");
      expect(container.querySelector(".repo-pin-slot")!.className).toContain("is-drop-target");
      fire(slot, "drop");
      expect(pin).toHaveBeenCalledExactlyOnceWith("beacon", true);
      expect(persist).not.toHaveBeenCalled();
    });

    it("is not offered once something is pinned: the seam is the target", async () => {
      render("atlas:wt0", () => undefined, { repos: PINNED.map((r, i) => (i === 0 ? r : { ...r, pinned: false })) });
      const fire = dragger();
      fire(indexItem("beacon"), "dragstart");
      await settle();
      expect(slots()).toHaveLength(0);
    });
  });

  describe("across the seam", () => {
    // beacon and cinder are pinned, in that order; atlas and delta are not.
    const MIXED = [
      ...REPOS,
      { ...(REPOS[0] as Repo), id: "delta", name: "delta", path: "/code/delta", worktrees: [] }
    ].map((repo) =>
      repo.id === "cinder"
        ? { ...repo, pinned: true, order: 1 }
        : repo.id === "beacon"
          ? { ...repo, pinned: true, order: 0 }
          : repo
    );
    const order = (selector: string, attribute: string): string[] =>
      [...container.querySelectorAll(selector)].map(
        (el) => el.getAttribute(attribute) ?? "seam"
      );

    it("lists the pins first in both columns, with one seam after them", () => {
      render("atlas:wt0", () => undefined, { repos: MIXED });
      expect(
        order(".repo-index__item, .repo-index__seam", "data-index-id").slice(0, 4)
      ).toEqual(["beacon", "cinder", "seam", "atlas"]);
      expect(order(".repo-row, .repo-seam", "data-repo-id").slice(0, 4)).toEqual([
        "beacon",
        "cinder",
        "seam",
        "atlas"
      ]);
      // The seam is never a child of the tree: the last pin's block holds it,
      // so every row stays a direct child and none changes parent on a pin.
      const tree = container.querySelector('[role="tree"]')!;
      expect(
        [...tree.children].every((child) => child.classList.contains("repo-block"))
      ).toBe(true);
      expect(
        container
          .querySelector(".repo-seam")!
          .parentElement!.querySelector(".repo-row")!
          .getAttribute("data-repo-id")
      ).toBe("cinder");
      // Only pins carry the grip.
      expect(
        [...container.querySelectorAll(".repo-row.is-arrangeable")].map((row) =>
          row.getAttribute("data-repo-id")
        )
      ).toEqual(["beacon", "cinder"]);
    });

    it("pins an unpinned repository where it is dropped among the pins", () => {
      const persist = vi.fn();
      const pin = vi.fn();
      render("atlas:wt0", () => undefined, {
        repos: MIXED,
        onPersistRepoOrder: persist,
        onSetRepoPin: pin
      });
      const fire = dragger();
      fire(indexItem("delta"), "dragstart");
      fire(indexItem("beacon"), "dragover");
      fire(indexItem("beacon"), "drop");
      expect(pin).toHaveBeenCalledExactlyOnceWith("delta", true);
      expect(persist).toHaveBeenCalledExactlyOnceWith(["beacon", "delta", "cinder"]);
    });

    it("unpins a pin dropped on the seam or below it, and lights the seam", () => {
      const persist = vi.fn();
      const pin = vi.fn();
      render("atlas:wt0", () => undefined, {
        repos: MIXED,
        onPersistRepoOrder: persist,
        onSetRepoPin: pin
      });
      const fire = dragger();
      const row = container.querySelector('.repo-row[data-repo-id="atlas"]')!;
      fire(indexItem("beacon"), "dragstart");
      fire(row, "dragover");
      // No line between two rows below the seam: nothing lands there.
      expect(row.className).not.toContain("is-drop-");
      expect(container.querySelector(".repo-seam")!.className).toContain("is-drop-target");
      expect(container.querySelector(".repo-seam")!.textContent).toBe("Unpin");
      expect(container.querySelector(".repo-index__seam")!.className).toContain(
        "is-drop-target"
      );
      fire(row, "drop");
      expect(pin).toHaveBeenCalledExactlyOnceWith("beacon", false);
      expect(persist).not.toHaveBeenCalled();

      fire(indexItem("cinder"), "dragstart");
      fire(container.querySelector(".repo-index__seam")!, "dragover");
      fire(container.querySelector(".repo-index__seam")!, "drop");
      expect(pin).toHaveBeenLastCalledWith("cinder", false);
    });

    it("refuses a drop between two repositories below the seam", () => {
      const persist = vi.fn();
      const pin = vi.fn();
      render("atlas:wt0", () => undefined, {
        repos: MIXED,
        onPersistRepoOrder: persist,
        onSetRepoPin: pin
      });
      const fire = dragger();
      fire(indexItem("delta"), "dragstart");
      fire(indexItem("atlas"), "dragover");
      fire(indexItem("atlas"), "drop");
      expect(pin).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
    });

    it("pins at the end of the pins on a drop on the seam itself", () => {
      const persist = vi.fn();
      const pin = vi.fn();
      render("atlas:wt0", () => undefined, {
        repos: MIXED,
        onPersistRepoOrder: persist,
        onSetRepoPin: pin
      });
      const fire = dragger();
      fire(indexItem("atlas"), "dragstart");
      fire(container.querySelector(".repo-seam")!, "dragover");
      expect(container.querySelector(".repo-seam")!.textContent).toBe("Pin");
      fire(container.querySelector(".repo-seam")!, "drop");
      expect(pin).toHaveBeenCalledExactlyOnceWith("atlas", true);
      expect(persist).toHaveBeenCalledExactlyOnceWith(["beacon", "cinder", "atlas"]);
    });
  });

  it("drops a name through the tree's own reorder, and the tree shows the aim", () => {
    window.localStorage.setItem("pwrgit.lens", "Pinned");
    const persist = vi.fn();
    render("beacon:wt0", () => undefined, { repos: PINNED, onPersistRepoOrder: persist });
    const fire = dragger();
    const treeRow = (id: string) =>
      container.querySelector(`.repo-row[data-repo-id="${id}"]`)!;

    fire(indexItem("atlas"), "dragstart");
    expect(indexItem("atlas").className).toContain("is-dragging");
    expect(treeRow("atlas").className).toContain("is-dragging");

    // jsdom lays nothing out, so every pointer is in a box's lower half.
    fire(indexItem("cinder"), "dragover");
    expect(indexItem("cinder").parentElement!.className).toBe("is-drop-after");
    expect(treeRow("cinder").className).toContain("is-drop-after");

    fire(indexItem("cinder"), "drop");
    expect(persist).toHaveBeenCalledExactlyOnceWith(["beacon", "cinder", "atlas"]);
  });

  it("takes a name dropped on a tree row, as one drag", () => {
    window.localStorage.setItem("pwrgit.lens", "Pinned");
    const persist = vi.fn();
    render("beacon:wt0", () => undefined, { repos: PINNED, onPersistRepoOrder: persist });
    const fire = dragger();
    fire(indexItem("cinder"), "dragstart");
    const row = container.querySelector('.repo-row[data-repo-id="beacon"]')!;
    fire(row, "dragover");
    fire(row, "drop");
    expect(persist).toHaveBeenCalledExactlyOnceWith(["atlas", "beacon", "cinder"]);
  });

  it("moves a name with ⌘⇧↓, as its tree row moves", () => {
    window.localStorage.setItem("pwrgit.lens", "Pinned");
    const persist = vi.fn();
    render("beacon:wt0", () => undefined, { repos: PINNED, onPersistRepoOrder: persist });
    // The announcement lands a frame after the clear (lib/announce).
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    act(() => indexItem("atlas").focus());
    act(() => {
      indexItem("atlas").dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          metaKey: true,
          shiftKey: true,
          bubbles: true
        })
      );
    });
    expect(persist).toHaveBeenCalledExactlyOnceWith(["beacon", "atlas", "cinder"]);
    expect(document.getElementById("pwrgit-live-region")?.textContent).toBe(
      "atlas moved to 2 of 3."
    );
  });

  describe("grouped by folder", () => {
    const TWO_ROOTS = { ...PROFILE, roots: ["/code", "/oss"] } as Profile;
    // atlas, beacon under /code; cinder under /oss.
    const GROUPED = PINNED.map((repo) =>
      repo.id === "cinder" ? { ...repo, path: "/oss/cinder" } : repo
    );
    function renderGrouped(persist: (ids: string[]) => void): void {
      window.localStorage.setItem("pwrgit.lens", "Pinned");
      act(() => {
        root.render(
          <Sidebar
            profiles={[TWO_ROOTS]}
            activeProfile={TWO_ROOTS}
            profileLoadState={{ status: "ready" }}
            onRetryProfiles={() => undefined}
            onSwitchProfile={() => undefined}
            repos={GROUPED}
            repoLoadState={{ status: "ready" }}
            onRetryRepos={() => undefined}
            selectedWorktreeId="atlas:wt0"
            onSelectWorktree={() => undefined}
            onSetRepoPin={() => undefined}
            onSetWorktreePin={() => undefined}
            onSetBranchPin={() => undefined}
            onRemoveWorktree={() => undefined}
            onRemoveWorktrees={() => Promise.resolve({ removed: [], failed: [] } as never)}
            onCreateWorktree={() => Promise.resolve(null)}
            onPersistOrder={() => undefined}
            onPersistRepoOrder={persist}
            refreshingRepoIds={new Set()}
            onRefreshRepo={() => undefined}
            onRefreshPullRequest={() => undefined}
            onCloneRepo={() => undefined}
            onForkRepo={() => undefined}
            onForkCheckout={() => undefined}
            onAddFolder={() => undefined}
            onExpandRepo={() => undefined}
            onNewProfile={() => undefined}
            onManageProfile={() => undefined}
            platform="darwin"
          />
        );
      });
    }
    const chord = (target: Element, key: string): void => {
      act(() => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", { key, metaKey: true, shiftKey: true, bubbles: true })
        );
      });
    };

    it("gathers the pins in a Pinned group above the folders", () => {
      renderGrouped(() => undefined);
      expect(
        [...container.querySelectorAll(".repo-group")].map((group) =>
          group.getAttribute("aria-label")
        )
      ).toEqual(["Pinned (3 repos)"]);
      expect(container.querySelectorAll(".repo-seam")).toHaveLength(1);
    });

    it("moves a pin past one from another folder: the pins are one list", () => {
      const persist = vi.fn();
      renderGrouped(persist);
      // beacon is under /code, cinder under /oss.
      chord(indexItem("beacon"), "ArrowDown");
      expect(persist).toHaveBeenCalledExactlyOnceWith(["atlas", "cinder", "beacon"]);
    });

    it("stops a key move at the ends of the pins, from the index and the tree", () => {
      const persist = vi.fn();
      renderGrouped(persist);
      chord(indexItem("cinder"), "ArrowDown");
      chord(container.querySelector('.repo-row[data-repo-id="atlas"]')!, "ArrowUp");
      expect(persist).not.toHaveBeenCalled();
    });

    it("moves a tree row among the pins", () => {
      const persist = vi.fn();
      renderGrouped(persist);
      chord(container.querySelector('.repo-row[data-repo-id="beacon"]')!, "ArrowUp");
      expect(persist).toHaveBeenCalledExactlyOnceWith(["beacon", "atlas", "cinder"]);
    });
  });
});


// Repo Index Context Menu, 2a and 2b. PwrAgnt's project index opens the project
// header's own menu; the index here opens the tree row's own menu. The row's
// menu is the oracle: whatever it lists, the name must list, in its order.
describe("A right-click on an index name", () => {
  const menuOf = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('[role="menu"]');
  const entries = (menu: HTMLElement | null): string[] =>
    [...(menu?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])].map(
      (item) =>
        `${item.textContent ?? ""}${item.hasAttribute("disabled") ? " [disabled]" : ""}`
    );
  const rightClick = (target: Element): void => {
    act(() => {
      target.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 40 })
      );
    });
  };
  const escape = (): void => {
    act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
  };
  const PINS: Repo[] = REPOS.map((repo) =>
    repo.id === "cinder" ? repo : { ...repo, pinned: true }
  );

  for (const name of ["atlas", "beacon", "cinder"]) {
    it(`opens ${name}'s tree-row menu, entry for entry`, () => {
      render("atlas:wt0", () => undefined, { repos: PINS });
      rightClick(container.querySelector(`.repo-row[data-repo-id="${name}"]`)!);
      const fromRow = menuOf();
      expect(fromRow?.getAttribute("aria-label")).toBe(`${name} actions`);
      const rowEntries = entries(fromRow);
      escape();
      expect(menuOf()).toBeNull();

      rightClick(indexItem(name));
      const fromIndex = menuOf();
      expect(fromIndex?.getAttribute("aria-label")).toBe(`${name} actions`);
      expect(entries(fromIndex)).toEqual(rowEntries);
    });
  }

  it("pins an unpinned repository, as its star does", () => {
    const onSetRepoPin = vi.fn();
    render("atlas:wt0", () => undefined, { onSetRepoPin });
    rightClick(indexItem("beacon"));
    const pin = [...menuOf()!.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Pin repository"
    )!;
    act(() => pin.click());
    expect(onSetRepoPin).toHaveBeenCalledExactlyOnceWith("beacon", true);
    expect(menuOf()).toBeNull();
  });

  it("moves a pin through ⌘⇧↓'s own move, disabled at the ends", () => {
    const persist = vi.fn();
    render("atlas:wt0", () => undefined, { repos: PINS, onPersistRepoOrder: persist });
    rightClick(indexItem("atlas"));
    expect(entries(menuOf()).slice(0, 3)).toEqual([
      "Unpin repository",
      "Move up⇧⌘↑ [disabled]",
      "Move down⇧⌘↓"
    ]);
    const down = [...menuOf()!.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent?.startsWith("Move down")
    )!;
    expect(down.getAttribute("aria-keyshortcuts")).toBe("Meta+Shift+ArrowDown");
    act(() => down.click());
    expect(persist).toHaveBeenCalledExactlyOnceWith(["beacon", "atlas"]);
  });

  it("forgets a request whose repository left the list, so it never reopens by itself", () => {
    render("atlas:wt0", () => undefined);
    rightClick(indexItem("cinder"));
    expect(menuOf()?.getAttribute("aria-label")).toBe("cinder actions");
    render("atlas:wt0", () => undefined, { repos: REPOS.filter((r) => r.id !== "cinder") });
    expect(menuOf()).toBeNull();
    render("atlas:wt0", () => undefined);
    expect(menuOf()).toBeNull();
  });

  it("opens from the Menu key under the name, and gives focus back on Escape", () => {
    render("atlas:wt0", () => undefined);
    act(() => indexItem("beacon").focus());
    act(() => {
      indexItem("beacon").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true, cancelable: true })
      );
    });
    expect(menuOf()?.getAttribute("aria-label")).toBe("beacon actions");
    escape();
    expect(menuOf()).toBeNull();
    expect(document.activeElement).toBe(indexItem("beacon"));
  });
});
