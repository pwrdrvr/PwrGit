// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BusyLabel, SteadyLabel } from "./BusyLabel";
import { CloseButton } from "./CloseButton";

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const tooltip = (): string | undefined =>
  document.querySelector('[role="tooltip"]')?.textContent ?? undefined;

it("shows its tooltip when tabbed to, not when the dialog opens on it", async () => {
  const onClose = vi.fn();
  await act(async () =>
    root.render(
      <>
        <button id="opener" />
        <div role="dialog">
          <CloseButton onClose={onClose} />
          <input />
        </div>
      </>
    )
  );
  const close = host.querySelector<HTMLButtonElement>('[aria-label="Close"]')!;
  await act(async () => host.querySelector<HTMLButtonElement>("#opener")!.focus());
  await act(async () => close.focus());
  expect(tooltip()).toBeUndefined();

  await act(async () => host.querySelector("input")!.focus());
  await act(async () => close.focus());
  expect(tooltip()).toBe("Close (Esc)");

  await act(async () => close.click());
  expect(onClose).toHaveBeenCalledOnce();
});

it("reads out only the label it shows and measures them all", async () => {
  await act(async () =>
    root.render(
      <>
        <BusyLabel busy idle="Fetch" working="Fetching…" />
        <SteadyLabel text="Cancel" options={["Cancel", "Canceling…", "Finishing…"]} />
      </>
    )
  );
  const labels = [...host.querySelectorAll<HTMLElement>(".steady-label")];
  expect(labels.map((label) => label.textContent)).toEqual(["Fetching…", "Cancel"]);
  expect(labels.map((label) => label.dataset["options"]?.split("\n").length)).toEqual([2, 3]);
});
