// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CopyButton } from "./CopyButton";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it.each([
  ["Copied", "Copied", () => Promise.resolve()],
  ["Failed", "Couldn’t copy", () => Promise.reject(new Error("refused"))]
])("answers %s in its own label, then goes back", async (answer, announced, copy) => {
  await act(async () => root.render(<CopyButton className="b" copy={copy} label="Copy path" />));
  const button = container.querySelector("button")!;
  const reserved = button.querySelector<HTMLElement>("[data-options]")!.dataset["options"];
  await act(async () => button.click());
  expect(button.textContent).toBe(answer);
  expect(container.querySelector("[role=status]")!.textContent).toBe(announced);
  // The width it holds is the same in every state.
  expect(reserved!.split("\n")).toEqual(expect.arrayContaining(["Copy path", answer]));
  expect(button.querySelector<HTMLElement>("[data-options]")!.dataset["options"]).toBe(reserved);
  act(() => void vi.advanceTimersByTime(2000));
  expect(button.textContent).toBe("Copy path");
});
