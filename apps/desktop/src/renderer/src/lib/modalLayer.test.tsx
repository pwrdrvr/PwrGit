// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useModalLayer } from "./modalLayer";
import { useDismissable } from "./useDismissable";

let root: Root;
let host: HTMLElement;
let style: HTMLStyleElement;
beforeEach(() => {
  style = document.createElement("style");
  style.textContent = ".overlay-backdrop { z-index: 100 } .tall { z-index: 110 } .popover { z-index: 150 }";
  document.head.append(style);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  style.remove();
});
const z = (name: string): number =>
  Number(getComputedStyle(host.querySelector(`[data-name="${name}"]`)!.closest(".overlay-backdrop")!).zIndex);

function Dialog({ name, tall = false }: { name: string; tall?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalLayer(ref);
  // Keyed, so a new name is a new element under one registration.
  return (
    <div key={name} className={`overlay-backdrop${tall ? " tall" : ""}`}>
      <div ref={ref} data-name={name} />
    </div>
  );
}
function Popover() {
  const ref = useRef<HTMLDivElement>(null);
  useModalLayer(ref, { covers: false });
  return <div ref={ref} className="popover" />;
}

describe("useModalLayer", () => {
  it("leaves a dialog that is alone where its stylesheet puts it", async () => {
    await act(async () => root.render(<Dialog name="a" />));
    expect(host.querySelector<HTMLElement>(".overlay-backdrop")!.style.zIndex).toBe("");
  });

  it("raises a newer dialog over an older one that comes later in the document", async () => {
    const tree = (late: boolean) => <>{late && <Dialog name="late" />}<Dialog name="first" tall /></>;
    await act(async () => root.render(tree(false)));
    await act(async () => root.render(tree(true)));
    expect(z("late")).toBeGreaterThan(z("first"));
  });

  it("keeps a raised dialog on top when its element is replaced", async () => {
    const tree = (name: string | null) => <><Dialog name="first" tall />{name !== null && <Dialog key="host" name={name} />}</>;
    await act(async () => root.render(tree(null)));
    await act(async () => root.render(tree("confirm")));
    await act(async () => root.render(tree("choice")));
    expect(z("choice")).toBeGreaterThan(z("first"));
  });

  it("does not climb over a click-away popover, which sits above menus", async () => {
    const tree = (dialog: boolean) => <><Popover />{dialog && <Dialog name="a" />}</>;
    await act(async () => root.render(tree(false)));
    await act(async () => root.render(tree(true)));
    expect(z("a")).toBe(100);
  });

  it("does not dismiss the popup it is rendered in", async () => {
    function Card() {
      const surfaceRef = useRef<HTMLDivElement>(null);
      const triggerRef = useRef<HTMLButtonElement>(null);
      const [open, setOpen] = useState(true);
      const [asking, setAsking] = useState(false);
      useDismissable({ open, onDismiss: () => setOpen(false), triggerRef, surfaceRef });
      return open ? (
        <div ref={surfaceRef}>
          <button onClick={() => setAsking(true)} />
          {asking && <Dialog name="inner" />}
        </div>
      ) : null;
    }
    await act(async () => root.render(<Card />));
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector('[data-name="inner"]')).not.toBeNull();
  });
});
