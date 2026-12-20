// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type ProjectCardInfo, type Repo } from "@pwrgit/shared";
import {
  HOVER_CARD_GRACE_MS,
  HOVER_CARD_SWAP_REST_MS
} from "../../lib/hoverCardBridge";
import { cardFitsBeside, PROJECT_CARD_HOVER_DELAY_MS } from "./project-card";

const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch }));

import { useProjectCard } from "./ProjectCard";
import { RepoIndex } from "./RepoIndex";

const COLD_MS = PROJECT_CARD_HOVER_DELAY_MS;
const GRACE_END_MS = HOVER_CARD_GRACE_MS + 50;

const repos: Repo[] = [
  {
    id: "domino",
    name: "domino",
    path: "/Users/demo/github/domino",
    profileId: "demo",
    pinned: false,
    worktrees: []
  },
  {
    id: "riser",
    name: "riser",
    path: "/Users/demo/github/riser",
    profileId: "demo",
    pinned: false,
    worktrees: []
  }
];

const infoFor = (slug: string): ProjectCardInfo => ({
  remotes: [
    {
      name: "origin",
      fetchUrl: `https://github.com/${slug}`,
      role: "origin",
      forge: {
        host: "github",
        hostname: "github.com",
        nameWithOwner: slug,
        url: `https://github.com/${slug}`
      }
    }
  ],
  checkouts: []
});

const domRect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({})
  }) as DOMRect;

let cleanup: (() => Promise<void>) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
  dispatch.mockReset();
  dispatch.mockResolvedValue(ok({ remotes: [], checkouts: [] }));
});

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Host() {
  const card = useProjectCard({
    repos,
    onJump: () => undefined,
    onConsolidate: () => undefined
  });
  return (
    <aside className="pane pane--sidebar" id="sidebar">
      <nav className="repo-index" id="repo-index">
        {repos.map((repo) => {
          const t = card.trigger(repo.id);
          return (
            <button
              key={repo.id}
              id={`idx-${repo.id}`}
              type="button"
              onMouseEnter={t.onMouseEnter}
              onMouseLeave={t.onMouseLeave}
              onPointerDownCapture={t.onPointerDown}
            >
              {repo.name}
            </button>
          );
        })}
      </nav>
      <div className="sidebar__list" id="sidebar-list">
        {repos.map((repo) => {
          const t = card.trigger(repo.id);
          return (
            <div
              key={repo.id}
              id={`row-${repo.id}`}
              className="repo-row"
              onMouseEnter={t.onMouseEnter}
              onMouseLeave={t.onMouseLeave}
              onPointerDownCapture={t.onPointerDown}
            >
              {repo.name}
            </div>
          );
        })}
      </div>
      {card.tooltipNode}
    </aside>
  );
}

const mount = async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Host />));
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return {
    idxDomino: container.querySelector<HTMLElement>("#idx-domino")!,
    idxRiser: container.querySelector<HTMLElement>("#idx-riser")!,
    rowDomino: container.querySelector<HTMLElement>("#row-domino")!,
    rowRiser: container.querySelector<HTMLElement>("#row-riser")!
  };
};

const card = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[role="dialog"][aria-label="Project"]');

const enter = (el: HTMLElement, point = { x: 60, y: 685 }) =>
  act(async () => {
    el.dispatchEvent(
      new MouseEvent("mouseover", {
        bubbles: true,
        relatedTarget: null,
        clientX: point.x,
        clientY: point.y
      })
    );
  });

const transition = (from: HTMLElement, to: HTMLElement, point = { x: 60, y: 660 }) =>
  act(async () => {
    from.dispatchEvent(
      new MouseEvent("mouseout", {
        bubbles: true,
        relatedTarget: to,
        clientX: point.x,
        clientY: point.y
      })
    );
    to.dispatchEvent(
      new MouseEvent("mouseover", {
        bubbles: true,
        relatedTarget: from,
        clientX: point.x,
        clientY: point.y
      })
    );
  });

const movePointer = (x: number, y: number) =>
  act(async () => {
    document.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y })
    );
  });

const advance = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
  });

const mockRects = (onDialogRead?: () => void) => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.getAttribute("role") === "dialog") {
      onDialogRead?.();
      const left = parseFloat(this.style.left || "0") || 0;
      const top = parseFloat(this.style.top || "0") || 0;
      return domRect(left, top, 272, 200);
    }
    if (this.id === "sidebar") return domRect(0, 0, 420, 800);
    if (this.id === "repo-index") return domRect(0, 120, 120, 680);
    if (this.id === "idx-domino") return domRect(4, 650, 112, 24);
    if (this.id === "idx-riser") return domRect(4, 678, 112, 24);
    if (this.id === "row-domino") return domRect(128, 650, 276, 28);
    if (this.id === "row-riser") return domRect(128, 682, 276, 28);
    return domRect(0, 0, 0, 0);
  });
};

describe("ProjectCard DST state-machine invariants", () => {
  // DST invariant 1: stale out-of-order `repo:projectCard` responses must
  // never overwrite a newer response in the cache or on screen.
  it("fences out-of-order repo:projectCard responses under arbitrary delivery orders", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("open-riser" as const, "close" as const, "deliver-oldest" as const, "deliver-newest" as const), {
          minLength: 4,
          maxLength: 14
        }),
        async (ops) => {
          mockRects();
          const pending: Array<{
            seq: number;
            slug: string;
            resolve: (v: ReturnType<typeof ok<ProjectCardInfo>>) => void;
          }> = [];
          let nextSeq = 0;
          let latestDeliveredSeq = 0;
          let latestDeliveredSlug: string | null = null;

          dispatch.mockImplementation((_cmd: string, args: { repoId: string }) => {
            const seq = ++nextSeq;
            const slug = `org/${args.repoId}-v${seq}`;
            return new Promise((resolve) => {
              pending.push({ seq, slug, resolve });
            });
          });

          const ui = await mount();
          let isOpen = false;

          for (const op of ops) {
            if (op === "open-riser") {
              await enter(ui.idxRiser);
              await advance(COLD_MS);
              isOpen = true;
            } else if (op === "close") {
              await act(async () => {
                window.dispatchEvent(new Event("resize"));
              });
              isOpen = false;
            } else if (pending.length > 0) {
              const item =
                op === "deliver-oldest" ? pending.shift()! : pending.pop()!;
              await act(async () => {
                item.resolve(ok(infoFor(item.slug)));
              });
              if (item.seq > latestDeliveredSeq) {
                latestDeliveredSeq = item.seq;
                latestDeliveredSlug = item.slug;
              }
            }
            if (isOpen && latestDeliveredSlug !== null) {
              expect(card()?.textContent).toContain(latestDeliveredSlug);
            }
          }

          await cleanup?.();
          cleanup = undefined;
          vi.restoreAllMocks();
        }
      ),
      { numRuns: 20 }
    );
  });

  // Pinned counterexample for DST invariant 1: req #2 arrives before stale req #1.
  it("never overwrites a fresh repo:projectCard reply with an older in-flight reply", async () => {
    mockRects();
    const resolvers: Array<(v: ReturnType<typeof ok<ProjectCardInfo>>) => void> = [];
    dispatch.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );
    const ui = await mount();

    // Open #1 (req 1 in flight), close, then open #2 (req 2 in flight).
    await enter(ui.idxRiser);
    await advance(COLD_MS);
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    await enter(ui.idxRiser);
    await advance(COLD_MS);
    expect(resolvers.length).toBe(2);

    // Newer reply (#2) lands first, then stale reply (#1) lands later.
    await act(async () => {
      resolvers[1]!(ok(infoFor("fresh/riser-v2")));
    });
    expect(card()?.textContent).toContain("fresh/riser-v2");

    await act(async () => {
      resolvers[0]!(ok(infoFor("stale/riser-v1")));
    });
    expect(card()?.textContent).toContain("fresh/riser-v2");
    expect(card()?.textContent).not.toContain("stale/riser-v1");
  });

  // DST invariant 2: moving from an index trigger (fits beside) to a tree row
  // whose sidebar fills the window (does not fit beside) must close the old
  // card rather than stranding it open forever with its grace cancelled.
  it("never strands an index card open when moving onto a tree row that cannot fit a card", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 430 });
    mockRects();
    const ui = await mount();

    // Index width is 120 -> fits at 430px (120 + 8 + 272 + 12 = 412 <= 430).
    await enter(ui.idxRiser);
    await advance(COLD_MS);
    expect(card()?.textContent).toContain("riser");

    // Move onto a tree row whose `.pane--sidebar` is 420px wide (cannot fit at 430px).
    await transition(ui.idxRiser, ui.rowDomino, { x: 160, y: 660 });
    await advance(HOVER_CARD_SWAP_REST_MS + GRACE_END_MS);

    // The old index card must be gone, not stuck open over the project list.
    expect(card()).toBeNull();
  });

  // DST invariant 3: if a swap timer expires while aiming suppresses takeover
  // and the pointer then stops, the old card's leave grace must resume so it
  // closes instead of remaining stuck open forever.
  it("resumes leave grace when an aiming-deferred swap expires and the pointer stops", async () => {
    mockRects();
    const ui = await mount();

    await enter(ui.idxRiser);
    await advance(COLD_MS);
    expect(card()?.textContent).toContain("riser");

    // Enter domino while aiming toward riser's open card (600ms swap timer).
    await movePointer(60, 685);
    await advance(16);
    await movePointer(80, 675);
    await advance(16);
    await movePointer(100, 665);
    await transition(ui.idxRiser, ui.idxDomino, { x: 105, y: 663 });

    // Keep aiming with 3 fresh samples right before the 600ms timer fires so takeover is suppressed.
    await advance(COLD_MS - 40);
    await movePointer(90, 668);
    await advance(10);
    await movePointer(102, 664);
    await advance(10);
    await movePointer(110, 662);
    await advance(20);
    expect(card()?.textContent).toContain("riser");

    // Pointer now stops on domino without reaching riser's card: grace must close riser.
    await advance(GRACE_END_MS);
    expect(card()).toBeNull();
  });

  // Review finding 1: leaving a tree row while an index card is open must check
  // overlap against the shown card's own region (`.repo-index`), not `.pane--sidebar`.
  it("does not dismiss an open index card when leaving a tree row crossed on the way", async () => {
    mockRects();
    const ui = await mount();

    await enter(ui.idxRiser);
    await advance(COLD_MS);
    expect(card()?.textContent).toContain("riser");

    // Cross into a tree row, then leave it toward the open index card.
    await transition(ui.idxRiser, ui.rowDomino, { x: 124, y: 660 });
    await act(async () => {
      ui.rowDomino.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })
      );
    });
    // Still within leave grace: must NOT have been dismissed immediately.
    expect(card()?.textContent).toContain("riser");
  });

  // Review finding 2: a beside card for a trigger within the bottom 12px of
  // the viewport must still build its horizontal bridge, not drop it or draw a
  // vertical bridge overlapping the sidebar.
  it("keeps its horizontal bridge when the trigger sits within the bottom viewport padding", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.getAttribute("role") === "dialog") {
        const left = parseFloat(this.style.left || "0") || 0;
        const top = parseFloat(this.style.top || "0") || 0;
        return domRect(left, top, 272, 200);
      }
      if (this.id === "sidebar") return domRect(0, 0, 420, 800);
      // Partially scrolled row whose top is below `viewport.height - 12` (788).
      if (this.id === "row-riser") return domRect(128, 790, 276, 28);
      return domRect(0, 0, 0, 0);
    });
    const ui = await mount();

    await enter(ui.rowRiser);
    await advance(COLD_MS);

    const bridge = card()?.querySelector<HTMLElement>("[data-tooltip-bridge]");
    expect(bridge).not.toBeNull();
    expect(bridge!.style.right).toBe("100%");
    expect(bridge!.style.width).toBe("8px");
  });

  // Review finding 4: defaultPrevented Escape does not cancel pending opens,
  // and cancelling a pending swap while an open card stays mounted resumes grace.
  it("respects defaultPrevented on Escape and resumes grace if scroll cancels a pending swap", async () => {
    mockRects();
    const ui = await mount();

    // A claimed Escape (another overlay handled it) must not cancel a pending open.
    await enter(ui.idxRiser);
    await act(async () => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true
      });
      event.preventDefault();
      window.dispatchEvent(event);
    });
    await advance(COLD_MS);
    expect(card()?.textContent).toContain("riser");

    // Put focus inside the open card so `useViewportTooltip`'s scroll handler
    // keeps it open, then hover a second trigger (cancelling grace & arming
    // pending) and scroll: grace must resume so the card is not stranded.
    const copyBtn = card()!.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      copyBtn.focus();
    });
    await transition(ui.idxRiser, ui.idxDomino, { x: 60, y: 655 });
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
    });
    await advance(GRACE_END_MS);
    expect(card()).toBeNull();
  });

  // Review finding 6: blurring a clicked button inside a `manualLeave` card
  // while the pointer stays inside must not dismiss the card 400ms later.
  it("keeps a manualLeave project card open when an inner button blurs under the pointer", async () => {
    mockRects();
    const ui = await mount();

    await enter(ui.idxRiser);
    await advance(COLD_MS);
    const el = card()!;
    expect(el).not.toBeNull();

    // Pointer enters card, focuses "Copy Path", then blurs onto card body.
    await act(async () => {
      el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: null }));
    });
    const copyBtn = el.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      copyBtn.focus();
      copyBtn.blur();
    });
    await advance(1_000);
    expect(card()).not.toBeNull();
  });
});

describe("ProjectCard scaling invariants", () => {
  // Scaling invariant 1: zero pointer-aim listener work while no card is visible.
  it("does zero mousemove work while no project card is visible", async () => {
    mockRects();
    await mount();
    const perfSpy = vi.spyOn(performance, "now");
    for (let i = 0; i < 200; i += 1) {
      await movePointer(10 + i, 200);
    }
    expect(perfSpy).not.toHaveBeenCalled();
  });

  // Scaling invariant 2: mounting a beside card with its horizontal bridge
  // measures the dialog element exactly once (no double layout read after setPlaced).
  it("measures a beside project card at most once on initial mount with a horizontal bridge", async () => {
    let dialogReads = 0;
    mockRects(() => {
      dialogReads += 1;
    });
    const ui = await mount();
    await enter(ui.rowRiser);
    await advance(COLD_MS);

    expect(card()?.querySelector("[data-tooltip-bridge]")).not.toBeNull();
    expect(dialogReads).toBe(1);
  });
});

describe("RepoIndex plain tooltip suppression when project card applies", () => {
  it("suppresses the plain hover tooltip whenever the project card fits beside the index, while keeping focus and narrow-window fallbacks", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 320, max: 1400 }),
        fc.integer({ min: 80, max: 220 }),
        fc.boolean(),
        fc.boolean(),
        async (viewportWidth, indexWidth, truncated, paused) => {
          Object.defineProperty(window, "innerWidth", {
            configurable: true,
            value: viewportWidth
          });
          const rectSpy = vi
            .spyOn(HTMLElement.prototype, "getBoundingClientRect")
            .mockImplementation(function (this: HTMLElement) {
              if (this.classList.contains("repo-index")) {
                return domRect(0, 0, indexWidth, 800);
              }
              if (this.matches("[data-index-id]")) {
                return domRect(0, 120, indexWidth, 24);
              }
              return domRect(0, 0, 0, 0);
            });
          const host = document.createElement("div");
          document.body.append(host);
          const list = document.createElement("div");
          const listRef = createRef<HTMLDivElement>();
          (listRef as { current: HTMLDivElement | null }).current = list;
          const root = createRoot(host);

          function Harness() {
            const projectCard = useProjectCard({
              repos,
              platform: "darwin",
              onJump: () => undefined,
              onConsolidate: () => undefined
            });
            return (
              <>
                <RepoIndex
                  groups={[
                    {
                      key: "__all",
                      label: null,
                      entries: [
                        {
                          id: "riser",
                          name: "riser-very-long-name",
                          containsSelection: false,
                          pinned: false,
                          syncPaused: paused
                        }
                      ]
                    }
                  ]}
                  listRef={listRef}
                  treeId="tree"
                  onJump={() => undefined}
                  projectCard={projectCard.trigger}
                />
                {projectCard.tooltipNode}
              </>
            );
          }

          try {
            await act(async () => {
              root.render(<Harness />);
            });
            const button = host.querySelector<HTMLButtonElement>('[data-index-id="riser"]')!;
            const nameSpan = button.querySelector<HTMLElement>(".repo-index__name")!;
            Object.defineProperty(nameSpan, "scrollWidth", {
              configurable: true,
              value: truncated ? 180 : 60
            });
            Object.defineProperty(nameSpan, "clientWidth", {
              configurable: true,
              value: 80
            });

            const fits = cardFitsBeside(indexWidth, viewportWidth);
            const hasPlainCopy = paused || truncated;

            await act(async () => {
              button.dispatchEvent(
                new MouseEvent("mouseover", { bubbles: true, relatedTarget: null })
              );
            });
            const hoverTooltip = document.querySelector('[role="tooltip"]');
            expect(hoverTooltip !== null).toBe(!fits && hasPlainCopy);

            await act(async () => {
              button.dispatchEvent(
                new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })
              );
            });

            // When scheduled sync is paused, hovering the pause glyph itself
            // must still explain it even when the project card fits and opens.
            if (paused) {
              const pauseMark = button.querySelector<HTMLElement>(".repo-index__paused")!;
              await act(async () => {
                pauseMark.dispatchEvent(
                  new MouseEvent("mouseover", { bubbles: true, relatedTarget: null })
                );
              });
              expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
                "Scheduled sync paused"
              );
              await advance(COLD_MS);
              expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
                "Scheduled sync paused"
              );
              await act(async () => {
                pauseMark.dispatchEvent(
                  new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })
                );
              });
            }

            // Keyboard focus never opens the project card, so the plain
            // tooltip stays available whenever the name is cut or paused.
            await act(async () => {
              button.focus();
            });
            const focusTooltip = document.querySelector('[role="tooltip"]');
            expect(focusTooltip !== null).toBe(hasPlainCopy);

            await act(async () => {
              button.blur();
            });
          } finally {
            await act(async () => {
              root.unmount();
            });
            host.remove();
            rectSpy.mockRestore();
          }
        }
      ),
      { numRuns: 30 }
    );
  });
});
