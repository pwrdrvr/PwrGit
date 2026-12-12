import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import "../../../src/renderer/src/styles/app.css";
import { ContextMenu, type MenuItem } from "../../../src/renderer/src/features/shell/ContextMenu";

/** A menu entry without its handler, so a spec can generate it. */
export type EntrySpec =
  | {
      type: "item";
      label: string;
      hint?: string;
      checked?: boolean;
      radio?: boolean;
      inset?: boolean;
      shortcut?: string;
      disabled?: boolean;
      danger?: boolean;
    }
  | { type: "sep" }
  | { type: "heading"; label: string; hint?: string };

export type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };

/** One rendered entry: its box, where its label's text starts, and whether
 *  anything inside it is wider than the box. */
export type EntryGeometry = {
  kind: "item" | "heading";
  box: Rect;
  labelLeft: number;
  labelLines: number;
  overflowX: boolean;
  hasDetail: boolean;
};

export type MenuGeometry = {
  menu: Rect;
  menuOverflowX: boolean;
  viewport: { width: number; height: number };
  entries: EntryGeometry[];
};

const rect = (r: DOMRect): Rect => ({
  left: r.left,
  right: r.right,
  top: r.top,
  bottom: r.bottom,
  width: r.width,
  height: r.height
});

/** The first glyph box of an element's own label text, which is a bare text
 *  node for a one-line entry and the stack's first span for a two-line one. */
function labelBox(el: HTMLElement): { left: number; lines: number } {
  const stackLabel = el.querySelector<HTMLElement>(".pop-menu__stack > span:first-child");
  const host = stackLabel ?? el;
  const text = [...host.childNodes].find(
    (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== ""
  );
  if (text === undefined) return { left: Number.NaN, lines: 0 };
  const range = document.createRange();
  range.selectNodeContents(text);
  const rects = [...range.getClientRects()].filter((r) => r.width > 0);
  const tops = new Set(rects.map((r) => Math.round(r.top)));
  return { left: rects[0]?.left ?? Number.NaN, lines: tops.size };
}

let root: Root | null = null;
const harness = {
  ready: (async () => {
    await Promise.all(
      ['400 13px "Geist Sans"', '400 11px "Geist Sans"', '600 10px "Geist Sans"'].map((font) =>
        document.fonts.load(font)
      )
    );
    await document.fonts.ready;
  })(),
  mount(entries: EntrySpec[], theme: "light" | "dark" = "light"): void {
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    root?.unmount();
    root = createRoot(document.getElementById("root")!);
    const noop = (): void => undefined;
    const items: MenuItem[] = entries.map((entry) =>
      entry.type === "item" ? { ...entry, onSelect: noop } : entry
    );
    // Synchronous, so the caller can measure in the same task: the layout
    // effect that places the menu runs inside this commit.
    flushSync(() => {
      root!.render(<ContextMenu x={16} y={16} label="Generated menu" items={items} onClose={noop} />);
    });
  },
  measure(): MenuGeometry | null {
    const menu = document.querySelector<HTMLElement>(".pop-menu");
    if (menu === null) return null;
    const entries = [...menu.querySelectorAll<HTMLElement>(".pop-menu__item, .pop-menu__heading")].map(
      (el): EntryGeometry => {
        const label = labelBox(el);
        return {
          kind: el.classList.contains("pop-menu__heading") ? "heading" : "item",
          box: rect(el.getBoundingClientRect()),
          labelLeft: label.left,
          labelLines: label.lines,
          overflowX: el.scrollWidth > el.clientWidth + 1,
          hasDetail: el.querySelector(".pop-menu__hint, .pop-menu__heading-hint") !== null
        };
      }
    );
    return {
      menu: rect(menu.getBoundingClientRect()),
      menuOverflowX: menu.scrollWidth > menu.clientWidth + 1,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      entries
    };
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
