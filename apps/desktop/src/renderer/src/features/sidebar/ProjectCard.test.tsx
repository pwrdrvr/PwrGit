// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ok, type ProjectCardInfo, type Repo } from "@pwrgit/shared";
import {
  HOVER_CARD_GRACE_MS,
  HOVER_CARD_SWAP_REST_MS
} from "../../lib/hoverCardBridge";
import { dismissHoverTooltips } from "../../lib/useViewportTooltip";
import { PROJECT_CARD_HOVER_DELAY_MS } from "./project-card";

const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch }));

import { useProjectCard } from "./ProjectCard";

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

function SidebarHost({
  onBeforeShow,
  onRender
}: {
  onBeforeShow?: (id: string) => void;
  onRender?: () => void;
}) {
  onRender?.();
  const card = useProjectCard({
    repos,
    onJump: () => undefined,
    onConsolidate: () => undefined
  });
  return (
    <aside className="pane pane--sidebar" id="sidebar">
      <nav className="repo-index" id="repo-index">
        {repos.map((repo) => {
          const t = card.trigger(repo.id, () => onBeforeShow?.(repo.id));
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
      <button id="outside" type="button">
        Outside
      </button>
      {card.tooltipNode}
    </aside>
  );
}

const mount = async (opts?: {
  onBeforeShow?: (id: string) => void;
  onRender?: () => void;
}) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<SidebarHost {...opts} />));
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return {
    sidebar: container.querySelector<HTMLElement>("#sidebar")!,
    index: container.querySelector<HTMLElement>("#repo-index")!,
    list: container.querySelector<HTMLElement>("#sidebar-list")!,
    idxDomino: container.querySelector<HTMLElement>("#idx-domino")!,
    idxRiser: container.querySelector<HTMLElement>("#idx-riser")!,
    rowDomino: container.querySelector<HTMLElement>("#row-domino")!,
    rowRiser: container.querySelector<HTMLElement>("#row-riser")!,
    outside: container.querySelector<HTMLElement>("#outside")!
  };
};

const card = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[role="dialog"][aria-label="Project"]');

const enter = (
  el: HTMLElement,
  point?: { x: number; y: number }
) =>
  act(async () => {
    el.dispatchEvent(
      new MouseEvent("mouseover", {
        bubbles: true,
        relatedTarget: null,
        clientX: point?.x ?? 60,
        clientY: point?.y ?? 685
      })
    );
  });

const leave = (
  el: HTMLElement,
  relatedTarget: EventTarget | null = document.body,
  point?: { x: number; y: number }
) =>
  act(async () => {
    el.dispatchEvent(
      new MouseEvent("mouseout", {
        bubbles: true,
        relatedTarget,
        clientX: point?.x ?? 60,
        clientY: point?.y ?? 685
      })
    );
  });

/** Real browser transition: `mouseout` on `from` followed by `mouseover` on `to`. */
const transition = (
  from: HTMLElement,
  to: HTMLElement,
  point?: { x: number; y: number }
) =>
  act(async () => {
    from.dispatchEvent(
      new MouseEvent("mouseout", {
        bubbles: true,
        relatedTarget: to,
        clientX: point?.x ?? 60,
        clientY: point?.y ?? 660
      })
    );
    to.dispatchEvent(
      new MouseEvent("mouseover", {
        bubbles: true,
        relatedTarget: from,
        clientX: point?.x ?? 60,
        clientY: point?.y ?? 660
      })
    );
  });

const movePointer = (x: number, y: number) =>
  act(async () => {
    document.dispatchEvent(
      new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y })
    );
  });

const press = (el: HTMLElement) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });

const advance = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
  });

const mockSidebarRects = (cardHeight = 180) => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.getAttribute("role") === "dialog") {
      const left = parseFloat(this.style.left || "0") || 0;
      const top = parseFloat(this.style.top || "0") || 0;
      return domRect(left, top, 272, cardHeight);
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

it("waits the full 600ms cold hover delay and does not warm-burst after closing", async () => {
  mockSidebarRects();
  const ui = await mount();
  await enter(ui.idxRiser);
  await advance(COLD_MS - 1);
  expect(card()).toBeNull();
  await advance(1);
  expect(card()?.textContent).toContain("riser");

  // Leave and let grace expire.
  await leave(ui.idxRiser, document.body);
  await advance(GRACE_END_MS);
  expect(card()).toBeNull();

  // Next hover is still a full 600ms cold wait, never a 90ms warm burst.
  await enter(ui.idxDomino);
  await advance(COLD_MS - 1);
  expect(card()).toBeNull();
  await advance(1);
  expect(card()?.textContent).toContain("domino");
});

it("never resurrects a previously-hovered index item over the list when leaving a sibling", async () => {
  mockSidebarRects();
  const ui = await mount();

  // Open riser's card once: it lands beside `.repo-index` (left = 128), never at left = 12.
  await enter(ui.idxRiser);
  await advance(COLD_MS);
  expect(card()?.textContent).toContain("riser");
  expect(card()!.style.left).toBe("128px");

  // Close riser's card.
  await leave(ui.idxRiser, document.body);
  await advance(GRACE_END_MS);
  expect(card()).toBeNull();

  // Move from sibling `domino` back onto `riser`: must NOT immediately pop up
  // riser's card (nor open centered at left = 12px covering the index).
  await transition(ui.idxDomino, ui.idxRiser);
  expect(card()).toBeNull();

  // Only after a full deliberate 600ms rest does it open, still beside `.repo-index`.
  await advance(COLD_MS);
  expect(card()?.textContent).toContain("riser");
  expect(card()!.style.left).toBe("128px");
});

it("opens a tree row's card past the sidebar edge, level near the bottom, with a horizontal bridge", async () => {
  mockSidebarRects(200);
  const ui = await mount();

  // Hover row-riser (top = 682, near viewport bottom 800).
  await enter(ui.rowRiser);
  await advance(COLD_MS);

  const el = card()!;
  expect(el).not.toBeNull();
  // Past `.pane--sidebar`'s right edge (420 + 8 = 428), not `row.right + 8` (412).
  expect(el.style.left).toBe("428px");
  // Clamped at bottom (800 - 200 - 12 = 588): stays level with row (588..788 overlaps 682..710),
  // rather than jumping completely above the row (682 - 200 - 8 = 474).
  expect(el.style.top).toBe("588px");

  // Horizontal bridge spans strictly the 8px gap from sidebar.right (420) to card.left (428).
  const bridge = el.querySelector<HTMLElement>("[data-tooltip-bridge]");
  expect(bridge).not.toBeNull();
  expect(bridge!.style.right).toBe("100%");
  expect(bridge!.style.width).toBe("8px");
});

it("re-clamps top when async repo:projectCard data makes a beside card taller", async () => {
  let height = 140;
  let resolveInfo!: (value: ReturnType<typeof ok<ProjectCardInfo>>) => void;
  dispatch.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveInfo = resolve;
      })
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.getAttribute("role") === "dialog") {
      const left = parseFloat(this.style.left || "0") || 0;
      const top = parseFloat(this.style.top || "0") || 0;
      return domRect(left, top, 272, height);
    }
    if (this.id === "sidebar") return domRect(0, 0, 420, 800);
    if (this.id === "row-riser") return domRect(128, 620, 276, 28);
    return domRect(0, 0, 0, 0);
  });

  const ui = await mount();
  await enter(ui.rowRiser);
  await advance(COLD_MS);
  expect(card()!.style.top).toBe("620px");
  expect(card()!.style.left).toBe("428px");

  // Main answers with remotes and checkouts, growing the card past the bottom edge.
  height = 280;
  await act(async () => {
    resolveInfo(
      ok({
        remotes: [
          {
            name: "origin",
            fetchUrl: "https://github.com/demo/riser",
            role: "origin",
            forge: {
              host: "github",
              hostname: "github.com",
              nameWithOwner: "demo/riser",
              url: "https://github.com/demo/riser"
            }
          }
        ],
        checkouts: []
      })
    );
  });

  // Left stays fixed; top slides up just enough to stay inside 800 - 12 = 788.
  expect(card()!.style.left).toBe("428px");
  expect(card()!.style.top).toBe("508px");
});

it("keeps an open card when crossing a sibling on the way to it, and swaps when browsing down", async () => {
  mockSidebarRects(200);
  const ui = await mount();

  await enter(ui.idxRiser);
  await advance(COLD_MS);
  expect(card()?.textContent).toContain("riser");

  // Move diagonally toward riser's open card (at left=128..400, top=588..788),
  // crossing sibling `domino` along the way.
  await movePointer(60, 685);
  await advance(16);
  await movePointer(80, 675);
  await advance(16);
  await movePointer(100, 665);
  await transition(ui.idxRiser, ui.idxDomino, { x: 105, y: 663 });

  // Past the 150ms swap rest, riser's card is still up because the pointer aimed at it.
  await advance(HOVER_CARD_SWAP_REST_MS + 40);
  expect(card()?.textContent).toContain("riser");

  // Now move back onto riser, pause, and move straight up (not aiming at the card) onto domino.
  await transition(ui.idxDomino, ui.idxRiser, { x: 60, y: 685 });
  await advance(120);
  await movePointer(60, 685);
  await advance(16);
  await movePointer(60, 670);
  await advance(16);
  await movePointer(60, 655);
  await transition(ui.idxRiser, ui.idxDomino, { x: 60, y: 655 });
  await advance(HOVER_CARD_SWAP_REST_MS);
  expect(card()?.textContent).toContain("domino");
});

it("dismisses pending and open cards on press, right-click, scroll, resize, drag, Escape, and dismiss event", async () => {
  mockSidebarRects();
  const ui = await mount();

  // 1. Press on trigger cancels pending.
  await enter(ui.idxRiser);
  await press(ui.idxRiser);
  await advance(COLD_MS * 2);
  expect(card()).toBeNull();

  // 2. Press anywhere outside closes open card; press inside card keeps it.
  await enter(ui.idxRiser);
  await advance(COLD_MS);
  expect(card()).not.toBeNull();
  await press(card()!);
  expect(card()).not.toBeNull();
  await press(ui.outside);
  expect(card()).toBeNull();

  // 3. Contextmenu outside cancels pending and closes open.
  await enter(ui.idxRiser);
  await act(async () => {
    ui.outside.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
  });
  await advance(COLD_MS * 2);
  expect(card()).toBeNull();

  // 4. Scroll cancels a pending open.
  await enter(ui.idxRiser);
  await advance(COLD_MS - 100);
  await act(async () => {
    ui.list.dispatchEvent(new Event("scroll"));
  });
  await advance(COLD_MS * 2);
  expect(card()).toBeNull();

  // 5. Window resize closes an open card.
  await enter(ui.idxRiser);
  await advance(COLD_MS);
  expect(card()).not.toBeNull();
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
  });
  expect(card()).toBeNull();

  // 6. Native drag closes an open card and blocks new opens until dragend.
  await enter(ui.idxRiser);
  await advance(COLD_MS);
  expect(card()).not.toBeNull();
  await act(async () => {
    ui.idxRiser.dispatchEvent(new Event("dragstart", { bubbles: true }));
  });
  expect(card()).toBeNull();
  await enter(ui.idxDomino);
  await advance(COLD_MS * 2);
  expect(card()).toBeNull();
  await act(async () => {
    document.dispatchEvent(new Event("dragend", { bubbles: true }));
  });

  // 7. Escape and pwrgit:dismiss-hover-tooltips cancel pending opens.
  await enter(ui.idxRiser);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await advance(COLD_MS * 2);
  expect(card()).toBeNull();

  await enter(ui.idxRiser);
  await act(async () => {
    dismissHoverTooltips();
  });
  await advance(COLD_MS * 2);
  expect(card()).toBeNull();
});

it("keeps beforeShow uncalled when the card does not fit beside its region", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 430 });
  mockSidebarRects();
  const beforeShow = vi.fn();
  const ui = await mount({ onBeforeShow: beforeShow });

  // Sidebar width is 420, viewport is 430 -> row-riser has no room to the right.
  await enter(ui.rowRiser);
  await advance(COLD_MS * 2);
  expect(card()).toBeNull();
  expect(beforeShow).not.toHaveBeenCalled();

  // Index width is 120, viewport is 430 (120 + 8 + 272 + 12 = 412 <= 430) -> fits beside index.
  await enter(ui.idxRiser);
  await advance(COLD_MS);
  expect(card()).not.toBeNull();
  expect(beforeShow).toHaveBeenCalledWith("riser");
});

it("never re-renders its host component while hovering, opening, swapping, or closing", async () => {
  mockSidebarRects();
  let renders = 0;
  const ui = await mount({
    onRender: () => {
      renders += 1;
    }
  });
  expect(renders).toBe(1);

  await enter(ui.idxRiser);
  await advance(COLD_MS);
  expect(card()?.textContent).toContain("riser");

  await transition(ui.idxRiser, ui.idxDomino);
  await advance(HOVER_CARD_SWAP_REST_MS);
  expect(card()?.textContent).toContain("domino");

  await press(ui.outside);
  expect(card()).toBeNull();
  expect(renders).toBe(1);
});
