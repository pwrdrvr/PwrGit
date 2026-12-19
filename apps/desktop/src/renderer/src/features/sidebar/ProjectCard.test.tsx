// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ok, type Repo } from "@pwrgit/shared";
import { HOVER_INTENT_DWELL_MS } from "../../lib/hoverIntent";

const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch }));

import { useProjectCard } from "./ProjectCard";

/**
 * A press on a project card's trigger is for the trigger's own action
 * (select, expand, open a menu, drag), never for the card. The card used to
 * open after the press anyway, because the pointer stayed put, and then sat
 * over the next row the pointer went for: in CI every sidebar click after a
 * pause landed on the card ("…project-card subtree intercepts pointer
 * events").
 */

const DWELL_MS = HOVER_INTENT_DWELL_MS + 100;

const repo: Repo = {
  id: "lumen",
  name: "lumen",
  path: "/Users/demo/github/lumen",
  profileId: "demo",
  pinned: false,
  worktrees: []
};

let cleanup: (() => Promise<void>) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  dispatch.mockReset();
  dispatch.mockResolvedValue(ok({ remotes: [], checkouts: [] }));
});

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.useRealTimers();
});

function Host() {
  const card = useProjectCard({ repos: [repo], onJump: () => undefined, onConsolidate: () => undefined });
  const trigger = card.trigger(repo.id);
  return (
    <>
      <button
        id="trigger"
        onMouseEnter={trigger.onMouseEnter}
        onMouseLeave={trigger.onMouseLeave}
        onPointerDownCapture={trigger.onPointerDown}
      >
        lumen
      </button>
      {card.tooltipNode}
    </>
  );
}

const mount = async (): Promise<HTMLElement> => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Host />));
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  return container.querySelector<HTMLElement>("#trigger")!;
};

const card = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[role="dialog"][aria-label="Project"]');

const enter = (el: HTMLElement) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
const press = (el: HTMLElement) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
const advance = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
  });

it("opens after a rest on its trigger", async () => {
  const trigger = await mount();
  await enter(trigger);
  await advance(DWELL_MS);
  expect(card()).not.toBeNull();
});

it("never opens after a press, however long the pointer then rests", async () => {
  const trigger = await mount();
  await enter(trigger);
  await press(trigger);
  await advance(DWELL_MS * 10);
  expect(card()).toBeNull();
});

it("closes at once when its trigger is pressed", async () => {
  const trigger = await mount();
  await enter(trigger);
  await advance(DWELL_MS);
  expect(card()).not.toBeNull();
  await press(trigger);
  expect(card()).toBeNull();
});
