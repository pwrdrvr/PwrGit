// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { err, ok, type Profile } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: () => () => undefined
}));
import { CloneRepoDialog } from "./CloneRepoDialog";
import { ForkRepoDialog } from "./ForkRepoDialog";
import { ForkCheckoutDialog } from "./ForkCheckoutDialog";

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

let container: HTMLDivElement;
let root: Root;
let opener: HTMLButtonElement;

beforeEach(() => {
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:cloneCatalog") return Promise.resolve(ok({ owners: [], forges: [] }));
    if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
    if (channel === "repo:forkCheckoutPreflight") {
      return Promise.resolve(err({ kind: "remote", code: "failed", message: "No forge here." }));
    }
    return Promise.resolve(ok([]));
  });
  opener = document.createElement("button");
  opener.textContent = "Clone…";
  document.body.append(opener);
  opener.focus();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  opener.remove();
  vi.resetAllMocks();
});

function press(target: Element, key: string, shiftKey = false): void {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true })
    );
  });
}

const dialog = (): HTMLElement => container.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (name: string): HTMLButtonElement =>
  [...dialog().querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name
  )!;

// Clone and Fork share the `.clone-dialog` shell, and before useModal both let
// Tab walk off the footer into the window behind them (SC 2.4.3).
describe.each([
  {
    title: "CloneRepoDialog",
    sourceId: "clone-source",
    render: (onClose: () => void): ReactElement =>
      createElement(CloneRepoDialog, {
        profile,
        onCloned: () => undefined,
        onReveal: () => undefined,
        onClose
      })
  },
  {
    title: "ForkRepoDialog",
    sourceId: "fork-source",
    render: (onClose: () => void): ReactElement =>
      createElement(ForkRepoDialog, {
        profile,
        onForked: () => undefined,
        onReveal: () => undefined,
        onClose
      })
  }
])("$title as a modal", ({ sourceId, render }) => {
  async function open(onClose: () => void = () => undefined): Promise<void> {
    await act(async () => root.render(render(onClose)));
  }

  it("lands focus in the source field", async () => {
    await open();
    expect(document.activeElement?.id).toBe(sourceId);
  });

  it("wraps Tab from the footer back to the top of the dialog", async () => {
    await open();
    // Nothing is chosen yet, so the submit button is disabled and Cancel is
    // the last stop; the title bar's Close is the first.
    button("Cancel").focus();
    press(document.activeElement!, "Tab");
    expect(document.activeElement).toBe(button("Close"));
    press(document.activeElement!, "Tab", true);
    expect(document.activeElement).toBe(button("Cancel"));
  });

  it("closes on Escape from anywhere in the dialog, once", async () => {
    const onClose = vi.fn();
    await open(onClose);
    // The search fields used to call onClose themselves; with useModal owning
    // Escape too, that would have been two closes for one keypress.
    press(document.getElementById(sourceId)!, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);

    // And from a control that is not a search field, which used to do nothing.
    button("Cancel").focus();
    press(document.activeElement!, "Escape");
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

// These dialogs are forms: closing one throws away the search, the pick and
// the destination. A click that lands past the panel's edge, or a text
// selection dragged out of a field and released over the backdrop (the browser
// fires that click on the backdrop), used to close it. Only Close, Cancel and
// Escape may.
describe.each([
  {
    title: "CloneRepoDialog",
    render: (onClose: () => void): ReactElement =>
      createElement(CloneRepoDialog, {
        profile,
        onCloned: () => undefined,
        onReveal: () => undefined,
        onClose
      })
  },
  {
    title: "ForkRepoDialog",
    render: (onClose: () => void): ReactElement =>
      createElement(ForkRepoDialog, {
        profile,
        onForked: () => undefined,
        onReveal: () => undefined,
        onClose
      })
  },
  {
    title: "ForkCheckoutDialog",
    render: (onClose: () => void): ReactElement =>
      createElement(ForkCheckoutDialog, {
        profileId: profile.id,
        repoId: "r",
        repoName: "repo",
        onForked: () => undefined,
        onClose
      })
  }
])("$title keeps its form on an outside click", ({ render }) => {
  const backdrop = (): HTMLElement =>
    container.querySelector<HTMLElement>(".overlay-backdrop")!;

  function pointer(target: Element, type: "mousedown" | "mouseup" | "click"): void {
    act(() => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    });
  }

  it("stays open when the backdrop is clicked", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(render(onClose)));
    pointer(backdrop(), "mousedown");
    pointer(backdrop(), "mouseup");
    pointer(backdrop(), "click");
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it("stays open when a press inside is released over the backdrop", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(render(onClose)));
    const field = dialog().querySelector("input")!;
    pointer(field, "mousedown");
    pointer(backdrop(), "mouseup");
    // The click goes to the nearest common ancestor: the backdrop itself.
    pointer(backdrop(), "click");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("still closes from Close", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(render(onClose)));
    act(() => button("Close").click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
