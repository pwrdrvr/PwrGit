// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type Repo, type RepoRefs, type Worktree } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: () => () => undefined
}));
const announceMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/announce", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/announce")>()),
  announce: announceMock
}));
vi.mock("../../lib/toast", () => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn()
}));

import { RepoRow } from "./RepoRow";
import { useProjectCard } from "./ProjectCard";
import { cardFitsBeside } from "./project-card";
import { ChangeRequestSelectionContext } from "../change-request/change-request-selection";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse("2026-10-05T12:00:00Z");
const OPEN_KEY = "pwrgit.unpinnedWorktreesOpen.repo-1";

function wt(partial: Partial<Worktree> & { id: string; branch: string }): Worktree {
  return {
    repoId: "repo-1",
    path: `/repos/widget-${partial.id}`,
    dirty: 0,
    ahead: 0,
    behind: 0,
    behindDefault: 0,
    defaultBranch: "main",
    mergedIntoDefault: false,
    divergedFromDefault: false,
    isDefaultBranch: false,
    pinned: false,
    isPrimary: false,
    ...partial
  };
}

// Eight in flight, newest first, and three finished whose upstream is gone.
const worktrees = [
  wt({ id: "primary", branch: "main", isPrimary: true, isDefaultBranch: true }),
  ...Array.from({ length: 8 }, (_, i) =>
    wt({
      id: `live-${i}`,
      branch: `feat/live-${i}`,
      ahead: 1,
      lastActivityAt: new Date(NOW - (i + 1) * 60_000).toISOString()
    })
  ),
  ...Array.from({ length: 3 }, (_, i) =>
    wt({
      id: `done-${i}`,
      branch: `chore/done-${i}`,
      tracking: "upstream_missing",
      lastActivityAt: new Date(NOW - i * 1000).toISOString()
    })
  )
];
const repo: Repo = {
  id: "repo-1",
  name: "widget",
  path: "/repos/widget",
  profileId: "profile-1",
  pinned: false,
  worktrees
};
const refs: RepoRefs = { branches: [], previewTags: [], tagCount: 0, remotes: [] };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:refs") return Promise.resolve(ok(refs));
    if (channel === "repo:projectCard") {
      return Promise.resolve(ok({ remotes: [], checkouts: [] }));
    }
    if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
    if (channel === "pr:openList") {
      return Promise.resolve(ok({ forge: null, fetchedAt: null, truncated: false, entries: [], remotes: [] }));
    }
    return Promise.resolve(ok({ rows: [], total: 0 }));
  });
  Element.prototype.scrollIntoView = vi.fn();
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  vi.resetAllMocks();
});

const onReorder = vi.fn();
const onHideRepo = vi.fn();
const onRemoveRepo = vi.fn();

async function render(
  selectedWorktreeId: string | null,
  changeRequestKey: string | null = null
): Promise<void> {
  const noop = () => undefined;
  await act(async () => {
    root.render(
      <ChangeRequestSelectionContext.Provider
        value={{ selectedKey: changeRequestKey, select: noop, clear: noop }}
      >
        <RepoRow
          repo={repo}
          expanded
          containsSelection={selectedWorktreeId !== null}
          selectedWorktreeId={selectedWorktreeId}
          selectedIds={new Set()}
          sort="recent"
          customOrder={undefined}
          now={NOW}
          focused={false}
          focusContext={{ selectedWorktreeId, visits: {} }}
          onToggleExpand={noop}
          onToggleRepoPin={noop}
          refreshing={false}
          onRefreshWorktrees={noop}
          onSelectWorktree={noop}
          onContextWorktree={noop}
          onToggleWorktreePin={noop}
          onToggleBranchPin={noop}
          onRemoveWorktree={noop}
          onRefreshPullRequest={noop}
          onRemoveSelected={noop}
          onClearSelected={noop}
          onCycleSort={noop}
          onReorder={onReorder}
          onNewWorktree={noop}
          onRevealWorktree={noop}
          onCreateWorktreeFromRef={noop}
          onForkRepo={noop}
          onHideRepo={onHideRepo}
          onRemoveRepo={onRemoveRepo}
          arrangeable={false}
          dragProps={{ draggable: false }}
          dragging={false}
          dropPosition={null}
          focusable
          onRowKeyDown={noop}
          onRowFocus={noop}
          isPostDragClick={() => false}
          posinset={1}
          setsize={1}
          platform="darwin"
        />
      </ChangeRequestSelectionContext.Provider>
    );
  });
}

const branches = (selector: string): string[] =>
  [...container.querySelectorAll(`${selector} .wt-row__branch`)].map(
    (el) => el.textContent ?? ""
  );
const ghost = (): HTMLElement | null =>
  container.querySelector<HTMLElement>(".wt-row.is-ghost");

describe("RepoRow's Other worktrees past the cap", () => {
  it("draws six in-flight rows, then Finished and View all", async () => {
    window.localStorage.setItem(OPEN_KEY, "1");
    await render(null);
    expect(branches(".wt-section__body")).toEqual(
      Array.from({ length: 6 }, (_, i) => `feat/live-${i}`)
    );
    // The heading still counts everything it holds.
    expect(container.querySelector(".wt-section__toggle")?.textContent).toBe(
      "Worktrees11"
    );
    expect(container.querySelector(".wt-finished")?.textContent).toBe(
      "Finished3review…"
    );
    expect(container.querySelector(".wt-view-all")?.textContent).toBe(
      "View all 11 worktrees…"
    );
    expect(ghost()).toBeNull();
  });

  it("ghosts the row you are on below the six, tagged with its bucket", async () => {
    window.localStorage.setItem(OPEN_KEY, "1");
    await render("done-1");
    const row = ghost()!;
    expect(row.textContent).toContain("chore/done-1");
    expect(row.querySelector(".wt-tag--ghost")?.textContent).toBe("Finished");
    expect(row.previousElementSibling?.className).toBe("wt-ghost-sep");
    // In the arrow-key walk where it is drawn: primary, the six, then it.
    expect(row.getAttribute("aria-posinset")).toBe("8");
    expect(row.getAttribute("aria-setsize")).toBe("8");
    expect(row.getAttribute("draggable")).not.toBe("true");

    await render("live-7");
    expect(ghost()?.querySelector(".wt-tag--ghost")?.textContent).toBe("In flight");
    // A row inside the six is selected in place.
    await render("live-2");
    expect(ghost()).toBeNull();
  });

  // While a pull request is on screen it holds the selection, and the
  // worktree it will return to is not drawn as selected — or as a visitor.
  it("draws no ghost while a change request holds the selection", async () => {
    window.localStorage.setItem(OPEN_KEY, "1");
    await render("done-1", "repo-1:origin#803");
    expect(ghost()).toBeNull();
    expect(container.querySelector(".wt-ghost-sep")).toBeNull();
    await render("done-1");
    expect(ghost()).not.toBeNull();
  });

  it("keeps a closed disclosure closed, and ghosts above it", async () => {
    await render("live-3");
    const toggle = container.querySelector(".wt-section__toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".wt-section__body")).toBeNull();
    const row = ghost()!;
    expect(row.closest(".wt-section__elevated")).not.toBeNull();
    expect(row.querySelector(".wt-tag--ghost")?.textContent).toBe("↓ Other");
    expect(window.localStorage.getItem(OPEN_KEY)).toBe("0");
  });

  // ⌘⇧↑/↓ moves a row past its drawn neighbour only. The seventh in-flight
  // row and the finished ones are not drawn, so the sixth has nowhere to go.
  it("reorders among the drawn rows and announces the drawn position", async () => {
    window.localStorage.setItem(OPEN_KEY, "1");
    await render(null);
    const row = (id: string): HTMLElement =>
      [...container.querySelectorAll<HTMLElement>("[data-wt-id]")].find(
        (el) => el.dataset["wtId"] === id
      )!;
    const chord = (target: HTMLElement): void => {
      act(() => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            metaKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true
          })
        );
      });
    };

    chord(row("live-0"));
    const moved = onReorder.mock.lastCall?.[0] as string[];
    expect(moved.indexOf("live-0")).toBe(moved.indexOf("live-1") + 1);
    // Primary is 1, live-1 was 3: live-0 takes its slot.
    expect(announceMock).toHaveBeenLastCalledWith(
      expect.stringContaining("moved to 3 of 7.")
    );

    onReorder.mockClear();
    chord(row("live-5"));
    expect(onReorder).not.toHaveBeenCalled();
  });
});

describe("RepoRow's actions menu", () => {
  // The CSS shows the kebab at rest on this class, so the repository you are
  // in never hides its menu behind the primary checkout's look-alike.
  it("marks the row that holds the selection", async () => {
    await render(null);
    const row = (): Element | null => container.querySelector(".repo-row");
    expect(row()?.classList.contains("holds-selection")).toBe(false);
    await render("done-1");
    expect(row()?.classList.contains("holds-selection")).toBe(true);
  });

  const openMenu = async (): Promise<HTMLElement[]> => {
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="widget actions"]'
    );
    expect(trigger).not.toBeNull();
    await act(async () => trigger?.click());
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  };

  it("ends with Hide and Remove, as plain entries", async () => {
    await render(null);
    const items = await openMenu();
    const labels = items.map((item) => item.textContent ?? "");
    expect(labels.at(-2)).toBe("Hide repository");
    expect(labels.at(-1)).toBe("Remove repository…");
    expect(items.at(-1)?.className).toContain("pop-menu__item--danger");
    await act(async () => items.at(-2)?.click());
    expect(onHideRepo).toHaveBeenCalledTimes(1);
    const again = await openMenu();
    await act(async () => again.at(-1)?.click());
    expect(onRemoveRepo).toHaveBeenCalledTimes(1);
  });
});

// Sidebar Section Headings, 3a and 3d: one ladder per repository block, and
// the row's own count in both of the forms its steps swap between.
describe("RepoRow's section headings", () => {
  it("wraps every heading the block draws in one .repo-sections", async () => {
    await render(null);
    const sections = container.querySelector(".repo-sections");
    expect(sections?.querySelector(".wt-section__head")).not.toBeNull();
    expect(sections?.querySelectorAll(".ref-section__head-wrap").length).toBeGreaterThanOrEqual(3);
    // The worktree heading draws its glyph and keeps its words in its name.
    const toggle = sections?.querySelector(".wt-section__toggle");
    expect(toggle?.querySelector(".ref-section__glyph svg")).not.toBeNull();
    expect(toggle?.textContent).toContain("Worktrees");
  });

  it("draws the worktree count in words and as the glyph form", async () => {
    await render(null);
    expect(container.querySelector(".repo-row__wtcount")?.textContent).toBe("11 wts");
    const glyph = container.querySelector(".repo-row__wtglyph");
    expect(glyph?.getAttribute("aria-hidden")).toBe("true");
    expect(glyph?.textContent).toBe("11");
    expect(glyph?.querySelector("svg")).not.toBeNull();
  });
});

describe("RepoRow name tooltip suppression when project card applies", () => {
  it("suppresses the truncated-name hover tooltip whenever the project card fits beside the sidebar", async () => {
    const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
    try {
      await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 400, max: 1400 }),
        fc.integer({ min: 240, max: 460 }),
        fc.boolean(),
        async (viewportWidth, sidebarWidth, truncated) => {
          Object.defineProperty(window, "innerWidth", {
            configurable: true,
            value: viewportWidth
          });
          const rectSpy = vi
            .spyOn(HTMLElement.prototype, "getBoundingClientRect")
            .mockImplementation(function (this: HTMLElement) {
              if (this.classList.contains("pane--sidebar")) {
                return {
                  left: 0,
                  top: 0,
                  right: sidebarWidth,
                  bottom: 800,
                  width: sidebarWidth,
                  height: 800,
                  x: 0,
                  y: 0,
                  toJSON: () => ({})
                } as DOMRect;
              }
              return {
                left: 16,
                top: 120,
                right: 180,
                bottom: 144,
                width: 164,
                height: 24,
                x: 16,
                y: 120,
                toJSON: () => ({})
              } as DOMRect;
            });

          const noop = () => undefined;
          function Harness() {
            const projectCard = useProjectCard({
              repos: [repo],
              platform: "darwin",
              onJump: noop,
              onConsolidate: noop
            });
            return (
              <div className="pane--sidebar">
                <ChangeRequestSelectionContext.Provider
                  value={{ selectedKey: null, select: noop, clear: noop }}
                >
                  <RepoRow
                    repo={repo}
                    expanded={false}
                    containsSelection={false}
                    selectedWorktreeId={null}
                    selectedIds={new Set()}
                    sort="recent"
                    customOrder={undefined}
                    now={NOW}
                    focused={false}
                    focusContext={{ selectedWorktreeId: null, visits: {} }}
                    onToggleExpand={noop}
                    onToggleRepoPin={noop}
                    refreshing={false}
                    onRefreshWorktrees={noop}
                    onSelectWorktree={noop}
                    onContextWorktree={noop}
                    onToggleWorktreePin={noop}
                    onToggleBranchPin={noop}
                    onRemoveWorktree={noop}
                    onRefreshPullRequest={noop}
                    onRemoveSelected={noop}
                    onClearSelected={noop}
                    onCycleSort={noop}
                    onReorder={onReorder}
                    onNewWorktree={noop}
                    onRevealWorktree={noop}
                    onCreateWorktreeFromRef={noop}
                    onForkRepo={noop}
                    onHideRepo={onHideRepo}
                    onRemoveRepo={onRemoveRepo}
                    projectCard={projectCard.trigger}
                    arrangeable={false}
                    dragProps={{ draggable: false }}
                    dragging={false}
                    dropPosition={null}
                    focusable
                    onRowKeyDown={noop}
                    onRowFocus={noop}
                    isPostDragClick={() => false}
                    posinset={1}
                    setsize={1}
                    platform="darwin"
                  />
                </ChangeRequestSelectionContext.Provider>
                {projectCard.tooltipNode}
              </div>
            );
          }

          try {
            await act(async () => {
              root.render(<Harness />);
            });
            const nameEl = container.querySelector<HTMLElement>(".repo-row__name")!;
            Object.defineProperty(nameEl, "scrollWidth", {
              configurable: true,
              value: truncated ? 220 : 80
            });
            Object.defineProperty(nameEl, "clientWidth", {
              configurable: true,
              value: 100
            });

            await act(async () => {
              nameEl.dispatchEvent(
                new MouseEvent("mouseover", { bubbles: true, relatedTarget: null })
              );
            });
            const fits = cardFitsBeside(sidebarWidth, viewportWidth);
            expect(document.querySelector('[role="tooltip"]') !== null).toBe(
              truncated && !fits
            );

            await act(async () => {
              nameEl.dispatchEvent(
                new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })
              );
            });
          } finally {
            rectSpy.mockRestore();
          }
        }
      ),
        { numRuns: 20 }
      );
    } finally {
      if (originalInnerWidth !== undefined) {
        Object.defineProperty(window, "innerWidth", originalInnerWidth);
      }
    }
  });

  it("leaves RepoRow's own quick tooltips open when the project card opens", async () => {
    vi.useFakeTimers();
    const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("pane--sidebar")) {
          return {
            left: 0,
            top: 0,
            right: 360,
            bottom: 800,
            width: 360,
            height: 800,
            x: 0,
            y: 0,
            toJSON: () => ({})
          } as DOMRect;
        }
        return {
          left: 16,
          top: 120,
          right: 180,
          bottom: 144,
          width: 164,
          height: 24,
          x: 16,
          y: 120,
          toJSON: () => ({})
        } as DOMRect;
      });
    const noop = () => undefined;
    function Harness() {
      const projectCard = useProjectCard({
        repos: [repo],
        platform: "darwin",
        onJump: noop,
        onConsolidate: noop
      });
      return (
        <div className="pane--sidebar">
          <ChangeRequestSelectionContext.Provider
            value={{ selectedKey: null, select: noop, clear: noop }}
          >
            <RepoRow
              repo={repo}
              expanded={false}
              containsSelection={false}
              selectedWorktreeId={null}
              selectedIds={new Set()}
              sort="recent"
              customOrder={undefined}
              now={NOW}
              focused={false}
              focusContext={{ selectedWorktreeId: null, visits: {} }}
              onToggleExpand={noop}
              onToggleRepoPin={noop}
              refreshing={false}
              onRefreshWorktrees={noop}
              onSelectWorktree={noop}
              onContextWorktree={noop}
              onToggleWorktreePin={noop}
              onToggleBranchPin={noop}
              onRemoveWorktree={noop}
              onRefreshPullRequest={noop}
              onRemoveSelected={noop}
              onClearSelected={noop}
              onCycleSort={noop}
              onReorder={onReorder}
              onNewWorktree={noop}
              onRevealWorktree={noop}
              onCreateWorktreeFromRef={noop}
              onForkRepo={noop}
              onHideRepo={onHideRepo}
              onRemoveRepo={onRemoveRepo}
              projectCard={projectCard.trigger}
              arrangeable={false}
              dragProps={{ draggable: false }}
              dragging={false}
              dropPosition={null}
              focusable
              onRowKeyDown={noop}
              onRowFocus={noop}
              isPostDragClick={() => false}
              posinset={1}
              setsize={1}
              platform="darwin"
            />
          </ChangeRequestSelectionContext.Provider>
          {projectCard.tooltipNode}
        </div>
      );
    }

    try {
      await act(async () => {
        root.render(<Harness />);
      });
      const pinBtn = container.querySelector<HTMLButtonElement>(".repo-row .pin")!;
      await act(async () => {
        pinBtn.dispatchEvent(
          new MouseEvent("mouseover", { bubbles: true, relatedTarget: null })
        );
      });
      expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Pin");

      // Advance past the 600ms project-card dwell: the project card opens,
      // and the Pin button's own quick tooltip must remain visible.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(700);
      });
      expect(document.querySelector('[role="dialog"][aria-label="Project"]')).not.toBeNull();
      expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Pin");
    } finally {
      rectSpy.mockRestore();
      if (originalInnerWidth !== undefined) {
        Object.defineProperty(window, "innerWidth", originalInnerWidth);
      }
      vi.useRealTimers();
    }
  });
});
