// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepoIndex, type RepoIndexGroup, type RepoIndexReorder } from "./RepoIndex";

let container: HTMLDivElement;
let root: Root;
let list: HTMLDivElement;
/** Each block's top in list coordinates at scrollTop 0, and its height. */
const LAYOUT: Record<string, [number, number]> = {
  atlas: [0, 26],
  beacon: [26, 300],
  cinder: [326, 26],
  delta: [352, 26]
};
const VIEWPORT = 200;

function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 100,
    width: 100,
    x: 0,
    y: top,
    toJSON: () => ({})
  } as DOMRect;
}

/** A fake tree in the list: blocks whose boxes follow `list.scrollTop`. */
function buildTree(): void {
  list = document.createElement("div");
  const tree = document.createElement("div");
  tree.id = "tree";
  list.append(tree);
  Object.defineProperty(list, "clientHeight", { value: VIEWPORT, configurable: true });
  list.getBoundingClientRect = () => rect(0, VIEWPORT);
  for (const [id, [top, height]] of Object.entries(LAYOUT)) {
    const block = document.createElement("div");
    block.className = "repo-block";
    const row = document.createElement("div");
    row.className = "repo-row";
    row.dataset["repoId"] = id;
    block.append(row);
    block.getBoundingClientRect = () => rect(top - list.scrollTop, height);
    tree.append(block);
  }
  container.append(list);
}

const GROUPS: RepoIndexGroup[] = [
  {
    key: "code",
    label: "code",
    entries: [
      { id: "atlas", name: "atlas-api", containsSelection: false, pinned: true },
      { id: "beacon", name: "beacon-web", containsSelection: true, pinned: true }
    ]
  },
  {
    key: "oss",
    label: "oss",
    entries: [
      { id: "cinder", name: "cinder", containsSelection: false, pinned: true },
      { id: "delta", name: "delta-svc", containsSelection: false, pinned: true }
    ]
  }
];

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  buildTree();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    cb(0);
    return 1;
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  window.localStorage.clear();
  document.head.querySelector("style[data-test]")?.remove();
});

function render(
  onJump: (id: string) => void = () => undefined,
  reorder?: RepoIndexReorder,
  groups: RepoIndexGroup[] = GROUPS
): HTMLElement {
  const listRef = createRef<HTMLDivElement>();
  (listRef as { current: HTMLDivElement | null }).current = list;
  let host = container.querySelector<HTMLElement>("[data-index-host]");
  if (host === null) {
    host = document.createElement("div");
    host.dataset["indexHost"] = "";
    container.prepend(host);
    root = createRoot(host);
  }
  act(() => {
    root.render(
      <RepoIndex
        groups={groups}
        listRef={listRef}
        treeId="tree"
        onJump={onJump}
        {...(reorder === undefined ? {} : { reorder })}
      />
    );
  });
  return host.querySelector("nav")!;
}

/** A reorder the parent would pass in the Pinned lens. */
function reorderProps(over: Partial<RepoIndexReorder> = {}): RepoIndexReorder {
  return {
    rowProps: () => ({ draggable: true }),
    dragId: null,
    target: null,
    seamAim: null,
    seamProps: {},
    pinSlot: null,
    isPostDragClick: () => false,
    moveKey: (event) =>
      event.metaKey && event.shiftKey && event.key === "ArrowDown"
        ? "down"
        : event.metaKey && event.shiftKey && event.key === "ArrowUp"
          ? "up"
          : null,
    onMove: () => true,
    ...over
  };
}

const item = (nav: HTMLElement, name: string): HTMLButtonElement =>
  [...nav.querySelectorAll("button")].find((b) => b.textContent === name)!;

describe("RepoIndex", () => {
  it("is a labelled nav of buttons, a list per folder, outside the tree", () => {
    const nav = render();
    expect(nav.getAttribute("aria-label")).toBe("Repository index");
    const lists = [...nav.querySelectorAll("ul")];
    expect(lists.map((ul) => ul.getAttribute("aria-label"))).toEqual(["code", "oss"]);
    expect([...nav.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "atlas-api",
      "beacon-web",
      "cinder",
      "delta-svc"
    ]);
    for (const button of nav.querySelectorAll("button")) {
      expect(button.getAttribute("aria-controls")).toBe("tree");
    }
    expect(list.contains(nav)).toBe(false);
  });

  it("marks the repository whose header is stuck at the top, and the rest in view", () => {
    const nav = render();
    expect(item(nav, "atlas-api").getAttribute("aria-current")).toBe("location");
    expect(item(nav, "beacon-web").className).toContain("is-in-view");
    expect(item(nav, "cinder").className).not.toContain("is-in-view");

    act(() => {
      list.scrollTop = 150;
      list.dispatchEvent(new Event("scroll"));
    });
    expect(item(nav, "atlas-api").hasAttribute("aria-current")).toBe(false);
    expect(item(nav, "beacon-web").getAttribute("aria-current")).toBe("location");
    expect(item(nav, "beacon-web").className).toContain("is-current");
    expect(item(nav, "cinder").className).toContain("is-in-view");
    expect(nav.querySelectorAll("[aria-current]")).toHaveLength(1);
  });

  it("draws the selection's repository apart from the scroll position", () => {
    const nav = render();
    expect(item(nav, "beacon-web").className).toContain("is-selected");
    expect(item(nav, "atlas-api").className).not.toContain("is-selected");
  });

  it("asks the parent to jump on a click", () => {
    const onJump = vi.fn();
    const nav = render(onJump);
    act(() => item(nav, "delta-svc").click());
    expect(onJump).toHaveBeenCalledWith("delta");
  });

  it("is one tab stop, on the current repository, walked with the arrows", () => {
    const nav = render();
    const stops = [...nav.querySelectorAll("button")].filter((b) => b.tabIndex === 0);
    expect(stops.map((b) => b.textContent)).toEqual(["atlas-api"]);

    const key = (target: HTMLElement, k: string): void => {
      act(() => {
        target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
      });
    };
    act(() => item(nav, "atlas-api").focus());
    key(item(nav, "atlas-api"), "ArrowDown");
    expect(document.activeElement).toBe(item(nav, "beacon-web"));
    key(item(nav, "beacon-web"), "End");
    expect(document.activeElement).toBe(item(nav, "delta-svc"));
    key(item(nav, "delta-svc"), "ArrowDown");
    expect(document.activeElement).toBe(item(nav, "delta-svc"));
    key(item(nav, "delta-svc"), "Home");
    expect(document.activeElement).toBe(item(nav, "atlas-api"));
    key(item(nav, "atlas-api"), "ArrowUp");
    expect(document.activeElement).toBe(item(nav, "atlas-api"));
    // The roving stop follows focus, so Tab back in returns here.
    key(item(nav, "atlas-api"), "ArrowDown");
    expect(item(nav, "beacon-web").tabIndex).toBe(0);
    expect(item(nav, "atlas-api").tabIndex).toBe(-1);
  });

  it("moves to a name by typing its first letters", () => {
    const nav = render();
    act(() => item(nav, "atlas-api").focus());
    act(() => {
      item(nav, "atlas-api").dispatchEvent(
        new KeyboardEvent("keydown", { key: "d", bubbles: true })
      );
    });
    expect(document.activeElement).toBe(item(nav, "delta-svc"));
  });

  it("has a resize grip that stays inside its bounds and resets to natural", () => {
    // The bounds are the column's computed min-width and max-width.
    const style = document.createElement("style");
    style.dataset["test"] = "";
    style.textContent = ".repo-index { min-width: 70px; max-width: 200px; }";
    document.head.append(style);
    const nav = render();
    nav.getBoundingClientRect = () => ({ ...rect(0, 300), width: 100, right: 100 });
    const grip = nav.parentElement!.querySelector<HTMLElement>('[role="separator"]')!;
    expect(grip.getAttribute("aria-label")).toBe("Resize repository index");
    expect(nav.contains(grip)).toBe(false);

    const press = (key: string): void => {
      act(() => {
        grip.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    };
    press("ArrowRight");
    expect(nav.style.width).toBe("116px");
    expect(window.localStorage.getItem("pwrgit.repoIndexWidth")).toBe("116");

    nav.getBoundingClientRect = () => ({ ...rect(0, 300), width: 80, right: 80 });
    press("ArrowLeft");
    expect(nav.style.width).toBe("70px");

    act(() => {
      grip.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(nav.style.width).toBe("");
    expect(window.localStorage.getItem("pwrgit.repoIndexWidth")).toBeNull();
  });

  it("saves a width only when the grip is dragged, and lets go on a cancel", () => {
    const style = document.createElement("style");
    style.dataset["test"] = "";
    style.textContent = ".repo-index { min-width: 70px; max-width: 200px; }";
    document.head.append(style);
    const nav = render();
    nav.getBoundingClientRect = () => ({ ...rect(0, 300), width: 100, right: 100 });
    const grip = nav.parentElement!.querySelector<HTMLElement>('[role="separator"]')!;
    const fire = (target: EventTarget, type: string, clientX = 0): void => {
      act(() => {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX }));
      });
    };

    // A press alone keeps the natural width; it does not pin it.
    fire(grip, "pointerdown", 100);
    fire(document, "pointerup", 100);
    expect(nav.style.width).toBe("");
    expect(window.localStorage.getItem("pwrgit.repoIndexWidth")).toBeNull();

    fire(grip, "pointerdown", 100);
    fire(document, "pointermove", 130);
    fire(document, "pointerup", 130);
    expect(nav.style.width).toBe("130px");
    expect(window.localStorage.getItem("pwrgit.repoIndexWidth")).toBe("130");

    // A cancelled drag ends like a release: no stuck cursor, no live listener.
    fire(grip, "pointerdown", 100);
    expect(document.body.classList.contains("is-col-resizing")).toBe(true);
    fire(document, "pointercancel", 100);
    expect(document.body.classList.contains("is-col-resizing")).toBe(false);
    fire(document, "pointermove", 160);
    expect(nav.style.width).toBe("130px");
  });

  describe("moving names", () => {
    it("does not drag a name unless the parent arranges the list", () => {
      const nav = render();
      expect(item(nav, "atlas-api").getAttribute("draggable")).toBeNull();
      render(() => undefined, reorderProps());
      expect(item(nav, "atlas-api").getAttribute("draggable")).toBe("true");
    });

    it("draws the held name and the gap it would land in", () => {
      const nav = render(
        () => undefined,
        reorderProps({ dragId: "beacon", target: { id: "atlas", position: "after" } })
      );
      expect(item(nav, "beacon-web").className).toContain("is-dragging");
      expect(item(nav, "atlas-api").className).not.toContain("is-dragging");
      expect(item(nav, "atlas-api").parentElement!.className).toBe("is-drop-after");
      expect(nav.querySelectorAll('li[class^="is-drop"]')).toHaveLength(1);
    });

    it("does not jump on the click a drag release fires", () => {
      const onJump = vi.fn();
      const nav = render(onJump, reorderProps({ isPostDragClick: () => true }));
      act(() => item(nav, "delta-svc").click());
      expect(onJump).not.toHaveBeenCalled();
    });

    it("moves a name with ⌘⇧↓ and keeps focus on it in its new place", () => {
      const onMove = vi.fn(() => true);
      const reorder = reorderProps({ onMove });
      const nav = render(() => undefined, reorder);
      act(() => item(nav, "atlas-api").focus());
      act(() => {
        item(nav, "atlas-api").dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            metaKey: true,
            shiftKey: true,
            bubbles: true
          })
        );
      });
      expect(onMove).toHaveBeenCalledExactlyOnceWith("atlas", "down");
      // A plain arrow still walks; the move did not.
      expect(document.activeElement).toBe(item(nav, "atlas-api"));

      // The parent's new order arrives; React moves the <li>.
      const [code, oss] = GROUPS as [RepoIndexGroup, RepoIndexGroup];
      const moved = [{ ...code, entries: [...code.entries].reverse() }, oss];
      act(() => (document.activeElement as HTMLElement).blur());
      render(() => undefined, reorder, moved);
      expect(document.activeElement).toBe(item(nav, "atlas-api"));
    });

    it("ignores the move chord where names don't move", () => {
      const nav = render();
      act(() => item(nav, "atlas-api").focus());
      act(() => {
        item(nav, "atlas-api").dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            metaKey: true,
            shiftKey: true,
            bubbles: true
          })
        );
      });
      expect(document.activeElement).toBe(item(nav, "atlas-api"));
    });

    it("leaves focus alone when a move is refused", () => {
      const nav = render(() => undefined, reorderProps({ onMove: () => false }));
      act(() => item(nav, "delta-svc").focus());
      act(() => {
        item(nav, "delta-svc").dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            metaKey: true,
            shiftKey: true,
            bubbles: true
          })
        );
      });
      act(() => item(nav, "cinder").focus());
      // An unrelated reorder later must not pull focus back to delta-svc.
      const [code, oss] = GROUPS as [RepoIndexGroup, RepoIndexGroup];
      render(() => undefined, reorderProps(), [
        { ...code, entries: [...code.entries].reverse() },
        oss
      ]);
      expect(document.activeElement).toBe(item(nav, "cinder"));
    });

    describe("the seam where the pins end", () => {
      const MIXED: RepoIndexGroup[] = [
        {
          key: "__all",
          label: null,
          entries: [
            { id: "beacon", name: "beacon-web", containsSelection: false, pinned: true },
            { id: "atlas", name: "atlas-api", containsSelection: false, pinned: true },
            { id: "cinder", name: "cinder", containsSelection: false, pinned: false },
            { id: "delta", name: "delta-svc", containsSelection: false, pinned: false }
          ]
        }
      ];
      const rows = (nav: HTMLElement): string[] =>
        [...nav.querySelectorAll("li")].map((li) =>
          li.classList.contains("repo-index__seam") ? "—" : li.textContent ?? ""
        );

      it("is drawn once, after the last pin, hidden from screen readers", () => {
        const nav = render(() => undefined, reorderProps(), MIXED);
        expect(rows(nav)).toEqual([
          "beacon-web",
          "atlas-api",
          "—",
          "cinder",
          "delta-svc"
        ]);
        expect(
          nav.querySelector(".repo-index__seam")?.getAttribute("aria-hidden")
        ).toBe("true");
      });

      it("is not drawn with nothing pinned", () => {
        const nav = render(() => undefined, reorderProps(), [
          {
            key: "__all",
            label: null,
            entries: MIXED[0]!.entries.map((entry) => ({ ...entry, pinned: false }))
          }
        ]);
        expect(nav.querySelector(".repo-index__seam")).toBeNull();
      });

      it("lights when a drop on it would pin or unpin", () => {
        const nav = render(
          () => undefined,
          reorderProps({ dragId: "atlas", seamAim: "unpin" }),
          MIXED
        );
        expect(
          nav.querySelector(".repo-index__seam")?.classList.contains("is-drop-target")
        ).toBe(true);
      });

      it("leaves the move chord unclaimed on a name below it", () => {
        const onMove = vi.fn(() => true);
        const nav = render(() => undefined, reorderProps({ onMove }), MIXED);
        act(() => item(nav, "cinder").focus());
        act(() => {
          item(nav, "cinder").dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "ArrowUp",
              metaKey: true,
              shiftKey: true,
              bubbles: true
            })
          );
        });
        expect(onMove).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(item(nav, "cinder"));
      });
    });
  });

  describe("scheduled-sync pause mark", () => {
    it("draws a quiet pause glyph and accessible label only on paused repositories", () => {
      const nav = render(() => undefined, undefined, [
        {
          key: "__all",
          label: null,
          entries: [
            { id: "atlas", name: "atlas-api", containsSelection: false, pinned: false, syncPaused: true },
            { id: "beacon", name: "beacon-web", containsSelection: false, pinned: false }
          ]
        }
      ]);
      const paused = item(nav, "atlas-api");
      const active = item(nav, "beacon-web");

      expect(paused.getAttribute("aria-label")).toBe("atlas-api, scheduled sync paused");
      expect(paused.querySelector(".repo-index__name")?.textContent).toBe("atlas-api");
      expect(paused.querySelector(".repo-index__label")).toBeNull();
      const mark = paused.querySelector(".repo-index__paused");
      expect(mark).not.toBeNull();
      expect(mark?.getAttribute("aria-hidden")).toBe("true");
      expect(mark?.querySelector("svg")).not.toBeNull();

      expect(active.getAttribute("aria-label")).toBeNull();
      expect(active.querySelector(".repo-index__paused")).toBeNull();
    });

    // The duplicate hint: a quiet text count for the eye, said in words to a
    // screen reader, and nothing on a project checked out once.
    it("counts a project checked out twice and says so in the name", () => {
      const nav = render(() => undefined, undefined, [
        {
          key: "__all",
          label: null,
          entries: [
            { id: "gh", name: "PwrGit", containsSelection: false, pinned: false, otherCheckouts: 1, syncPaused: true },
            { id: "gl", name: "PwrGit-gitlab", containsSelection: false, pinned: false, otherCheckouts: 2 },
            { id: "solo", name: "solo", containsSelection: false, pinned: false }
          ]
        }
      ]);
      // The count is in the button's text, so find names by the name span.
      const named = (name: string): HTMLButtonElement =>
        [...nav.querySelectorAll<HTMLButtonElement>("button")].find(
          (b) => b.querySelector(".repo-index__name")?.textContent === name
        )!;
      const twice = named("PwrGit");
      expect(twice.querySelector(".repo-index__copies")?.textContent).toBe("×2");
      expect(twice.querySelector(".repo-index__copies")?.getAttribute("aria-hidden")).toBe("true");
      expect(twice.getAttribute("aria-label")).toBe(
        "PwrGit, scheduled sync paused, also checked out in 1 other place"
      );
      expect(named("PwrGit-gitlab").querySelector(".repo-index__copies")?.textContent).toBe("×3");
      expect(named("PwrGit-gitlab").getAttribute("aria-label")).toBe(
        "PwrGit-gitlab, also checked out in 2 other places"
      );
      expect(named("solo").querySelector(".repo-index__copies")).toBeNull();
      expect(named("solo").getAttribute("aria-label")).toBeNull();
    });
  });
});
