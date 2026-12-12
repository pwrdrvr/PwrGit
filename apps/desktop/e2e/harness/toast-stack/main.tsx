import { StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { ToastHost } from "../../../src/renderer/src/features/shell/ToastHost";
import { dismissToast, dismissToastGroup, dismissToastKey, showInfoToast, subscribeToasts } from "../../../src/renderer/src/lib/toast";
import "../../../src/renderer/src/styles/app.css";

/**
 * The real `ToastHost` (and the `AppUpdateToast` it hosts) against a fake
 * preload bridge, with contrived data: one Help → Check for Updates walked
 * through every phase, and a standing sticky notice above it.
 */

if (new URLSearchParams(location.search).get("theme") === "dark") {
  delete document.documentElement.dataset["theme"];
}
document.documentElement.dataset["platform"] = "darwin";

// A hidden window on a CI runner gets animation frames about once a second,
// so nothing here may wait on frames it does not need: React commits through
// `flushSync`, promise work settles on macrotasks, and the cards' enter slide
// and transitions are off (a card mid-slide would read as a shift anyway).
// Only the ResizeObserver-driven checks wait for one rendering step.
// `?slowraf=<ms>` delays every frame callback, to rehearse that runner here.
const style = document.createElement("style");
style.textContent = ".app-toast, .app-notice-toast { animation: none !important; } *, *::before, *::after { transition: none !important; }";
document.head.append(style);
const slowRaf = Number(new URLSearchParams(location.search).get("slowraf") ?? 0);
if (slowRaf > 0) {
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) => {
    setTimeout(() => raf(callback), slowRaf);
    return 0;
  };
}

/** Work counters for the scaling probes: `ResizeObserver.observe` calls, and
 *  writes to the host's `data-overflowing` attribute (a write of an unchanged
 *  value still invalidates style and queues mutation records). */
const counts = { observe: 0, hostWrites: 0 };
const observe = ResizeObserver.prototype.observe;
ResizeObserver.prototype.observe = function (this: ResizeObserver, ...args: Parameters<ResizeObserver["observe"]>) {
  counts.observe += 1;
  return observe.apply(this, args);
};

let restartFailure: string | undefined;

const listeners = new Map<string, Set<(payload: unknown) => void>>();
const emit = (event: string, payload: unknown) => {
  for (const handler of listeners.get(event) ?? []) handler(payload);
};

Object.assign(window, {
  pwrgit: {
    profileId: "demo",
    platform: "darwin",
    on(event: string, handler: (payload: unknown) => void) {
      const handlers = listeners.get(event) ?? new Set();
      handlers.add(handler);
      listeners.set(event, handlers);
      return () => handlers.delete(handler);
    },
    async dispatch(command: string) {
      switch (command) {
        case "app:readUpdateStatus":
          return { ok: true, value: { status: "idle" } };
        case "diagnostics:readStartupCpuProfile":
          return { ok: true, value: null };
        case "app:cancelUpdateDownload":
          return { ok: true, value: { canceled: true } };
        case "app:installUpdate":
          return { ok: true, value: restartFailure === undefined
            ? { status: "restarting" }
            : { status: "error", message: restartFailure } };
        default:
          return { ok: false, error: { kind: "fixture", code: "none", message: `No fixture for ${command}` } };
      }
    }
  }
});

const MB = 1024 * 1024;

export type Phase = { label: string; events: [channel: string, payload: unknown][] };

/** One menu check from the first tick to the Restart offer. */
export function checkPhases(version: string): Phase[] {
  const total = 118.4 * MB;
  const downloading = (percent: number | undefined, bytes: boolean): Phase => ({
    label: `downloading ${percent ?? "?"}%${bytes ? " +bytes" : ""}`,
    events: [["app:updateStatus", {
      status: "downloading", version,
      ...(percent === undefined ? {} : { percent }),
      ...(bytes ? { transferred: Math.round(total * (percent ?? 0) / 100), total, bytesPerSecond: 8.3 * MB } : {})
    }]]
  });
  return [
    { label: "checking", events: [["app:updateCheckResult", { status: "checking" }], ["app:updateStatus", { status: "checking" }]] },
    { label: "available", events: [["app:updateStatus", { status: "available", version }]] },
    downloading(undefined, false),
    downloading(0, false),
    downloading(3, true),
    downloading(47, true),
    downloading(99, true),
    downloading(100, false),
    {
      label: "downloaded",
      events: [["app:updateStatus", { status: "downloaded", version }], ["app:updateCheckResult", { status: "downloaded", version }]]
    }
  ];
}

export type Box = { x: number; y: number; width: number; height: number };
export type Measure = {
  /** Update-card parts drawn outside the card's content box, or cut short. */
  clipped: string[];
  /** A failed Restart is explaining itself: the one state allowed to grow. */
  failure: boolean;
  /** The update card, or null when none is drawn. */
  card: Box | null;
  /** The card's trailing button — the slot a click aimed at Cancel lands in. */
  trailing: { box: Box; label: string } | null;
  /** Every card in the stack, with how far its box-shadow reaches past it. */
  cards: { box: Box; reach: { left: number; right: number; top: number; bottom: number } }[];
  /** What the host lets paint: its padding box, cut to the viewport. */
  clip: Box;
  viewport: Box;
};

const box = (r: DOMRect): Box => ({ x: r.x, y: r.y, width: r.width, height: r.height });

function shadowReach(element: Element): Measure["cards"][number]["reach"] {
  const shadow = getComputedStyle(element).boxShadow;
  const reach = { left: 0, right: 0, top: 0, bottom: 0 };
  if (shadow === "none") return reach;
  // Strip colors (which may contain commas), then one shadow per comma.
  for (const layer of shadow.replace(/(rgba?|color|oklch|hsla?)\([^)]*\)/g, "").split(",")) {
    if (/\binset\b/.test(layer)) continue;
    const [x = 0, y = 0, blur = 0, spread = 0] = [...layer.matchAll(/(-?[\d.]+)px/g)].map((m) => Number(m[1]));
    const out = blur + spread;
    reach.left = Math.max(reach.left, out - x);
    reach.right = Math.max(reach.right, out + x);
    reach.top = Math.max(reach.top, out - y);
    reach.bottom = Math.max(reach.bottom, out + y);
  }
  return reach;
}

function measure(): Measure {
  const host = document.querySelector<HTMLElement>(".toast-host")!;
  const style = getComputedStyle(host);
  const r = host.getBoundingClientRect();
  // The padding box, which is where a scroller clips: `client*` leaves out
  // the borders AND a scrollbar's gutter.
  const left = Math.max(0, r.left + parseFloat(style.borderLeftWidth));
  const top = Math.max(0, r.top + parseFloat(style.borderTopWidth));
  const right = Math.min(innerWidth, r.left + parseFloat(style.borderLeftWidth) + host.clientWidth);
  const bottom = Math.min(innerHeight, r.top + parseFloat(style.borderTopWidth) + host.clientHeight);
  const children = [...host.children].filter((child) => child.getBoundingClientRect().height > 0);
  // The update card by name: the stack's last card can be an outcome notice
  // ("Download canceled") standing on its own countdown.
  const card = host.querySelector<HTMLElement>(".app-update");
  let trailing: Measure["trailing"] = null;
  if (card !== null) {
    for (const button of card.querySelectorAll("button")) {
      const b = button.getBoundingClientRect();
      if (b.width === 0) continue;
      if (trailing === null || b.right > trailing.box.x + trailing.box.width) {
        // The visible label only: a slot button also carries its reserved
        // labels, invisibly, after it.
        trailing = { box: box(b), label: button.getAttribute("aria-label") ?? button.firstChild?.textContent ?? "" };
      }
    }
  }
  const clipped: string[] = [];
  const update = host.querySelector<HTMLElement>(".app-update");
  if (update !== null) {
    const u = update.getBoundingClientRect();
    const us = getComputedStyle(update);
    const left = u.left + parseFloat(us.borderLeftWidth) + parseFloat(us.paddingLeft) - 0.5;
    const right = u.right - parseFloat(us.borderRightWidth) - parseFloat(us.paddingRight) + 0.5;
    for (const part of update.querySelectorAll<HTMLElement>(
      ".app-update__tag, .app-update__line:not(.app-update__reserve), .app-update__notes, .app-update__button:not(.app-update__button--held), .app-toast__track"
    )) {
      // Release notes sits its 2px focus-ring padding outside the content
      // edge on purpose, so its text lines up with the line above: judge it
      // by its text box.
      const r = part.getBoundingClientRect();
      const inset = part.classList.contains("app-update__notes") ? getComputedStyle(part) : null;
      const p = inset === null ? r : {
        left: r.left + parseFloat(inset.paddingLeft),
        right: r.right - parseFloat(inset.paddingRight)
      };
      const cut = part.scrollWidth > part.clientWidth + 1 && !part.classList.contains("app-toast__track");
      if (p.left < left || p.right > right || cut) {
        clipped.push(`${part.className.split(" ").at(-1)} [${p.left.toFixed(1)}, ${p.right.toFixed(1)}] in [${left.toFixed(1)}, ${right.toFixed(1)}]${cut ? " cut" : ""}`);
      }
    }
  }
  return {
    clipped,
    failure: update?.querySelector(".app-update__error, .manual-update-instructions") != null,
    card: card === null ? null : box(card.getBoundingClientRect()),
    trailing,
    cards: children.map((child) => ({ box: box(child.getBoundingClientRect()), reach: shadowReach(child) })),
    clip: { x: left, y: top, width: right - left, height: bottom - top },
    viewport: { x: 0, y: 0, width: innerWidth, height: innerHeight }
  };
}

/** Let promise work and any scheduled React render finish: a few macrotasks,
 *  no frames. */
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

/** One rendering step: where ResizeObserver delivers. */
const rendered = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

let root: Root | undefined;
let hostWatch: MutationObserver | undefined;

/** A fresh `ToastHost` on an empty store: what a reload gives, without one. */
async function mount(): Promise<void> {
  root?.unmount();
  hostWatch?.disconnect();
  const unsubscribe = subscribeToasts((toasts) => {
    for (const toast of [...toasts]) dismissToast(toast.id);
  });
  unsubscribe();
  restartFailure = undefined;
  root = createRoot(document.getElementById("root")!);
  const next = root;
  flushSync(() => next.render(
    <StrictMode>
      <ToastHost repos={[]} onReveal={() => {}} />
    </StrictMode>
  ));
  await settle();
  hostWatch = new MutationObserver((records) => {
    counts.hostWrites += records.length;
  });
  hostWatch.observe(document.querySelector(".toast-host")!, { attributes: true, attributeFilter: ["data-overflowing"] });
}

const harness = {
  ready: (async () => {
    await Promise.all(
      ['500 12.5px "Geist Sans"', '600 13px "Geist Sans"', '700 10.5px "Geist Sans"', '500 10.5px "Geist Mono"', '600 11px "Geist Mono"', '400 11px "Geist Mono"'].map(
        (font) => document.fonts.load(font)
      )
    );
    await document.fonts.ready;
    await mount();
  })(),
  reset: mount,
  checkPhases,
  async emit(events: Phase["events"]) {
    flushSync(() => {
      for (const [channel, payload] of events) emit(channel, payload);
    });
    await settle();
  },
  /** A standing, grouped notice above the update card — the screenshot's CPU capture. */
  async notice(on: boolean) {
    flushSync(() => notice(on));
    await settle();
  },
  /** `n` standing, ungrouped cards: enough of them overflow the column. */
  async crowd(n: number) {
    flushSync(() => {
      for (let i = 0; i < n; i++) standing(i);
    });
    await settle();
  },
  /** One standing card, keyed by `i`, and its removal. */
  async add(i: number) {
    flushSync(() => standing(i));
    await settle();
  },
  async remove(i: number) {
    flushSync(() => dismissToastKey(`crowd:${i}`));
    await settle();
  },
  restartFails(message: string | undefined) {
    restartFailure = message;
  },
  /** Click a visible update-card button by its visible label. */
  async click(label: string) {
    const button = [...document.querySelectorAll<HTMLButtonElement>(".app-update .app-update__button")]
      .find((b) => b.getAttribute("aria-hidden") !== "true" && b.firstChild?.textContent === label);
    if (button === undefined) return false;
    button.click();
    await settle();
    return true;
  },
  /** After one rendering step, so the overflow watch has run. */
  async counts() {
    await rendered();
    return { ...counts };
  },
  resetCounts() {
    counts.observe = 0;
    counts.hostWrites = 0;
  },
  /** The host's scroll state and whether it takes the pointer itself, after
   *  one rendering step (the attribute comes from a ResizeObserver). */
  async hostPointer() {
    await rendered();
    const host = document.querySelector<HTMLElement>(".toast-host")!;
    return {
      overflows: host.scrollHeight > host.clientHeight,
      pointerEvents: getComputedStyle(host).pointerEvents,
      attr: host.dataset["overflowing"],
      /** Each card's right edge's distance from the window's right edge. */
      insets: [...host.children].map((card) => Math.round((innerWidth - card.getBoundingClientRect().right) * 10) / 10),
      crushed: [...host.children]
        .filter((card) => card.scrollHeight > card.clientHeight + 1)
        .map((card) => (card.textContent ?? "").slice(0, 40))
    };
  },
  measure
};
(window as unknown as { __harness: typeof harness }).__harness = harness;

function standing(i: number): void {
  showInfoToast({
    key: `crowd:${i}`,
    title: `widget-${String(i + 1).padStart(2, "0")} needs attention`,
    message: "Its origin could not be reached. Fetch again once the network is back.",
    sticky: true
  });
}

/** A standing, grouped notice above the update card — the screenshot's CPU capture. */
function notice(on: boolean): void {
  if (!on) {
    dismissToastGroup("hot-cpu-profile");
  } else {
    showInfoToast({
      key: "hot-cpu-profile:/example/renderer-hot-0001.cpuprofile",
      title: "Renderer CPU profile captured",
      message: "Saved renderer-hot-0001.cpuprofile. Matched Spike (threshold 50% over one 2 s sample; measured 69.0% at trigger, 69.0% peak).",
      facts: [
        { label: "Source", value: "Local app on widget-studio.local" },
        { label: "Captured", value: "Dec 12, 2026, 12:36:19 AM EST" },
        { label: "Session", value: "hot-cpu-2026-12-11-2304-a56fa3" }
      ],
      sticky: true,
      dismissGroup: { key: "hot-cpu-profile", label: "CPU profile notices" },
      copyText: "renderer-hot-0001.cpuprofile"
    });
  }
}
