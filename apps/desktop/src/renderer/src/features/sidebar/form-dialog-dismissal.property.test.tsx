// @vitest-environment jsdom
import fc from "fast-check";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { err, ok, type ForkTrackingOffer, type Profile, type Repo } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: () => () => undefined
}));
import { CloneRepoDialog } from "./CloneRepoDialog";
import { ForkRepoDialog } from "./ForkRepoDialog";
import { ForkCheckoutDialog } from "./ForkCheckoutDialog";
import { ForkTrackingRecoveryDialog } from "./ForkTrackingRecoveryDialog";

/*
 * Model: one of the four forms that share the `.clone-dialog` shell, idle,
 * with the user pointing and typing at it in any order. A gesture presses one
 * part of the screen and releases over another, with any mouse button; keys
 * are Tab, Shift+Tab and Escape, sent to whatever holds focus.
 *
 * The browser's half is emulated here, because jsdom does none of it:
 * - a press moves focus to the nearest focusable ancestor of what was
 *   pressed, or to <body> when there is none (the backdrop);
 * - a primary-button release fires `click` on the nearest common ancestor of
 *   the press and release targets, a middle release fires `auxclick` there,
 *   and a secondary press fires `contextmenu` on the pressed element;
 * - a Tab nobody prevented moves to the next tab stop in the document.
 *
 * Promise: these forms close only when the user asks. Every Escape and every
 * click that lands on Close or the footer's Cancel / Not now closes once;
 * nothing else closes them — not a press on the backdrop, not a selection
 * dragged out of a field and released past the edge, not a right or middle
 * click, and not losing focus to <body> first.
 */

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const profile: Profile = {
  id: "p",
  name: "Test",
  email: "test@example.com",
  mono: "T",
  roots: [],
  onboardingCompleted: true,
  showInMenu: true
};

const trackedRepo: Pick<Repo, "id" | "profileId" | "name" | "identity"> = {
  id: "repo-a",
  profileId: "p",
  name: "sparkline",
  identity: {
    host: "github", hostname: "github.com", owner: "riverbend", name: "sparkline",
    nameWithOwner: "riverbend/sparkline", visibility: "public",
    parent: { nameWithOwner: "octo-labs/sparkline", url: "https://github.com/octo-labs/sparkline" }
  }
};
const trackingOffer: ForkTrackingOffer = {
  branch: "main", upstream: "upstream/main", upstreamRemote: "upstream", target: "origin/main",
  parent: "octo-labs/sparkline",
  targets: [
    { remote: "origin", nameWithOwner: "riverbend/sparkline", ref: "origin/main" },
    { remote: "lumen", nameWithOwner: "lumen-co/sparkline", ref: "lumen/main" }
  ]
};

type DialogKind = "clone" | "fork" | "forkCheckout" | "forkTracking";
const DIALOGS: DialogKind[] = ["clone", "fork", "forkCheckout", "forkTracking"];

function render(kind: DialogKind, onClose: () => void): ReactElement {
  switch (kind) {
    case "clone":
      return createElement(CloneRepoDialog, {
        profile, onCloned: () => undefined, onReveal: () => undefined, onClose
      });
    case "fork":
      return createElement(ForkRepoDialog, {
        profile, onForked: () => undefined, onReveal: () => undefined, onClose
      });
    case "forkCheckout":
      return createElement(ForkCheckoutDialog, {
        profileId: "p", repoId: "r", repoName: "repo", onForked: () => undefined, onClose
      });
    case "forkTracking":
      return createElement(ForkTrackingRecoveryDialog, {
        repo: trackedRepo, worktreeId: "wt-a", entry: { from: "pull" },
        onRepaired: () => undefined, onClose
      });
  }
}

/** Parts of the screen a pointer can land on. */
type Target = "backdrop" | "panel" | "title" | "body" | "field" | "footer" | "close" | "cancel";
const TARGETS: Target[] = ["backdrop", "panel", "title", "body", "field", "footer", "close", "cancel"];

type Op =
  | { kind: "gesture"; press: Target; release: Target; button: 0 | 1 | 2 }
  | { kind: "key"; key: "Tab" | "ShiftTab" | "Escape" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant("gesture" as const),
      press: fc.constantFrom(...TARGETS),
      release: fc.constantFrom(...TARGETS),
      button: fc.constantFrom(0 as const, 0 as const, 0 as const, 1 as const, 2 as const)
    }),
    weight: 5
  },
  {
    arbitrary: fc.record({
      kind: fc.constant("key" as const),
      key: fc.constantFrom("Tab" as const, "ShiftTab" as const, "Escape" as const)
    }),
    weight: 2
  }
);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") return Promise.resolve(ok({ owners: [], forges: [] }));
    if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
    if (channel === "repo:forkCheckoutPreflight") {
      return Promise.resolve(err({ kind: "remote", code: "failed", message: "No forge here." }));
    }
    if (channel === "repo:refreshIdentities") return Promise.resolve(ok({ changed: 0, outcomes: [] }));
    if (channel === "remote:inspectForkTracking") return Promise.resolve(ok(trackingOffer));
    return Promise.resolve(ok([]));
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

const panel = (): HTMLElement => container.querySelector<HTMLElement>('[role="dialog"]')!;

function element(target: Target): HTMLElement {
  const dialog = panel();
  const pick = (selector: string): HTMLElement => {
    const found = dialog.querySelector<HTMLElement>(selector);
    if (found === null) throw new Error(`no ${selector} in ${dialog.getAttribute("aria-label")}`);
    return found;
  };
  switch (target) {
    case "backdrop": return container.querySelector<HTMLElement>(".overlay-backdrop")!;
    case "panel": return dialog;
    case "title": return pick(".clone-dialog__title strong");
    case "body": return pick(".clone-dialog__body");
    case "field": return pick(".clone-dialog__body input");
    case "footer": return pick(".clone-dialog__foot");
    case "close": return pick('.clone-dialog__title [aria-label="Close"]');
    case "cancel": return pick(".clone-dialog__foot .modal__cancel");
  }
}

const FOCUSABLE = "a[href],button,input,select,textarea,[tabindex]";

function focusable(el: HTMLElement): boolean {
  return el.matches(FOCUSABLE) && !el.hasAttribute("disabled");
}

/** Where Chromium sends focus when `el` is pressed. */
function pressFocus(el: HTMLElement): void {
  for (let node: HTMLElement | null = el; node !== null; node = node.parentElement) {
    if (focusable(node)) {
      node.focus();
      return;
    }
  }
  (document.activeElement as HTMLElement | null)?.blur();
}

function commonAncestor(a: HTMLElement, b: HTMLElement): HTMLElement {
  for (let node: HTMLElement | null = a; node !== null; node = node.parentElement) {
    if (node.contains(b)) return node;
  }
  return document.body;
}

function mouse(target: Element, type: string, button: number): void {
  const Ctor = type.startsWith("pointer") && typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
  target.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, button }));
}

function tabStops(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => !el.hasAttribute("disabled") && el.tabIndex >= 0
  );
}

/** What the user asked for, by the promise: a click on Close or Cancel. */
function dismissesByClick(el: HTMLElement): boolean {
  const close = element("close");
  const cancel = element("cancel");
  return [close, cancel].some(
    (button) => !button.hasAttribute("disabled") && button.contains(el)
  );
}

async function replay(kind: DialogKind, ops: Op[]): Promise<void> {
  const onClose = vi.fn();
  // A fresh root per run, so shrinking replays from a clean dialog too.
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(render(kind, onClose)));
  let expected = 0;
  for (const op of ops) {
    if (op.kind === "gesture") {
      const press = element(op.press);
      const release = element(op.release);
      act(() => {
        mouse(press, "pointerdown", op.button);
        mouse(press, "mousedown", op.button);
        pressFocus(press);
        if (op.button === 2) mouse(press, "contextmenu", op.button);
        mouse(release, "pointerup", op.button);
        mouse(release, "mouseup", op.button);
      });
      if (op.button === 2) continue;
      const clicked = commonAncestor(press, release);
      if (op.button === 0 && dismissesByClick(clicked)) expected += 1;
      act(() => mouse(clicked, op.button === 0 ? "click" : "auxclick", op.button));
    } else if (op.key === "Escape") {
      expected += 1;
      act(() => {
        (document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
        );
      });
    } else {
      const shiftKey = op.key === "ShiftTab";
      const from = document.activeElement as HTMLElement | null;
      let prevented = false;
      act(() => {
        const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
        (from ?? document.body).dispatchEvent(event);
        prevented = event.defaultPrevented;
      });
      if (!prevented && document.activeElement === from) {
        const stops = tabStops();
        const at = from === null ? -1 : stops.indexOf(from);
        const next = stops[shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length];
        act(() => next?.focus());
      }
    }
    expect(onClose).toHaveBeenCalledTimes(expected);
  }
}

describe.each(DIALOGS)("%s dialog", (kind) => {
  it("closes once per Escape or Close/Cancel click, and on nothing else", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 12 }), (ops) => replay(kind, ops)),
      { numRuns: 25 }
    );
  });

  it("stays open when a selection is dragged out of a field and released past the edge", async () => {
    await replay(kind, [{ kind: "gesture", press: "field", release: "backdrop", button: 0 }]);
  });

  it("stays open when the backdrop is pressed, then closes on Escape from <body>", async () => {
    await replay(kind, [
      { kind: "gesture", press: "backdrop", release: "backdrop", button: 0 },
      { kind: "key", key: "Escape" }
    ]);
  });

  it("closes on a press inside Cancel that is released inside it", async () => {
    await replay(kind, [{ kind: "gesture", press: "cancel", release: "cancel", button: 0 }]);
  });
});
