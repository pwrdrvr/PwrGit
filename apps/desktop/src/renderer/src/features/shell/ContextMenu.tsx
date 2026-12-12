import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject
} from "react";
import { createPortal } from "react-dom";
import { useDismissable } from "../../lib/useDismissable";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { CheckGlyph } from "../../lib/CheckGlyph";

export type MenuItem =
  | {
      type: "item";
      label: string;
      danger?: boolean;
      disabled?: boolean;
      /** A second, muted line. A disabled entry carries the reason it is
       *  disabled here: a disabled button takes no hover, so a tooltip would
       *  never show, and the reason is what a reader can act on. */
      hint?: string;
      /** Set for a toggle: the entry becomes a `menuitemcheckbox` and leads
       *  with PwrAgnt's check box, a muted outline when off. A check typed
       *  into the label instead was read aloud as "check mark" and announced
       *  no state. Once any entry has it, every entry takes the check column
       *  so labels stay aligned. */
      checked?: boolean;
      /** With `checked`: one of a group where exactly one is on, so the
       *  entry is a `menuitemradio` rather than a checkbox. */
      radio?: boolean;
      /** A setting, not a command: choosing it leaves the menu open, so the
       *  reader can change several and see each take. The menu still closes
       *  on its trigger, an outside click and Escape. */
      keepOpen?: boolean;
      /** Without `checked`: still lead with an empty check slot. Only needed
       *  in a menu with no checkable entry; one that has any gives every
       *  entry the slot. */
      inset?: boolean;
      /** The key that does the same thing outside the menu, drawn muted at
       *  the entry's end ("⇧⌘↑") as PwrAgnt's menus do. */
      shortcut?: string;
      /** `shortcut` in `aria-keyshortcuts` form ("Meta+Shift+ArrowUp"). */
      keyshortcuts?: string;
      onSelect: () => void;
    }
  | { type: "sep" }
  /** A label over the group of entries below it ("Fetch automatically").
   *  Not focusable, and not a menu item: the arrow keys pass over it. */
  | {
      type: "heading";
      label: string;
      /** A muted sentence under the heading that applies to every entry in
       *  its group, so it is not repeated on each one. */
      hint?: string;
    };

export interface ContextMenuPlacementInput {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  align?: "start" | "end";
  placement?: "below" | "above";
  /** True when the menu is attached to a trigger control rather than a free
   *  pointer coordinate, so overflowing prefers scrolling on the anchor's roomier
   *  side over sliding back across the trigger or its split-button face. */
  anchored?: boolean;
  gutter?: number;
}

export interface ContextMenuPlacement {
  left: number;
  top: number;
  maxHeight?: number;
}

export function placeContextMenu({
  x,
  y,
  width,
  height,
  viewportWidth,
  viewportHeight,
  align = "start",
  placement = "below",
  anchored = false,
  gutter = 8
}: ContextMenuPlacementInput): ContextMenuPlacement {
  let left = align === "end" ? x - width : x;
  if (left + width > viewportWidth - gutter) left = viewportWidth - width - gutter;
  left = Math.max(gutter, left);

  const maxViewportHeight = Math.max(0, viewportHeight - 2 * gutter);
  const spaceBelow = Math.max(0, viewportHeight - gutter - y);
  const spaceAbove = Math.max(0, y - gutter);

  if (placement === "above") {
    if (y - height >= gutter && y <= viewportHeight - gutter) {
      return { left, top: y - height };
    }
    if (anchored && spaceAbove >= spaceBelow) {
      const clampedY = Math.min(y, viewportHeight - gutter);
      const avail = Math.max(0, clampedY - gutter);
      return height > avail
        ? { left, top: gutter, maxHeight: avail }
        : { left, top: clampedY - height };
    }
    if (height > maxViewportHeight) {
      return { left, top: gutter, maxHeight: maxViewportHeight };
    }
    let top = y - height;
    if (top + height > viewportHeight - gutter) top = viewportHeight - height - gutter;
    return { left, top: Math.max(gutter, top) };
  }

  if (y >= gutter && y + height <= viewportHeight - gutter) {
    return { left, top: y };
  }
  if (anchored && spaceBelow >= spaceAbove) {
    const top = Math.max(gutter, y);
    const avail = Math.max(0, viewportHeight - gutter - top);
    return height > avail ? { left, top, maxHeight: avail } : { left, top };
  }
  if (height > maxViewportHeight) {
    return { left, top: gutter, maxHeight: maxViewportHeight };
  }
  let top = y;
  if (top + height > viewportHeight - gutter) top = viewportHeight - height - gutter;
  return { left, top: Math.max(gutter, top) };
}

/**
 * A context menu anchored at a screen point (right-click). Portalled to <body>,
 * clamped into the viewport, and dismissed on outside click / Escape / scroll /
 * another right-click. Shares the .pop-menu styling with the kebab dropdown.
 */
export function ContextMenu({
  x,
  y,
  items,
  onClose,
  label,
  triggerRef,
  focusReturnRef,
  align = "start",
  placement = "below"
}: {
  x: number;
  y: number;
  /** Which edge of the menu `x` names. `start` for a pointer, whose menu opens
   *  rightward from where it was clicked. `end` for a trigger at the right of
   *  its row, so the menu opens back over that row rather than out across the
   *  pane beside it. That is how `WorktreeMenu`'s kebab already behaves. */
  align?: "start" | "end";
  /** `above` opens upward from `y`, for a trigger at the bottom of a pane
   *  (the sidebar's Hidden list), so the menu does not cover it. */
  placement?: "below" | "above";
  items: MenuItem[];
  onClose: () => void;
  /** Accessible menu name for callers with more specific actions. */
  label?: string;
  /** A trigger click toggles the menu instead of counting as an outside click. */
  triggerRef?: RefObject<HTMLElement | null>;
  /** Focus returns here on Escape. Clicking this control can dismiss the menu. */
  focusReturnRef?: RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // A right-click menu has no trigger element to return focus to; the empty
  // ref makes that the no-op case rather than a special one.
  const noTrigger = useRef<HTMLElement | null>(null);
  const [pos, setPos] = useState<ContextMenuPlacement>({
    left: x,
    top: y
  });

  // Mounted only while open, so `open` is constant here. Escape + focus
  // restore, and the arrow/typeahead contract its role="menu" already promised
  // — this one component is the keyboard behaviour for seven call sites.
  useDismissable({
    open: true,
    onDismiss: onClose,
    triggerRef: focusReturnRef ?? triggerRef ?? noTrigger,
    surfaceRef: ref
  });
  useMenuNavigation({ open: true, menuRef: ref, onClose });
  // A heading's hint is read with every entry under it: headings are
  // presentational, and arrow keys only visit the entries.
  const hintId = useId();
  // PwrAgnt's check column: one checkable entry indents every label to it.
  const checkColumn = items.some((it) => it.type === "item" && it.checked !== undefined);
  const groupHint: (string | undefined)[] = [];
  let currentHint: string | undefined;
  items.forEach((it, i) => {
    if (it.type === "sep") currentHint = undefined;
    else if (it.type === "heading") {
      currentHint = it.hint === undefined ? undefined : `${hintId}-${i}`;
    }
    groupHint.push(it.type === "item" ? currentHint : undefined);
  });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const borderHeight = Math.max(0, el.offsetHeight - el.clientHeight);
    const naturalHeight = Math.max(r.height, el.scrollHeight + borderHeight);
    setPos(
      placeContextMenu({
        x,
        y,
        width: r.width,
        height: naturalHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        align,
        placement,
        anchored: triggerRef !== undefined
      })
    );
    // Initial focus belongs to useMenuNavigation, which also seeds the roving
    // tabindex; focusing here too would fight it on every reposition.
  }, [x, y, items.length, align, placement, triggerRef]);

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      if (
        ref.current &&
        !ref.current.contains(target) &&
        !triggerRef?.current?.contains(target)
      ) {
        onClose();
      }
    };
    const onScroll = (e: Event): void => {
      const target = e.target;
      if (target instanceof Node && ref.current?.contains(target)) return;
      onClose();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("contextmenu", onDown, true);
    // The focus-return control can also be activated by Enter or Space.
    if (focusReturnRef !== undefined) window.addEventListener("click", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("contextmenu", onDown, true);
      window.removeEventListener("click", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose, triggerRef, focusReturnRef]);

  return createPortal(
    <div
      ref={ref}
      className={`pop-menu${checkColumn ? " pop-menu--check-column" : ""}`}
      role="menu"
      aria-label={label}
      style={{
        position: "fixed",
        left: pos.left,
        top: pos.top,
        ...(pos.maxHeight === undefined ? {} : { maxHeight: pos.maxHeight })
      }}
      // A portal's React events still bubble to the component that rendered
      // it: a click on a separator or a right-click here reached the
      // worktree row under a kebab, selecting it or opening its own menu.
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {items.map((it, i) =>
        it.type === "sep" ? (
          <div key={i} className="pop-menu__sep" />
        ) : it.type === "heading" ? (
          <div key={i} className="pop-menu__heading" role="presentation">
            {it.label}
            {it.hint !== undefined && (
              <span id={`${hintId}-${i}`} className="pop-menu__heading-hint">
                {it.hint}
              </span>
            )}
          </div>
        ) : (
          <button
            key={i}
            className={`pop-menu__item${it.danger === true ? " pop-menu__item--danger" : ""}`}
            role={
              it.checked === undefined
                ? "menuitem"
                : it.radio === true
                  ? "menuitemradio"
                  : "menuitemcheckbox"
            }
            aria-checked={it.checked}
            aria-describedby={groupHint[i]}
            aria-keyshortcuts={it.keyshortcuts}
            disabled={it.disabled === true}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              it.onSelect();
              if (it.keepOpen !== true) onClose();
            }}
          >
            {(checkColumn || it.inset === true) && (
              <span className="pop-menu__check" aria-hidden="true">
                {it.checked !== undefined && it.radio !== true ? (
                  <CheckGlyph size={10} />
                ) : (
                  it.checked === true && <CheckGlyph />
                )}
              </span>
            )}
            {it.hint === undefined ? (
              it.label
            ) : (
              <span className="pop-menu__stack">
                <span>{it.label}</span>
                <span className="pop-menu__hint">{it.hint}</span>
              </span>
            )}
            {it.shortcut !== undefined && (
              <span className="pop-menu__shortcut" aria-hidden="true">
                {it.shortcut}
              </span>
            )}
          </button>
        )
      )}
    </div>,
    document.body
  );
}
